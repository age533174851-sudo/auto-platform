// scripts/test-coinm-order-number-canon.mjs
//
// **COIN-M 선물 주문이 수가 아닌 값을 수로 바꿔 실주문을 냈다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 이 라우트를 그대로 실행해서 본 것 (거래소만 가로채고, `checkCoinMIntent`·
// `notionalToContracts`·`coinMStopPlan` 은 진짜 함수가 돈다. 1계약 = 100 USD,
// 마크가 50000, 대조군은 `contracts: 3` → 3계약):
//
//   contracts: true      → **1계약 실주문**        contracts: [5]  → **5계약**
//   contracts: [[2]]     → **2계약**              contracts: '1e3' → 1000계약
//   notionalUsd: [10000] → **100계약 ($10,000)**
//   notionalUsd: true    → 막히지만 사유가 "1 USD로는 한 계약도 살 수
//                          없습니다" — 사용자는 1 USD를 보낸 적이 없다
//   stopLossPct: true    → **손절 49500 (1%)**     [10] → **45000 (10%)**
//   stopPrice: true      → **손절가 $1**           [49500] → 49500
//   leverage: true       → **거래소 배율이 1x로 설정됨**
//   leverage: [50]       → **50x 설정**
//   LIMIT price: true    → **지정가 $1**           [48000] → 48000
//   LIMIT price 미전달    → 가격 없는 LIMIT 이 거래소로 나감
//
// `'abc'` 는 원래도 막혔다 — NaN 은 기존 검사들이 잡는다. 막지 못한 것은
// **수로 바뀌어 버리는 값들**(boolean·한 칸 배열)뿐이다.
//
// 배율이 특히 나쁘다: `setCoinMLeverage` 가 점검 **앞**에 있어서, 주문이
// 체크리스트에 막혀도 **계정 배율은 이미 1x로 바뀌어 있었다.** 그리고
// CLAUDE.md 는 "사용자가 만든 전략의 레버리지를 자동으로 낮추지 않는다"고
// 적는다 — `true` 를 1 로 읽는 것이 바로 그 조용한 하향이다.
//
// 그래서 보는 것은 응답 코드가 아니라 **거래소에 무엇이 나갔는지**다.
// "막혔다"와 "지어낸 값으로 나갔다"는 다른 사실이고, 이 시험이 가르는 것은
// 그 둘이다. 순수 판정은 `src/lib/markets/coinM.ts` 쪽 시험이 덮는다 —
// 여기서 보는 것은 **배선**이다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/binance/coinm/order/route.ts';

const CONTRACT_USD = 100;
const MARK = 50000;

/** 이번 호출에서 거래소로 실제로 나간 것 */
function recorder() {
  const seen = { orders: [], stops: [], leverage: [], checklist: [] };
  const exchange = {
    getCoinMContractSize: async () => ({ ok: true, contractUsd: CONTRACT_USD }),
    getCoinMMarkPrice: async () => MARK,
    getCoinMServerTime: async () => Date.now(),
    setCoinMMarginType: async () => ({ success: true, message: 'ok' }),
    setCoinMLeverage: async (_k, _s, _sym, lev) => {
      seen.leverage.push(lev);
      return { success: true, message: 'ok' };
    },
    getCoinMSymbolRisk: async () => ({ contracts: 0, liquidationPrice: null }),
    getCoinMBalances: async () => ({
      success: true, balances: [{ asset: 'BTC', balance: 10, availableBalance: 10 }],
    }),
    placeCoinMOrder: async (_k, _s, args) => {
      seen.orders.push(args);
      return { success: true, orderId: 1, avgPrice: MARK, executedQty: args.contracts, status: 'FILLED' };
    },
    placeCoinMStop: async (_k, _s, args) => { seen.stops.push(args); return { success: true, orderId: 2 }; },
  };
  return { seen, exchange };
}

