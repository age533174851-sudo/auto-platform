// 현물 전략 평가가 **보유 수량·평균가를 못 읽었을 때**.
//
// 왜 이 자리가 위험한가
// ─────────────────────
// 거래소 잔고에서 보유를 읽는 정본 `readSpotHeld` 는 수량 칸을 못 읽으면
// `qty: null` 과 함께 "보유 0 을 확인하지 못했습니다" 를 돌려준다. 그런데
// 라우트가 그것을 `held.qty ?? 0` 으로 접어 전략에 넘겼다. 전략의
// `SpotContext.heldQty` 는 `number` 라서 **"모른다" 를 적을 칸이 없었고**,
// 같은 응답의 `heldQty` 칸은 `holdingsReadable` 로 가려 `null` 을 적었다 —
// 한 응답 안에서 판단과 표시가 갈렸다.
//
// main 9ba32c72 + #1062(69067d20) 에서 실제로 돌려 잰 값:
// `getBalancesBinance` 는 `parseFloat` 로 접어 내보내므로 거래소가 숫자가
// 아닌 수량을 주면 `free: NaN` 이 된다. 그 모양으로 라우트를 직접 불러 잰 값:
//   잔고 = [{currency:'BTC', free:NaN, locked:0}, {currency:'USDT', free:500, locked:0}]
//     readSpotHeld → qty:null  "BTC 보유 수량이 숫자가 아닙니다 — 0 으로 세지 않습니다"
//     응답 heldQty → null      (화면에는 "확인 불가" 로 적힌다)
//     hodl         → BUY 100 USD "장기 보유 최초 매수"      ← 이미 들고 있어도 또 산다
//   비교군 보유 2개(제대로 읽음) → hodl HOLD "장기 보유 — 매도하지 않습니다"
//   비교군 진짜 보유 0           → hodl BUY  "장기 보유 최초 매수"   ← 못 읽은 것과 구분 불가
//
// 즉 **같은 응답 안에서 판단과 표시가 갈렸다.**
//
// 그래서 **못 읽은 보유로는 판단하지 않는다.** 0 으로 접어서 판단하지도
// 않는다 — `lastBuyUnknown`(#1062) 과 같은 이유, 같은 모양이다.
//
// 연결을 고르지 않은 미리보기는 그대로 둔다. 조회를 **하지 않은 것**과
// 조회를 **했는데 실패한 것**은 다르다 — 둘을 한 칸으로 적으면 미리보기가
// 통째로 보류가 되거나 모르는 것이 다시 0 으로 샌다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('module');
const root = resolve(import.meta.dirname, '..');

const STUBS = new Map();
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (STUBS.has(req)) return req;
  if (req.startsWith('@/')) req = join(root, 'src', req.slice(2));
  return origResolve.call(this, req, parent, ...rest);
};
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (STUBS.has(req)) return STUBS.get(req);
  return origLoad.call(this, req, parent, isMain);
};
for (const ext of ['.ts', '.tsx']) {
  Module._extensions[ext] = function (mod, filename) {
    const out = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
      fileName: filename,
    }).outputText;
    mod._compile(out, filename);
  };
}

STUBS.set('next/server', {
  NextResponse: { json: (body, init) => ({ __json: body, status: init?.status ?? 200 }) },
});
STUBS.set('@/lib/exchanges/crypto', { decryptSecret: () => 'sec' });

/** 거래소가 돌려줄 현물 잔고. 시험이 갈아끼운다 */
let BALANCES = () => [];
/** 체결 목록. 기본은 "읽었고 체결 없음" */
let TRADES = () => [];
STUBS.set('@/lib/exchanges/binance', {
  getBalancesBinance: async () => BALANCES(),
  getSpotTrades: async () => TRADES(),
});

const validConnection = () => ({
  data: { api_key: 'k', api_secret_enc: 'e', has_withdrawal: false, is_testnet: true },
  error: null,
});
let CONNECTION = validConnection;
const chain = {
  select: () => chain, eq: () => chain, in: () => chain, order: () => chain,
  limit: () => Promise.resolve({ data: [], error: null }),
  // 연결 조회: 출금권한 없는 정상 연결
  maybeSingle: () => Promise.resolve().then(() => CONNECTION()),
};
STUBS.set('@/lib/supabase/server', {
  resolveUserId: async () => 'u-test',
  getSupabaseAdmin: () => ({ from: () => chain }),
});

const closes = Array.from({ length: 300 }, (_, i) => 80000 + i * 10);
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/ticker/price')) return { ok: true, json: async () => ({ price: '85000' }) };
  if (u.includes('/klines')) {
    return { ok: true, json: async () => closes.map(c => [0, '0', '0', '0', String(c)]) };
  }
  return { ok: false, json: async () => ({}) };
};

