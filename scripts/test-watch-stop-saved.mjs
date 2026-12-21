/**
 * 트레일링 손절선이 **저장됐을 때만** "옮겼다"고 적는다.
 *
 * 왜 이 시험이 있나
 * ─────────────────
 * 트레일링 상태(`stop_loss` · `raw_payload.highWater`)는 전부 감시 행에 있다.
 * 다음 주기는 그 두 칸을 다시 읽어 판단한다. 그래서 갱신 쓰기가 실패하면
 * **올라간 손절선이 어디에도 없다** — 다음 주기는 옛 값을 다시 읽고, 또
 * "올렸다"고 적고, 또 실패한다.
 *
 * Supabase는 거부를 던지지 않고 `error` 칸으로 돌려준다. 그 칸을 받지 않으면
 * 거부가 성공과 똑같이 보였다. 실측(가격 110 → 105 → 96, 트레일 5%):
 *
 *   쓰기 실패: 110→moved 105→moved 96→**발동 안 함** (손절선 95 그대로)
 *   쓰기 성공: 110→moved 105→hold  96→**발동**      (손절선 104.5)
 *
 * 즉 쓰기 한 번 거부되면 보호가 한 번도 올라가지 않고, 되돌아온 가격에서
 * 팔리지 않는다. 그런데 응답에는 매 주기 `MOVE`가 적혔다.
 */
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { createRequire } from 'node:module';

const ROOT = process.cwd();
// ESM 에는 require 가 없다 — 라우트가 'crypto' 같은 내장 모듈을 import 한다
const nodeRequire = createRequire(import.meta.url);

/** 소스를 그대로 컴파일해서 쓴다 — 판정 로직을 복제하지 않는다 */
function makeLoader(overrides = {}) {
  const cache = new Map();
  function load(file) {
    const abs = path.resolve(file);
    if (cache.has(abs)) return cache.get(abs).exports;
    const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true },
    }).outputText;
    const mod = { exports: {} };
    cache.set(abs, mod);
    const dir = path.dirname(abs);
    const req = (s) => {
      if (overrides[s]) return overrides[s];
      if (s === 'next/server') {
        return {
          NextResponse: { json: (b, i) => ({ __json: b, status: i?.status ?? 200 }) },
        };
      }
      let base;
      if (s.startsWith('@/')) base = path.join(ROOT, 'src', s.slice(2));
      else if (s.startsWith('.')) base = path.resolve(dir, s);
      else return nodeRequire(s);
      for (const e of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
        const p = base + e;
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return load(p);
      }
      throw new Error('resolve fail ' + s);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
      req, mod, mod.exports, abs, dir);
    return mod.exports;
  }
  return load;
}

const DB_ERR = { code: '42501', message: 'permission denied for table signals' };

/** 감시 한 줄을 들고 있는 가짜 DB. `acceptWrites=false` 면 update 를 거부한다 */
function fakeSb(row, acceptWrites, options = {}) {
  const writeCount = Object.hasOwn(options, 'writeCount') ? options.writeCount : 1;
  const st = { ...row };
  const seen = [];
  const build = (op, patch, writeOptions) => {
    const self = {
      select: () => build(op, patch, writeOptions),
      update: (p, opts) => { seen.push({ op: 'update', patch: p, options: opts }); return build('update', p, opts); },
      insert: (p) => { seen.push({ op: 'insert', patch: p }); return build('insert', p); },
      delete: () => build('delete', patch),
      eq: () => build(op, patch, writeOptions),
      is: () => build(op, patch, writeOptions),
      lt: () => build(op, patch, writeOptions),
      limit: () => build(op, patch, writeOptions),
      single: async () => settle(),
      maybeSingle: async () => settle(),
      then: (res, rej) => Promise.resolve(settle()).then(res, rej),
    };
    function settle() {
      if (op === 'update' || op === 'insert' || op === 'delete') {
        if (!acceptWrites) return { data: null, error: DB_ERR };
        if (writeCount !== 0) Object.assign(st, patch || {});
        return { data: writeCount === 0 ? null : { id: st.id }, error: null,
          count: writeOptions?.count === 'exact' ? writeCount : null };
      }
      return { data: [st], error: null };
    }
    return self;
  };
  return { sb: { from: () => build('read') }, state: st, writes: seen };
}

function watchRow(stop, highWater) {
  return {
    id: 'w1', signal_id: 's1', user_id: 'u1', strategy_id: 'manual',
    symbol: 'BTCUSDT', status: 'ACTIVE', stop_loss: stop, entry_price: 100,
    raw_payload: {
      kind: 'TRAILING', connectionId: 'c1', side: 'SELL',
      qty: 1, trailPct: 5, highWater,
    },
  };
}