/** supabase 자리. 연결 한 줄만 돌려주고 나머지는 빈 결과다 */
function supabaseStub() {
  const conn = {
    id: 'c1', exchange_id: 'binance', api_key: 'k',
    api_secret_enc: 'enc', encrypted_secret: 'enc',
    has_withdrawal: false, is_testnet: true,
  };
  const chain = rows => {
    const o = {};
    const self = () => o;
    for (const k of ['select', 'eq', 'in', 'is', 'gte', 'lte', 'lt', 'gt',
      'order', 'limit', 'not', 'neq', 'or', 'filter', 'range', 'contains', 'match']) o[k] = self;
    o.maybeSingle = async () => ({ data: rows[0] ?? null, error: null });
    o.single = async () => ({ data: rows[0] ?? null, error: null });
    o.then = r => Promise.resolve({ data: rows, error: null, count: 0 }).then(r);
    o.insert = () => {
      const i = {
        select: () => i,
        single: async () => ({ data: { id: 'x' }, error: null }),
        maybeSingle: async () => ({ data: { id: 'x' }, error: null }),
        then: r => Promise.resolve({ data: [{ id: 'x' }], error: null }).then(r),
      };
      return i;
    };
    o.update = () => {
      const u = {};
      for (const k of ['eq', 'in', 'select', 'is']) u[k] = () => u;
      u.then = r => Promise.resolve({ data: [], error: null }).then(r);
      return u;
    };
    o.upsert = () => ({ then: r => Promise.resolve({ data: [], error: null }).then(r) });
    o.delete = () => {
      const d = {};
      for (const k of ['eq', 'in']) d[k] = () => d;
      d.then = r => Promise.resolve({ data: [], error: null }).then(r);
      return d;
    };
    return o;
  };
  return { from: t => (t === 'exchange_connections' ? chain([conn]) : chain([])) };
}

/**
 * 라우트를 그 자리에서 컴파일해 돌린다.
 *
 * 가로채는 것은 **거래소·DB·거래 전 점검**뿐이다. 수량·배율·가격을 읽고
 * 판정하는 코드는 전부 실제 모듈이 돈다 — 그래야 이 시험이 배선을 본다.
 *
 * 점검을 통과시키는 이유: 손실 한도를 못 읽으면 unknown 으로 **모든** 주문이
 * 막혀서, 지어낸 값이 거래소까지 가는지 볼 수 없다. 대신 점검에 **넘어간
 * 값**을 기록해 둔다 — 손절가·배율이 거기서도 보인다.
 */
function loadRoute(exchange, seen) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
      },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name === '@/lib/exchanges/binanceCoinFutures') return exchange;
      if (name === '@/lib/supabase/server') {
        return { getSupabaseAdmin: () => supabaseStub(), resolveUserId: async () => 'u1' };
      }
      if (name === '@/lib/crypto/secretBox') return { decryptSecret: () => 'secret' };
      if (name === '@/lib/engine/preTradeChecklist') {
        return {
          runChecklist: (inp, opt) => {
            seen.checklist.push({ leverage: inp.leverage, stopPrice: inp.stopPrice, side: inp.side });
            return {
              allowed: true, market: opt.market, intent: opt.intent,
              passed: 1, total: 1, unknownCount: 0, results: [], blockers: [], summary: 'ok',
            };
          },
        };
      }
      if (name === '@/lib/risk/collectLimits') {
        return {
          collectAllLimits: async () => ({
            dailyLoss: null, weeklyLoss: null, lossStreak: null, aiVeto: null, aiPredictionId: null,
          }),
        };
      }
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

/** 라우트가 확인 토큰을 소스에 적어 둔다 — 시험이 그 값을 베끼지 않게 읽어 온다 */
const CONFIRM = (() => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  const m = src.match(/body\.(\w*[Tt]oken\w*)\s*!==\s*'([^']+)'/);
  return m ? { field: m[1], value: m[2] } : null;
})();

const BASE = {
  connectionId: 'c1', symbol: 'BTCUSD_PERP', side: 'BUY', type: 'MARKET',
  leverage: 5, stopLossPct: 2,
};