const ROUTE = 'src/app/api/strategies/spot/route.ts';
const { GET } = require(resolve(root, ROUTE));
const { decideSpot, clampIntent, SPOT_STRATEGY_IDS } =
  require(resolve(root, 'src/lib/strategies/spotStrategies.ts'));
const { readSpotHeld } = require(resolve(root, 'src/lib/markets/wallets.ts'));

const req = (qs) => ({
  headers: { get: (k) => (k === 'authorization' ? 'Bearer t' : null) },
  nextUrl: { searchParams: new URLSearchParams(qs) },
  url: 'http://x/api/strategies/spot?' + qs,
});
const call = (qs) => GET(req(qs));

const baseCtx = (over = {}) => ({
  symbol: 'BTCUSDT', price: 85000, closes,
  heldQty: 0, avgPrice: null, portfolioValueUsd: null,
  budgetUsd: 1000, usedUsd: 0, now: Date.UTC(2026, 11, 14), lastBuyAt: null,
  ...over,
});

/** 보유 수량이나 평균가를 읽는 전략 — 이 목록은 **동작으로** 교차 확인한다 */
const NEEDS = ['dip-buy', 'scale-out', 'rebalance', 'hodl', 'grid', 'profit-recover'];

// ── 전제 ────────────────────────────────────────────────────────────
test('전제: 정본은 깨진 수량 칸을 "보유 0" 으로 적지 않는다', () => {
  const r = readSpotHeld([{ currency: 'BTC', free: NaN, locked: 0 }], 'BTC');
  assert.equal(r.qty, null, '정본이 0 을 돌려주면 이 시험의 전제가 틀렸다');
  assert.match(r.reason, /0 으로 세지 않습니다/, r.reason);
});

test('전제: `null` 은 0 으로 접혀 "보유 없음" 가지로 샌다', () => {
  // `heldQty` 를 `number | null` 로 넓힌 뒤에도 **런타임 비교는 그대로**다.
  // 그래서 타입만 넓히고 관문을 안 넣으면 아무것도 달라지지 않는다.
  assert.equal(null > 0, false);   // `hodl` 이 "최초 매수" 로 샌 자리
  assert.equal(null <= 0, true);   // 매도 쪽은 이미 막혀 있었다 (사유만 거짓)
  assert.equal(999 > null, true);
});

// ── 정본: 못 읽은 보유로는 판단하지 않는다 ───────────────────────────
for (const id of NEEDS) {
  test(`${id}: 보유 수량을 못 읽으면 판단을 보류한다`, () => {
    const r = decideSpot(id, baseCtx({ heldQty: null }), {});
    assert.equal(r.intent.action, 'HOLD', `${id} 가 ${r.intent.action} 을 냈다: ${r.intent.reason}`);
    assert.match(r.intent.reason, /보유 수량을 읽지 못해/);
    assert.match(r.intent.reason, /보유 0 이라는 뜻이 아닙니다/);
    assert.equal(r.intent.quoteUsd ?? null, null);
    assert.equal(r.intent.qty ?? null, null);
  });

  test(`${id}: 평균 매수가를 못 읽으면 판단을 보류한다`, () => {
    const r = decideSpot(id, baseCtx({ heldQty: 2, avgPrice: null, avgPriceUnknown: true }), {});
    assert.equal(r.intent.action, 'HOLD', `${id} → ${r.intent.action}: ${r.intent.reason}`);
    assert.match(r.intent.reason, /평균 매수가를 읽지 못해/);
  });
}

test('`hodl` 은 보유를 못 읽은 것과 진짜 0 을 **다르게** 적는다', () => {
  const unknown = decideSpot('hodl', baseCtx({ heldQty: null }), {});
  const zero = decideSpot('hodl', baseCtx({ heldQty: 0 }), {});
  const two = decideSpot('hodl', baseCtx({ heldQty: 2 }), {});
  assert.equal(unknown.intent.action, 'HOLD');
  assert.equal(zero.intent.action, 'BUY', '진짜 보유 0 의 최초 매수는 그대로여야 한다');
  assert.equal(zero.intent.reason, '장기 보유 최초 매수');
  assert.equal(two.intent.action, 'HOLD');
  assert.notEqual(unknown.intent.reason, zero.intent.reason,
    '모르는 것과 0 이 같은 문장이면 사용자가 구분할 수 없다');
});

