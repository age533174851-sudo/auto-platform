// 전략 pull 이 한쪽 변경을 조용히 지우던 자리 (src/lib/strategies/sync.ts)
//
// 기준 SHA dfaa917e 에서 `pullStrategies` 를 실제로 돌려서 잰 값:
//
//   휴대폰에서 손절 2% (서버, T) · 이 브라우저에서 익절 3% (T+100)
//     -> {"ok":true,"merged":0}   화면은 '동기화됨'
//     -> 남은 손절 0% · 남은 익절 3%      손절 2% 는 흔적이 없다
//
//   서버 것이 더 새로워 내려받으면
//     -> 저장된 updatedAt 이 **지금 시각**으로 덮였다 (차이 96,175,285,850ms)
//        그러면 다음 기기에서 비교가 뒤집혀 서버의 더 새 변경이 안 내려온다
//
// 판정기(`syncPlan`)는 이미 있었고 시험도 붙어 있었다. `sync.ts` 가 그것을
// **부르지 않았을 뿐**이다.
//
// 왜 `scripts/` 인가 — `pullStrategies` 는 `window` · `fetch` ·
// `@/lib/supabase/client` 동적 import 를 쓴다. 저장소의 다른 시험들과 같은
// 꼴로 .ts 를 직접 컴파일하며 그 셋만 끼워 넣는다. `scripts/run-tests.mjs`
// 등록표는 열린 PR 92개가 함께 잡고 있어서 글롭(`node --test
// scripts/test-*.mjs`, ci.yml 이 돌린다) 쪽을 골랐다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');
const KEY = 'tg_user_strategies_v1';
const SYNCED_KEY = 'tg_strategies_synced_at_v1';

/** 브라우저 한 대. localStorage · fetch · 세션만 끼워 넣는다 */
function browser(options = {}) {
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
  };
  globalThis.AbortSignal = { timeout: () => undefined };
  globalThis.fetch = async () => options.httpOk === false
    ? { ok: false, status: 500, json: async () => ({}) }
    : { ok: true, json: async () => (options.body ?? { synced: true, strategies: options.remote ?? [] }) };

  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === '@/lib/supabase/client') return {
        getSupabaseClient: () => options.loggedOut
          ? null
          : ({ auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) } }),
      };
      if (name.startsWith('@/')) return load(resolve(root, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.'))  return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }

  if (options.local) store.set(KEY, JSON.stringify(options.local));
  if (options.lastSyncAtMs != null) store.set(SYNCED_KEY, String(options.lastSyncAtMs));

  return {
    store,
    storeMod: load(resolve(root, 'src/lib/strategies/store.ts')),
    syncMod:  load(resolve(root, 'src/lib/strategies/sync.ts')),
    lastSync: () => store.get(SYNCED_KEY),
  };
}

const T = 1_700_000_000_000;
const base = {
  id: 's1', name: '내 전략', asset: 'BTC', market: 'crypto', timeframe: '1h',
  mode: 'paper', action: 'buy',
  conditions: [{ indicator: 'RSI', operator: '<=', value: 30 }],
  order: { type: 'market', amount: 10000, currency: 'KRW' },
  enabled: true, createdAt: T - 99999,
};
const withRisk = (sl, tp, at) => ({ ...base, risk: { stopLossPct: sl, takeProfitPct: tp }, updatedAt: at });

test('양쪽이 다 바뀌면 한쪽을 고르지 않고 충돌로 돌려준다', async () => {
  const b = browser({
    local: [withRisk(0, 3, T + 100)],          // 이 브라우저: 익절 3%
    remote: [withRisk(2, 0, T)],               // 서버: 손절 2%
    lastSyncAtMs: T - 1000,
  });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.ok, true);
  assert.equal(r.merged, 0);
  assert.equal(r.conflicts.length, 1);
  assert.match(r.conflicts[0].reason, /양쪽/);
  // 어느 쪽도 지우지 않는다 — 로컬은 그대로다
  const kept = b.storeMod.listStrategies()[0];
  assert.equal(kept.risk.takeProfitPct, 3);
  assert.equal(kept.updatedAt, T + 100);
});

test('충돌이 남으면 마지막 동기화 시각을 올리지 않는다', async () => {
  const b = browser({
    local: [withRisk(0, 3, T + 100)], remote: [withRisk(2, 0, T)], lastSyncAtMs: T - 1000,
  });
  await b.syncMod.pullStrategies();
  // 올려 버리면 다음 pull 이 "한쪽만 바뀌었다"로 잘못 판정해 충돌을 조용히 지운다
  assert.equal(b.lastSync(), String(T - 1000));
});