async function post(extra) {
  const { seen, exchange } = recorder();
  const body = { ...BASE, ...extra };
  if (CONFIRM) body[CONFIRM.field] = CONFIRM.value;
  const { POST } = loadRoute(exchange, seen);
  const res = await POST({
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: { get: () => null },
    url: 'http://x/api/binance/coinm/order',
    method: 'POST',
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, seen };
}

/** 거래소로 아무것도 안 나갔다 — 주문도, 손절도, **배율 설정도** */
function assertNothingSent(r, label) {
  assert.equal(r.seen.orders.length, 0, `${label}: 주문이 나갔다`);
  assert.equal(r.seen.stops.length, 0, `${label}: 손절 주문이 나갔다`);
  assert.equal(r.seen.leverage.length, 0, `${label}: 거래소 배율이 설정됐다`);
}

// ── 대조군: 멀쩡한 값은 그대로 나간다 ───────────────────

test('대조군 — contracts: 3 은 3계약으로 나간다', async () => {
  const r = await post({ contracts: 3 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.orders.length, 1);
  assert.equal(r.seen.orders[0].contracts, 3);
  assert.equal(r.seen.leverage[0], 5);
  assert.equal(r.seen.stops[0].stopPrice, MARK * 0.98);
});

test('대조군 — notionalUsd: 1000 은 10계약으로 변환된다', async () => {
  const r = await post({ notionalUsd: 1000 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.orders[0].contracts, 10);
});

test("대조군 — 문자열 숫자 '7' 은 7계약이다 (사용자가 적은 수다)", async () => {
  const r = await post({ contracts: '7' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.orders[0].contracts, 7);
});

test('대조군 — LIMIT 49000 은 그 지정가로 나간다', async () => {
  const r = await post({ contracts: 3, type: 'LIMIT', price: 49000 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.orders[0].type, 'LIMIT');
  assert.equal(r.seen.orders[0].price, 49000);
});

test('대조군 — stopPrice 를 직접 주면 그 값이 손절 주문이 된다', async () => {
  const r = await post({ contracts: 3, stopPrice: 49000 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.stops[0].stopPrice, 49000);
  assert.equal(r.seen.stops[0].stopSide, 'SELL');
});

// ── 계약 수 ─────────────────────────────────────────────

test('★ contracts: true 가 1계약 실주문이 되던 것', async () => {
  const r = await post({ contracts: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'contracts_unreadable');
  assertNothingSent(r, 'contracts true');
});

test('★ contracts: [5] 가 5계약이 되던 것', async () => {
  const r = await post({ contracts: [5] });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'contracts_unreadable');
  assertNothingSent(r, 'contracts [5]');
});

test('★ contracts: [[2]] 가 2계약이 되던 것', async () => {
  const r = await post({ contracts: [[2]] });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'contracts_unreadable');
  assertNothingSent(r, 'contracts [[2]]');
});

test('계약 수를 못 읽었다는 사유가 응답에 적힌다 — 수량이 0이라고 적지 않는다', async () => {
  const r = await post({ contracts: {} });
  assert.equal(r.json.error, 'contracts_unreadable');
  assert.match(r.json.message, /읽지 못/);
  assert.ok(!/0계약/.test(r.json.message), r.json.message);
});

test("contracts: 'abc' 는 못 읽은 것으로 막힌다 (전에도 막혔지만 사유가 달랐다)", async () => {
  const r = await post({ contracts: 'abc' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'contracts_unreadable');
  assertNothingSent(r, "contracts 'abc'");
});

test('읽을 수 있는 0·음수·소수는 기존 관문이 그대로 막는다', async () => {
  for (const [v, code] of [[0, 'invalid_contracts'], [-3, 'invalid_contracts'],
    [0.5, 'fractional_contracts']]) {
    const r = await post({ contracts: v });
    assert.equal(r.status, 400, `contracts ${v}`);
    assert.equal(r.json.error, code, `contracts ${v}: ${JSON.stringify(r.json)}`);
    assertNothingSent(r, `contracts ${v}`);
  }
});

test('contracts·notionalUsd 둘 다 없으면 기존 관문이 막는다', async () => {
  const r = await post({});
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'missing_quantity');
  assertNothingSent(r, 'missing');
});

// ── 명목가 ──────────────────────────────────────────────

test('★ notionalUsd: [10000] 이 100계약 ($10,000) 이 되던 것', async () => {
  const r = await post({ notionalUsd: [10000] });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'notional_unreadable');
  assertNothingSent(r, 'notionalUsd [10000]');
});

test('★ notionalUsd: true 의 거부 사유가 "1 USD" 라는 지어낸 금액이던 것', async () => {
  const r = await post({ notionalUsd: true });
  assert.equal(r.json.error, 'notional_unreadable');
  assert.ok(!/1 USD/.test(r.json.message), r.json.message);
  assert.match(r.json.message, /읽지 못/);
  assertNothingSent(r, 'notionalUsd true');
});

test("notionalUsd: 'abc' 도 '너무 작다'가 아니라 '못 읽었다'로 막힌다", async () => {
  const r = await post({ notionalUsd: 'abc' });
  assert.equal(r.json.error, 'notional_unreadable');
  assertNothingSent(r, "notionalUsd 'abc'");
});

test('읽을 수 있는데 한 계약도 안 되는 금액은 기존 사유로 막힌다', async () => {
  const r = await post({ notionalUsd: 50 });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'notional_too_small');
  assertNothingSent(r, 'notionalUsd 50');
});

// ── 손절 ────────────────────────────────────────────────

test('★ stopLossPct: true 가 1% 손절(49500)을 걸던 것', async () => {
  const r = await post({ contracts: 3, stopLossPct: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'stop_pct_unreadable');
  assertNothingSent(r, 'stopLossPct true');
});

test('★ stopLossPct: [10] 이 10% 손절(45000)을 걸던 것', async () => {
  const r = await post({ contracts: 3, stopLossPct: [10] });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'stop_pct_unreadable');
  assertNothingSent(r, 'stopLossPct [10]');
});

test('★ stopPrice: true 가 손절가 $1 이 되던 것 — 영원히 발동하지 않는 손절', async () => {
  const r = await post({ contracts: 3, stopPrice: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'stop_required');
  assertNothingSent(r, 'stopPrice true');
});

test('★ stopPrice: [49500] 이 그대로 손절가가 되던 것', async () => {
  const r = await post({ contracts: 3, stopPrice: [49500] });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'stop_required');
  assertNothingSent(r, 'stopPrice [49500]');
});

test('손절을 못 읽었으면 퍼센트로 몰래 대신하지 않는다', async () => {
  // stopLossPct: 2 가 같이 왔지만 stopPrice 를 **보냈는데 못 읽었다**.
  // 보낸 값을 버리고 다른 근거로 손절을 만들면 화면이 본 값과 달라진다.
  const r = await post({ contracts: 3, stopPrice: true, stopLossPct: 2 });
  assert.equal(r.status, 400);
  assertNothingSent(r, 'stopPrice true + pct 2');
});

test("stopPrice: 'abc' 는 전과 같이 stop_required 로 막힌다", async () => {
  const r = await post({ contracts: 3, stopPrice: 'abc' });
  assert.equal(r.json.error, 'stop_required');
  assertNothingSent(r, "stopPrice 'abc'");
});

test('stopLossPct: 0 은 읽을 수 있는 값이라 기존 stop_required 가 막는다', async () => {
  const r = await post({ contracts: 3, stopLossPct: 0 });
  assert.equal(r.json.error, 'stop_required');
  assertNothingSent(r, 'stopLossPct 0');
});

// ── 배율 ────────────────────────────────────────────────

test('★ leverage: true 가 거래소 배율을 실제로 1x 로 설정하던 것', async () => {
  const r = await post({ contracts: 3, leverage: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'leverage_unreadable');
  // 가장 중요한 단정: 막힌 주문이 **계정 배율을 이미 바꿔 놓지 않는다**
  assert.deepEqual(r.seen.leverage, []);
  assertNothingSent(r, 'leverage true');
});

test('★ leverage: [50] 이 50x 로 설정되던 것', async () => {
  const r = await post({ contracts: 3, leverage: [50] });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'leverage_unreadable');
  assert.deepEqual(r.seen.leverage, []);
});

test('배율을 1로 대신 넣지 않는다는 것이 사유에 적힌다', async () => {
  const r = await post({ contracts: 3, leverage: true });
  assert.match(r.json.message, /1배로 대신 설정하지 않습니다/);
});

test("leverage: 'abc' 도 못 읽은 것으로 막힌다", async () => {
  const r = await post({ contracts: 3, leverage: 'abc' });
  assert.equal(r.json.error, 'leverage_unreadable');
  assert.deepEqual(r.seen.leverage, []);
});

test('읽을 수 있는 배율은 그대로 거래소에 설정된다 — 자동으로 낮추지 않는다', async () => {
  const r = await post({ contracts: 3, leverage: '1e2' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.leverage[0], 100);
  assert.equal(r.seen.checklist[0].leverage.actual, 100);
});

test('범위를 벗어난 읽을 수 있는 배율은 기존 관문이 막는다', async () => {
  const r = await post({ contracts: 3, leverage: 200 });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'invalid_leverage');
  assert.deepEqual(r.seen.leverage, []);
});

test('leverage 미전달은 기본 1배다 — 이것은 의도된 기본값이다', async () => {
  const r = await post({ contracts: 3, leverage: undefined });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.leverage[0], 1);
});

// ── 지정가 ──────────────────────────────────────────────

test('★ LIMIT price: true 가 지정가 $1 로 나가던 것', async () => {
  const r = await post({ contracts: 3, type: 'LIMIT', price: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'price_unreadable');
  assertNothingSent(r, 'LIMIT price true');
});

test('★ LIMIT price: [48000] 이 그대로 지정가가 되던 것', async () => {
  const r = await post({ contracts: 3, type: 'LIMIT', price: [48000] });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'price_unreadable');
  assertNothingSent(r, 'LIMIT price [48000]');
});

test('★ 가격 없는 LIMIT 이 거래소로 나가던 것', async () => {
  const r = await post({ contracts: 3, type: 'LIMIT' });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'price_required');
  assertNothingSent(r, 'LIMIT no price');
});

test('LIMIT 에 0·음수 지정가도 막는다', async () => {
  for (const v of [0, -100]) {
    const r = await post({ contracts: 3, type: 'LIMIT', price: v });
    assert.equal(r.status, 400, `price ${v}`);
    assert.equal(r.json.error, 'price_required', `price ${v}: ${JSON.stringify(r.json)}`);
    assertNothingSent(r, `LIMIT price ${v}`);
  }
});

test('MARKET 주문은 가격을 안 보내도 그대로 나간다', async () => {
  const r = await post({ contracts: 3 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.orders[0].type, 'MARKET');
  // 라우트는 MARKET 에 `price ?? undefined` 를 넘긴다 — 지정가 칸이 비어 있다
  assert.equal(r.seen.orders[0].price, undefined);
});

// ⚠ 이 자리에 처음에는 **반대 단정**이 있었다: "MARKET 인데 못 읽을 가격을
// 보내면 그것도 막는다." 그것이 틀렸다. 시장가는 `price` 를 거래소로 보내지
// 않으므로(`type === 'LIMIT' ? price : undefined`), 쓰지도 않는 칸으로 멀쩡한
// 주문을 막는 것이었다. 같은 모양을 이 저장소에서 두 번 고쳤다 — #1029 현물
// 실행기(미사용 입력을 거절해 정상 시장가 매도를 막았다) · #1030 현물 라우트
// 명목가(지정가의 미사용 금액으로 상한을 바꿨다). 그래서 단정을 뒤집는다.

test('★ 시장가는 price 를 쓰지 않는다 — 낡은 가격으로 유효한 주문을 막지 않는다', async () => {
  for (const v of [true, NaN, 'abc', [49000], 0, -5, {}, 49000]) {
    const r = await post({ contracts: 3, type: 'MARKET', price: v });
    const label = `MARKET price ${JSON.stringify(v)}`;
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.seen.orders.length, 1, label);
    assert.equal(r.seen.orders[0].type, 'MARKET', label);
    assert.equal(r.seen.orders[0].contracts, 3, label);
    // 쓰지 않는 칸이므로 거래소로도 나가지 않는다
    assert.equal(r.seen.orders[0].price, undefined, label);
  }
});

test('★ stopPrice 를 직접 주면 stopLossPct 는 쓰이지 않는다 — 낡은 퍼센트로 막지 않는다', async () => {
  for (const v of [true, [10], 'abc', 0, -1, {}, 2]) {
    const r = await post({ contracts: 3, stopPrice: 49000, stopLossPct: v });
    const label = `stopPrice 49000 + stopLossPct ${JSON.stringify(v)}`;
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.seen.orders.length, 1, label);
    // 손절은 **준 가격 그대로**다 — 퍼센트로 다시 계산하지 않는다
    assert.equal(r.seen.stops[0].stopPrice, 49000, label);
  }
});