// ── 드리프트: 목록이 코드와 어긋나면 잡는다 ─────────────────────────
test('보유를 바꿨을 때 판단이 바뀌는 전략은 전부 NEEDS 안에 있다', () => {
  const missed = [];
  for (const id of SPOT_STRATEGY_IDS) {
    if (NEEDS.includes(id)) continue;
    const a = decideSpot(id, baseCtx({ heldQty: 0, avgPrice: 80000 }), {});
    const b = decideSpot(id, baseCtx({ heldQty: 999, avgPrice: 80000 }), {});
    const same = a.intent.action === b.intent.action
      && (a.intent.qty ?? null) === (b.intent.qty ?? null)
      && (a.intent.quoteUsd ?? null) === (b.intent.quoteUsd ?? null);
    if (!same) missed.push(`${id}: 0→${a.intent.action} / 999→${b.intent.action}`);
  }
  assert.deepEqual(missed, [],
    '보유를 읽는데 NEEDS 에 없는 전략이 있다 — 모르는 보유가 0 으로 샌다');
});

test('NEEDS 의 전략은 실제로 보유나 평균가를 읽는다 (쓸데없이 막지 않는다)', () => {
  const idle = [];
  for (const id of NEEDS) {
    // `rebalance` 는 전체 평가액을 알아야 비중을 낸다 — 없으면 그쪽에서 먼저 멈춘다.
    const pv = { portfolioValueUsd: 1_000_000 };
    const a = decideSpot(id, baseCtx({ heldQty: 0, avgPrice: 80000, ...pv }), {});
    const b = decideSpot(id, baseCtx({ heldQty: 999, avgPrice: 80000, ...pv }), {});
    const c = decideSpot(id, baseCtx({ heldQty: 5, avgPrice: null, ...pv }), {});
    const d = decideSpot(id, baseCtx({ heldQty: 5, avgPrice: 80000, ...pv }), {});
    const heldMatters = a.intent.action !== b.intent.action
      || (a.intent.qty ?? null) !== (b.intent.qty ?? null);
    const avgMatters = c.intent.action !== d.intent.action
      || (c.intent.reason !== d.intent.reason);
    if (!heldMatters && !avgMatters) idle.push(id);
  }
  assert.deepEqual(idle, [], '보유를 안 보는 전략을 NEEDS 가 막고 있다');
});

// ── clampIntent: 막혀는 있었지만 사유가 거짓이던 자리 ────────────────
test('clampIntent: 못 읽은 보유를 "없다" 로 적지 않는다 (막는 것은 전과 같다)', () => {
  const sell = { action: 'SELL', qty: 999, reason: 't' };
  const r = clampIntent(sell, baseCtx({ heldQty: null }));
  assert.equal(r.intent.action, 'HOLD', `${r.intent.action}: ${r.intent.reason}`);
  assert.equal(r.clamped, true);
  assert.match(r.intent.reason, /보유 수량을 읽지 못해 매도하지 않습니다/);
  assert.doesNotMatch(r.intent.reason, /보유 수량이 없어/,
    '못 읽은 것을 "없다" 로 적으면 정본이 구분한 두 상태가 다시 하나가 된다');
});

test('clampIntent: 읽은 보유에서는 전과 같이 깎는다', () => {
  const r = clampIntent({ action: 'SELL', qty: 999, reason: 't' }, baseCtx({ heldQty: 2 }));
  assert.equal(r.intent.action, 'SELL');
  assert.equal(r.intent.qty, 2);
  assert.equal(r.clamped, true);
  assert.match(r.note, /보유 수량에 맞춰 999 → 2로 줄였습니다/);
  const ok = clampIntent({ action: 'SELL', qty: 1, reason: 't' }, baseCtx({ heldQty: 2 }));
  assert.equal(ok.clamped, false);
  assert.equal(ok.intent.qty, 1);
});

// ── 라우트: 실제 경로 ────────────────────────────────────────────────
const bodyOf = (res) => res.__json;
const pick = (res, id) => bodyOf(res).results.find(r => r.id === id);

test('라우트: 수량 칸이 깨진 잔고에서 `hodl` 이 "최초 매수" 를 내지 않는다', async () => {
  BALANCES = () => [
    { currency: 'BTC', free: NaN, locked: 0 },
    { currency: 'USDT', free: 500, locked: 0 },
  ];
  TRADES = () => [];
  const res = await call('symbol=BTCUSDT&connectionId=c1');
  assert.equal(res.status, 200, JSON.stringify(bodyOf(res)).slice(0, 300));
  assert.equal(bodyOf(res).heldQty, null, '응답의 보유 칸이 0 이면 안 된다');
  for (const id of NEEDS) {
    const r = pick(res, id);
    assert.equal(r.action, 'HOLD', `${id} → ${r.action} "${r.reason}"`);
    assert.match(r.reason, /읽지 못해/, `${id}: ${r.reason}`);
  }
});

test('라우트: 잔고를 제대로 읽으면 전과 같이 판단한다', async () => {
  BALANCES = () => [
    { currency: 'BTC', free: 2, locked: 0 },
    { currency: 'USDT', free: 500, locked: 0 },
  ];
  TRADES = () => [];
  const res = await call('symbol=BTCUSDT&connectionId=c1');
  assert.equal(res.status, 200);
  assert.equal(bodyOf(res).heldQty, 2);
  assert.equal(pick(res, 'hodl').action, 'HOLD');
  assert.match(pick(res, 'hodl').reason, /장기 보유/);
});

