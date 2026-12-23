// Gate 복구 관측 — 가짜 거래소·가짜 DB 로 실제로 돌린다.
//
// 지키는 것 세 가지:
//   ① 못 읽은 칸을 0 으로 적지 않는다 (`UNREADABLE` → 쓰지 않는다)
//   ② 남아 있으면 적지 않는다 (`EXPOSURE_PRESENT`)
//   ③ 0행 갱신을 성공으로 적지 않는다 (`OBSERVATION_WRITE_UNCONFIRMED`)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require_ = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

/** 가짜를 끼울 수 있는 TS 로더 — 상대 경로를 캐시로 가로챈다 */
function makeLoader(stubs) {
  const cache = new Map(Object.entries(stubs).map(([k, v]) => [path.resolve(ROOT, k), { exports: v }]));
  function load(rel) {
    const abs = path.resolve(ROOT, rel);
    if (cache.has(abs)) return cache.get(abs).exports;
    const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} };
    cache.set(abs, mod);
    const req = (spec) => {
      if (!spec.startsWith('.')) return require_(spec);
      const base = path.resolve(path.dirname(abs), spec);
      for (const ext of ['.ts', '.tsx', '/index.ts']) {
        if (cache.has(base + ext)) return cache.get(base + ext).exports;
        if (fs.existsSync(base + ext)) return load(path.relative(ROOT, base + ext));
      }
      if (cache.has(base)) return cache.get(base).exports;
      throw new Error('못 찾음: ' + spec);
    };
    new Function('require', 'module', 'exports', js)(req, mod, mod.exports);
    return mod.exports;
  }
  return load;
}

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const ELEVEN_MIN = 11 * 60 * 1000;
const ROW = () => ({
  id: 'r1', user_id: 'u1', connection_id: 'c1', symbol: 'ETHUSDT',
  steps: {
    POSITION_ZERO: 'PASS', ORDERS_ZERO: 'FAIL',
    _gateRecovery: { firstAt: NOW - ELEVEN_MIN, confirmedAt: null },
  },
});

/** `.update().eq()…select()` 사슬을 흉내 내고 무엇이 걸렸는지 기록한다 */
function stubDb(result) {
  const calls = { update: null, eq: {}, filter: null };
  const chain = {
    update(v) { calls.update = v; return chain; },
    eq(k, v) { calls.eq[k] = v; return chain; },
    filter(k, op, v) { calls.filter = [k, op, v]; return chain; },
    select() { return Promise.resolve(result); },
  };
  return { db: { from: () => chain }, calls };
}

const GATE_CREDS = {
  loadFuturesCreds: async () => ({
    ok: true, exchange: 'gate', isTestnetRaw: true, testnet: true, key: 'k', secret: 's',
  }),
};

function observeWith(counts, result, creds = GATE_CREDS) {
  const { db, calls } = stubDb(result);
  const load = makeLoader({
    'src/lib/exchanges/gateFutures.ts': { readGateTestnetExposure: async () => counts },
    'src/lib/exchanges/loadCreds.ts': creds,
  });
  const { observeGateExposure } = load('src/lib/smoke/gateRecoveryObserve.ts');
  return { run: (persist = true, row = ROW()) =>
    observeGateExposure({ db, row, contract: 'ETH_USDT', nowMs: NOW, persist }), calls };
}

test('셋 다 0 이고 차례면 두 번째 확인을 적는다', async () => {
  const { run, calls } = observeWith(
    { openPositions: 0, regularOrders: 0, conditionalOrders: 0 },
    { data: [{ id: 'r1' }], error: null },
  );
  const out = await run();
  assert.equal(out.kind, 'OBSERVED');
  assert.equal(out.code, 'FLAT');
  assert.equal(out.recorded.wrote, true);
  assert.equal(out.recorded.code, 'CONFIRMED');
  assert.equal(out.recorded.evidence.confirmedAt, NOW);
  assert.equal(out.recorded.evidence.firstAt, NOW - ELEVEN_MIN);
  // 과거 판정은 그대로 — ORDERS_ZERO 를 고치지 않는다
  assert.equal(calls.update.steps.ORDERS_ZERO, 'FAIL');
  assert.equal(calls.update.steps.POSITION_ZERO, 'PASS');
  // 남의 줄을 건드리지 않도록 전부 조건에 걸었는가
  assert.deepEqual(calls.eq, {
    id: 'r1', user_id: 'u1', connection_id: 'c1', symbol: 'ETHUSDT',
    mode: 'TESTNET', state: 'FAIL',
  });
  assert.equal(calls.filter[0], 'steps');
});