/** 가격을 고정해서 라우트를 끝까지 돌린다 */
async function runRoute(row, acceptWrites, price, options = {}) {
  const { sb, state, writes } = fakeSb(row, acceptWrites, options);
  let orders = 0;
  const load = makeLoader({
    '@/lib/supabase/server': {
      getSupabaseAdmin: () => sb,
      resolveUserId: async () => null,
    },
    '@/lib/exchanges/spotOrderExecutor': {
      placeSpotOrder: async () => { orders++; return { ok: true, message: '합성 응답' }; },
    },
  });
  const prevFetch = globalThis.fetch;
  const prevSecret = process.env.ADMIN_SECRET;
  process.env.ADMIN_SECRET = 'test-secret-for-tick';
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => [{ symbol: 'BTCUSDT', price: String(price) }],
  });
  try {
    const route = load('src/app/api/watch/tick/route.ts');
    const res = await route.GET({
      headers: { get: (k) => (k === 'x-admin-secret' ? 'test-secret-for-tick' : null) },
    });
    return { body: res.__json, status: res.status, state, writes, orders };
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSecret === undefined) delete process.env.ADMIN_SECRET;
    else process.env.ADMIN_SECRET = prevSecret;
  }
}

// ── 1. 저장 계층: 거부를 호출부에 알린다 ──
test('updateWatchStop 은 DB 거부를 ok:false 로 돌려준다', async () => {
  const load = makeLoader();
  const store = load('src/lib/strategies/watchStore.ts');
  const { sb } = fakeSb(watchRow(95, 100), false);
  const r = await store.updateWatchStop(sb, 'w1', 104.5, { highWater: 110 });
  assert.equal(r.ok, false);
  assert.match(r.message, /손절선 저장 실패/);
  assert.match(r.message, /permission denied/);
});

test('updateWatchStop 은 저장되면 ok:true 다', async () => {
  const load = makeLoader();
  const store = load('src/lib/strategies/watchStore.ts');
  const { sb, state } = fakeSb(watchRow(95, 100), true);
  const r = await store.updateWatchStop(sb, 'w1', 104.5, { highWater: 110 });
  assert.equal(r.ok, true);
  assert.equal(state.stop_loss, 104.5);
  assert.equal(state.raw_payload.highWater, 110);
});

test('touchWatch 도 DB 거부를 ok:false 로 돌려준다', async () => {
  const load = makeLoader();
  const store = load('src/lib/strategies/watchStore.ts');
  const { sb } = fakeSb(watchRow(95, 100), false);
  const r = await store.touchWatch(sb, 'w1', { highWater: 100 });
  assert.equal(r.ok, false);
  assert.match(r.message, /확인 시각 저장 실패/);
});

test('touchWatch 는 저장되면 ok:true 다', async () => {
  const load = makeLoader();
  const store = load('src/lib/strategies/watchStore.ts');
  const { sb } = fakeSb(watchRow(95, 100), true);
  assert.equal((await store.touchWatch(sb, 'w1', { highWater: 100 })).ok, true);
});

// ── 2. 라우트: 저장 안 된 것을 MOVE 라고 적지 않는다 ──
test('저장이 거부되면 응답이 MOVE 가 아니라 STOP_NOT_SAVED 다', async () => {
  const { body } = await runRoute(watchRow(95, 100), false, 110);
  assert.equal(body.ok, true);
  assert.equal(body.results.length, 1);
  const e = body.results[0];
  assert.equal(e.action, 'STOP_NOT_SAVED');
  assert.match(e.stopSaveError, /손절선 저장 실패/);
  assert.match(e.stopSaveNote, /보호 수준은 올라가지 않았습니다|저장을 확인하지 못했습니다/);
  assert.equal(e.attemptedStop, 104.5);
});

test('저장이 거부되면 moved 로 세지 않고 stopNotSaved 로 센다', async () => {
  const { body } = await runRoute(watchRow(95, 100), false, 110);
  assert.equal(body.moved, 0);
  assert.equal(body.stopNotSaved, 1);
});

test('저장되면 MOVE 로 적고 moved 로 센다', async () => {
  const { body, state } = await runRoute(watchRow(95, 100), true, 110);
  assert.equal(body.results[0].action, 'MOVE');
  assert.equal(body.moved, 1);
  assert.equal(body.stopNotSaved, 0);
  assert.equal(state.stop_loss, 104.5);
  assert.ok(!('stopSaveError' in body.results[0]));
});

test('올라갈 것이 없으면 HOLD 그대로다 (저장 실패와 구분된다)', async () => {
  // 현재가가 최고점보다 낮으면 moved=false — 저장 시도 자체가 없다
  const { body } = await runRoute(watchRow(95, 120), true, 100);
  assert.equal(body.results[0].action, 'HOLD');
  assert.equal(body.moved, 0);
  assert.equal(body.stopNotSaved, 0);
});