test('라우트: 연결을 고르지 않은 미리보기는 그대로 평가한다', async () => {
  BALANCES = () => [];
  const res = await call('symbol=BTCUSDT');
  assert.equal(res.status, 200);
  assert.equal(pick(res, 'hodl').action, 'BUY',
    '연결이 없으면 "보유 없음 가정" 미리보기다 — 통째로 보류하지 않는다');
  assert.equal(pick(res, 'hodl').reason, '장기 보유 최초 매수');
});

test('라우트: 잔고 조회가 통째로 실패하면 보유를 0 으로 적지 않는다', async () => {
  BALANCES = () => { throw new Error('network'); };
  const res = await call('symbol=BTCUSDT&connectionId=c1');
  assert.equal(res.status, 200);
  assert.equal(bodyOf(res).heldQty, null);
  assert.equal(pick(res, 'hodl').action, 'HOLD', pick(res, 'hodl').reason);
  // 사유를 **보유 쪽으로** 고정한다. 응답의 `heldQty` 칸은 `holdingsReadable`
  // 로 한 번 더 가려지므로 그것만 보면 보유를 0 으로 둔 채여도 통과한다 —
  // 그때는 평균가 관문이 대신 막아서 "평균 매수가를 읽지 못해" 가 나온다.
  assert.match(pick(res, 'hodl').reason, /보유 수량을 읽지 못해/,
    '조회가 통째로 실패했는데 보유를 0 으로 둔 채 평균가 관문에 기대고 있다');
});

test('라우트: 체결 목록을 못 읽으면 `dip-buy`·`grid` 가 "첫 진입" 을 내지 않는다', async () => {
  BALANCES = () => [
    { currency: 'BTC', free: 2, locked: 0 },
    { currency: 'USDT', free: 500, locked: 0 },
  ];
  TRADES = () => ({ code: -1021, msg: 'bad' });   // 배열이 아니다
  const res = await call('symbol=BTCUSDT&connectionId=c1');
  assert.equal(res.status, 200);
  for (const id of ['dip-buy', 'grid']) {
    const r = pick(res, id);
    assert.equal(r.action, 'HOLD', `${id} → ${r.action} "${r.reason}"`);
    assert.match(r.reason, /평균 매수가를 읽지 못해/, `${id}: ${r.reason}`);
  }
});

// 연결을 요청했지만 확인하지 못한 상태는 연결 없는 미리보기가 아니다.
for (const [label, connection] of [
  ['missing connection', () => ({ data: null, error: null })],
  ['connection query error', () => ({ data: null, error: { message: 'unavailable' } })],
  ['partial data with error', () => ({ ...validConnection(), error: { message: 'partial' } })],
  ['withdrawal-enabled connection', () => ({
    data: { ...validConnection().data, has_withdrawal: true }, error: null,
  })],
  ['connection query throws', () => { throw new Error('unavailable'); }],
]) {
  test(`route: ${label} cannot become a zero-holdings preview`, async () => {
    CONNECTION = connection;
    let balanceCalls = 0, tradeCalls = 0;
    BALANCES = () => { balanceCalls++; return []; };
    TRADES = () => { tradeCalls++; return []; };
    try {
      const res = await call('symbol=BTCUSDT&connectionId=c1');
      assert.equal(res.status, 200);
      assert.equal(bodyOf(res).heldQty, null);
      assert.equal(bodyOf(res).holdingsReadable, false);
      for (const id of NEEDS) {
        const r = pick(res, id);
        assert.equal(r.action, 'HOLD', `${label}: ${id} ${JSON.stringify(r)}`);
        assert.match(r.reason, /보유 수량을 읽지 못해/);
      }
      assert.match(bodyOf(res).heldUnknownReason, /연결|조회/);
      assert.match(bodyOf(res).heldUnknownReason, /0 이라는 뜻이 아닙니다/);
      assert.equal(balanceCalls, 0, 'unconfirmed connection must not query balances');
      assert.equal(tradeCalls, 0, 'unconfirmed connection must not query fills');
    } finally {
      CONNECTION = validConnection;
      BALANCES = () => [];
      TRADES = () => [];
    }
  });
}

test('route: confirmed empty holdings keep the original first-buy preview', async () => {
  CONNECTION = validConnection;
  BALANCES = () => [];
  TRADES = () => [];
  const res = await call('symbol=BTCUSDT&connectionId=c1');
  assert.equal(bodyOf(res).heldQty, 0);
  assert.equal(bodyOf(res).holdingsReadable, true);
  assert.equal(bodyOf(res).heldUnknownReason, '');
  assert.equal(pick(res, 'hodl').action, 'BUY');
});