test('한 칸이라도 못 읽으면 0 으로 적지 않는다', async () => {
  for (const counts of [
    { openPositions: null, regularOrders: 0, conditionalOrders: 0 },
    { openPositions: 0, regularOrders: null, conditionalOrders: 0 },
    { openPositions: 0, regularOrders: 0, conditionalOrders: null },
  ]) {
    const { run, calls } = observeWith(counts, { data: [{ id: 'r1' }], error: null });
    const out = await run();
    assert.equal(out.code, 'UNREADABLE', JSON.stringify(counts));
    assert.equal(out.readable, false);
    assert.equal(out.recorded, null, '못 읽었는데 적으면 안 된다');
    assert.equal(calls.update, null, '쓰기를 보내면 안 된다');
  }
});

test('거래소에 남아 있으면 적지 않는다', async () => {
  const { run, calls } = observeWith(
    { openPositions: 0, regularOrders: 0, conditionalOrders: 2 },
    { data: [{ id: 'r1' }], error: null },
  );
  const out = await run();
  assert.equal(out.code, 'EXPOSURE_PRESENT');
  assert.equal(out.flat, false);
  assert.equal(out.recorded, null);
  assert.equal(calls.update, null);
});

test('0행 갱신을 성공으로 적지 않는다', async () => {
  for (const result of [
    { data: [], error: null },
    { data: null, error: null },
    { data: [{ id: 'other' }], error: null },
    { data: [{ id: 'r1' }, { id: 'r1' }], error: null },
  ]) {
    const { run } = observeWith({ openPositions: 0, regularOrders: 0, conditionalOrders: 0 }, result);
    const out = await run();
    assert.equal(out.kind, 'REFUSED', JSON.stringify(result));
    assert.equal(out.code, 'OBSERVATION_WRITE_UNCONFIRMED');
    assert.equal(out.status, 409);
  }
  // 오류가 온 경우는 503 이다
  const { run } = observeWith(
    { openPositions: 0, regularOrders: 0, conditionalOrders: 0 },
    { data: null, error: { message: 'boom' } },
  );
  const out = await run();
  assert.equal(out.code, 'OBSERVATION_WRITE_FAILED');
  assert.equal(out.status, 503);
});

test('확인된 Gate 테스트넷이 아니면 거래소를 읽지 않는다', async () => {
  for (const creds of [
    { loadFuturesCreds: async () => ({ ok: false, status: 404 }) },
    { loadFuturesCreds: async () => ({ ok: true, exchange: 'binance', isTestnetRaw: true, testnet: true, key: 'k', secret: 's' }) },
    { loadFuturesCreds: async () => ({ ok: true, exchange: 'gate', isTestnetRaw: false, testnet: true, key: 'k', secret: 's' }) },
    { loadFuturesCreds: async () => ({ ok: true, exchange: 'gate', isTestnetRaw: true, testnet: false, key: 'k', secret: 's' }) },
    { loadFuturesCreds: async () => ({ ok: true, exchange: 'gate', isTestnetRaw: true, testnet: true, key: '', secret: 's' }) },
  ]) {
    let read = 0;
    const { db } = stubDb({ data: [{ id: 'r1' }], error: null });
    const load = makeLoader({
      'src/lib/exchanges/gateFutures.ts': {
        readGateTestnetExposure: async () => { read += 1; return { openPositions: 0, regularOrders: 0, conditionalOrders: 0 }; },
      },
      'src/lib/exchanges/loadCreds.ts': creds,
    });
    const { observeGateExposure } = load('src/lib/smoke/gateRecoveryObserve.ts');
    const out = await observeGateExposure({ db, row: ROW(), contract: 'ETH_USDT', nowMs: NOW, persist: true });
    assert.equal(out.kind, 'REFUSED');
    assert.equal(out.code, 'VERIFIED_GATE_TESTNET_REQUIRED');
    assert.equal(read, 0, '거절할 연결로 거래소를 읽으면 안 된다');
  }
});

test('읽기만 하는 호출(persist=false)은 적지 않는다', async () => {
  const { run, calls } = observeWith(
    { openPositions: 0, regularOrders: 0, conditionalOrders: 0 },
    { data: [{ id: 'r1' }], error: null },
  );
  const out = await run(false);
  assert.equal(out.code, 'FLAT');
  assert.equal(out.recorded, null);
  assert.equal(calls.update, null);
});

test('간격이 안 찼으면 읽어도 적지 않는다', async () => {
  const row = ROW();
  row.steps._gateRecovery = { firstAt: NOW - 60_000, confirmedAt: null };  // 1분 전
  const { run, calls } = observeWith(
    { openPositions: 0, regularOrders: 0, conditionalOrders: 0 },
    { data: [{ id: 'r1' }], error: null },
  );
  const out = await run(true, row);
  assert.equal(out.code, 'FLAT');
  assert.equal(out.recorded.wrote, false);
  assert.equal(out.recorded.code, 'WAIT');
  assert.equal(calls.update, null);
});