test('응답 요약에 stopNotSaved 칸이 늘 있다', async () => {
  const { body } = await runRoute(watchRow(95, 120), true, 100);
  assert.ok('stopNotSaved' in body, 'stopNotSaved 칸이 없다');
  assert.equal(typeof body.stopNotSaved, 'number');
});

// ── 3. 같은 파일 안의 다른 쓰기와 엄격도가 같아졌다 ──
test('createWatch 와 같은 모양으로 실패를 돌려준다', () => {
  const src = fs.readFileSync('src/lib/strategies/watchStore.ts', 'utf8');
  const upd = /export async function updateWatchStop[\s\S]*?\n}/.exec(src)[0];
  const tch = /export async function touchWatch[\s\S]*?\n}/.exec(src)[0];
  for (const [name, body] of [['updateWatchStop', upd], ['touchWatch', tch]]) {
    assert.ok(/const \{[^}]*\berror\b[^}]*\} = await sb/.test(body), `${name} 이 error 를 받지 않는다`);
    assert.ok(/if \(error\) return \{ ok: false/.test(body), `${name} 이 ok:false 를 돌려주지 않는다`);
  }
});

test('라우트가 저장 결과를 보고 action 을 정한다', () => {
  const r = fs.readFileSync('src/app/api/watch/tick/route.ts', 'utf8');
  assert.ok(/stopSave\.ok \? 'MOVE' : 'STOP_NOT_SAVED'/.test(r),
    'action 이 저장 결과를 보지 않는다');
  assert.ok(/if \(stopSave\.ok\) moved\+\+;/.test(r),
    'moved 가 저장 결과를 보지 않는다');
});

test('updateWatchStop: 오류 없는 0행 갱신도 저장 성공이 아니다', async () => {
  const store = makeLoader()('src/lib/strategies/watchStore.ts');
  const { sb, state, writes } = fakeSb(watchRow(95, 100), true, { writeCount: 0 });
  const r = await store.updateWatchStop(sb, 'w1', 104.5, { highWater: 110 });
  assert.equal(r.ok, false);
  assert.equal(state.stop_loss, 95);
  assert.equal(writes[0].options?.count, 'exact');
});

test('touchWatch: 오류 없는 0행 갱신은 확인 시각 저장 성공이 아니다', async () => {
  const store = makeLoader()('src/lib/strategies/watchStore.ts');
  const { sb } = fakeSb(watchRow(95, 100), true, { writeCount: 0 });
  assert.equal((await store.touchWatch(sb, 'w1', { highWater: 100 })).ok, false);
});

for (const [label, writeCount] of [['null', null], ['누락', undefined], ['복수', 2], ['문자열', '1'], ['NaN', NaN]]) {
  test(`저장된 1행을 확인하지 못한 ${label} count는 두 저장 함수 모두 성공이 아니다`, async () => {
    const store = makeLoader()('src/lib/strategies/watchStore.ts');
    const { sb } = fakeSb(watchRow(95, 100), true, { writeCount });
    assert.equal((await store.updateWatchStop(sb, 'w1', 104.5, { highWater: 110 })).ok, false);
    assert.equal((await store.touchWatch(sb, 'w1', { highWater: 100 })).ok, false);
  });
}

test('실제 tick: 0행 갱신은 moved가 아니며 저장 실패 사유와 옛 값을 남긴다', async () => {
  const { body, state, orders } = await runRoute(watchRow(95, 100), true, 110, { writeCount: 0 });
  assert.equal(body.moved, 0);
  assert.equal(body.stopNotSaved, 1);
  assert.equal(body.results[0].action, 'STOP_NOT_SAVED');
  assert.equal(state.stop_loss, 95);
  assert.equal(orders, 0);
});

test('실제 tick: 쓰기가 적용됐어도 count가 불명이면 보호 수준이 그대로라고 단정하지 않는다', async () => {
  const { body, state, orders } = await runRoute(watchRow(95, 100), true, 110, { writeCount: null });
  assert.equal(state.stop_loss, 104.5, '합성 DB는 쓰기를 적용했지만 count 증거는 못 준다');
  assert.equal(body.moved, 0);
  assert.equal(body.stopNotSaved, 1);
  assert.equal(body.results[0].action, 'STOP_NOT_SAVED');
  assert.match(body.results[0].stopSaveNote, /저장을 확인하지 못했습니다/);
  assert.doesNotMatch(body.results[0].stopSaveNote, /보호 수준은 올라가지 않았습니다/);
  assert.equal(orders, 0);
});