test('지정가는 price 를 쓰므로 못 읽으면 그대로 막는다', async () => {
  const r = await post({ contracts: 3, type: 'LIMIT', price: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'price_unreadable');
  assertNothingSent(r, 'LIMIT price true');
});

test('stopPrice 가 없으면 stopLossPct 를 쓰므로 못 읽으면 그대로 막는다', async () => {
  const r = await post({ contracts: 3, stopLossPct: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'stop_pct_unreadable');
  assertNothingSent(r, 'stopLossPct true');
});

test('관문이 소비하는 갈래에 묶여 있다 — 쓰지 않는 칸으로 막지 않는다', () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  assert.match(src, /const usesPrice = type === 'LIMIT';/);
  assert.match(src, /const usesPct = body\.stopPrice == null;/);
  assert.match(src, /if \(usesPrice && body\.price != null && price == null\)/);
  assert.match(src, /if \(usesPct && body\.stopLossPct != null/);
});

// ── 정본을 쓰는지 ───────────────────────────────────────

test('이 라우트는 수 읽기 정본을 import 한다 — 판정을 두 벌로 만들지 않는다', () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  assert.match(src, /positionAmountOrNull/);
  // 본문을 Number() 로 직접 읽는 자리가 남아 있지 않다
  const raw = src.match(/Number\(\s*body[?.]/g) || [];
  assert.deepEqual(raw, [], `본문을 Number() 로 읽는 자리가 남았다: ${raw.join(', ')}`);
});