test('서버에서만 바뀌면 내려받고, 서버가 준 시각을 보존한다', async () => {
  const b = browser({
    local: [withRisk(1, 0, T - 500)], remote: [withRisk(2, 0, T)], lastSyncAtMs: T - 400,
  });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.merged, 1);
  assert.equal(r.conflicts.length, 0);
  const got = b.storeMod.listStrategies()[0];
  assert.equal(got.risk.stopLossPct, 2);
  assert.equal(got.updatedAt, T, '서버가 준 시각을 지금 시각으로 덮었다');
  assert.notEqual(b.lastSync(), String(T - 400));   // 깨끗하게 끝났으니 올린다
});

test('서버에만 있는 전략은 추가다 — 지워진 것이 아니다', async () => {
  const b = browser({ local: [], remote: [withRisk(2, 0, T)], lastSyncAtMs: T - 1000 });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.merged, 1);
  assert.equal(r.conflicts.length, 0);
  assert.equal(b.storeMod.listStrategies()[0].updatedAt, T);
});

test('이 브라우저에만 있는 전략은 올릴 거리로 세고 지우지 않는다', async () => {
  const b = browser({ local: [withRisk(1, 0, T)], remote: [], lastSyncAtMs: T - 1000 });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.merged, 0);
  assert.equal(r.uploadsPending, 1);
  assert.equal(r.conflicts.length, 0);
  assert.equal(b.storeMod.listStrategies().length, 1);
});

test('마지막 동기화 시각을 모르면 내용이 다른 것을 고르지 않는다', async () => {
  const b = browser({ local: [withRisk(1, 0, T - 500)], remote: [withRisk(2, 0, T)] });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.merged, 0);
  assert.equal(r.conflicts.length, 1);
  assert.equal(b.storeMod.listStrategies()[0].risk.stopLossPct, 1);
});

test('내용이 같으면 아무것도 쓰지 않는다', async () => {
  const same = withRisk(2, 0, T);
  const b = browser({ local: [same], remote: [{ ...same, updatedAt: T + 50 }], lastSyncAtMs: T - 10 });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.merged, 0);
  assert.equal(r.conflicts.length, 0);
  assert.equal(b.storeMod.listStrategies()[0].updatedAt, T);
});

test('서버가 준 수정 시각이 쓰레기면 내려받은 것으로 세지 않는다', async () => {
  const b = browser({ local: [], remote: [{ ...base, risk: { stopLossPct: 2, takeProfitPct: 0 }, updatedAt: 'nope' }], lastSyncAtMs: T });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.merged, 0);
  assert.equal(r.conflicts.length, 1);
  assert.match(r.conflicts[0].reason, /시각/);
  assert.equal(b.storeMod.listStrategies().length, 0);
});

test('서버 읽기가 실패하면 아무것도 쓰지 않는다', async () => {
  const b = browser({ local: [withRisk(1, 0, T)], httpOk: false, lastSyncAtMs: T });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.ok, false);
  assert.equal(r.merged, 0);
  assert.equal(r.conflicts.length, 0);
  assert.equal(b.storeMod.listStrategies()[0].risk.stopLossPct, 1);
  assert.equal(b.lastSync(), String(T));
});

test('로그인을 안 했으면 실패가 아니라 not_logged_in 이다', async () => {
  const b = browser({ loggedOut: true, local: [] });
  const r = await b.syncMod.pullStrategies();
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not_logged_in');
});

test('saveStrategy 는 기본으로 지금 시각을 찍고, keepUpdatedAt 은 보존한다', () => {
  const b = browser({ local: [] });
  const before = Date.now();
  const stamped = b.storeMod.saveStrategy(withRisk(1, 0, T));
  assert.ok(stamped.updatedAt >= before, '지금으로 안 찍었다');
  const kept = b.storeMod.saveStrategy(withRisk(1, 0, T), { keepUpdatedAt: true });
  assert.equal(kept.updatedAt, T);
});

test('keepUpdatedAt 인데 시각을 못 읽으면 아무것도 쓰지 않는다', () => {
  const b = browser({ local: [] });
  assert.equal(b.storeMod.saveStrategy({ ...base, updatedAt: Number.NaN }, { keepUpdatedAt: true }), null);
  assert.equal(b.storeMod.saveStrategy({ ...base, updatedAt: 'x' }, { keepUpdatedAt: true }), null);
  assert.equal(b.storeMod.listStrategies().length, 0);
});
