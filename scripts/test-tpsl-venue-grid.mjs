// scripts/test-tpsl-venue-grid.mjs
//
// **TP/SL 라우트의 바이낸스 갈래가 호가·수량 단위 밖의 값을 거래소로 보냈다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 같은 판단이 세 곳에 있었고 한 곳만 빠져 있었다:
//
//   · Gate 갈래(같은 라우트)  → `gateStopSpec`·`gateTakeProfitSpec` 이 호가에 올린다
//   · `futuresExec.placeTpsl` → `roundTrigger` 로 tickSize 에 맞춘다
//   · **이 라우트의 바이낸스 갈래 → 받은 수를 그대로 보냈다**
//
// 이 라우트를 그대로 실행해서 본 것 (BTCUSDT · tick 0.1 · step 0.001):
//
//   slPrice 49000.07                → stopPrice 49000.07 그대로 → 거래소 -4014/-1111
//   tpPrice 52000.03                → stopPrice 52000.03 그대로
//   trailing.activationPrice 51000.04 → 그대로
//   보유 0.003 · portionPct 33      → quantity 0.00099 그대로 → -1111
//   보유 0.007 · portionPct 50      → quantity 0.0035 그대로 → -1111
//
// 그리고 거절은 **기존 보호주문을 지운 뒤에** 온다(`cancelOpenTPSL` 이 먼저
// 돈다). 그러면 손절을 옮기려던 사용자의 포지션은 옛 손절도 새 손절도 없는
// 채로 남는다. 그래서 이 시험은 **단위에 맞출 수 없는 요청이 기존 보호를
// 건드리지 않는가**도 본다.
//
// 정본은 `fillBasedExit.roundTrigger`(손절·익절 모두 진입에서 멀어지는 쪽)와
// `quantize.quantizeOrder`(reduceOnly — 규격을 못 읽어도 청산은 막지 않는다).
// 규격을 못 읽으면 값을 지어내지 않고 그대로 보낸다 — `futuresExec` 와 같은 계약.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/binance/futures/tpsl/route.ts';

/** BTCUSDT 선물 규격 모양 (바이낸스 exchangeInfo 의 LOT_SIZE·MARKET_LOT_SIZE·PRICE_FILTER) */
const BTC_FILTERS = {
  limitQty: { stepSize: 0.001, minQty: 0.001, maxQty: 1000 },
  marketQty: { stepSize: 0.001, minQty: 0.001, maxQty: 120 },
  tickSize: 0.1,
  minNotional: 100,
};

function recorder(filters) {
  const seen = { tp: [], sl: [], trail: [], cancels: 0, filterReads: 0 };
  const exchange = {
    getSymbolFilters: async () => {
      seen.filterReads += 1;
      if (filters instanceof Error) throw filters;
      return filters;
    },
    cancelOpenTPSL: async () => { seen.cancels += 1; return { success: true, cancelled: 1, message: 'ok' }; },
    placeFuturesTPSL: async (_k, _s, args) => {
      (args.type === 'STOP_MARKET' ? seen.sl : seen.tp).push(args);
      return { success: true, orderId: 1, message: 'ok' };
    },
    placeFuturesTrailingStop: async (_k, _s, args) => {
      seen.trail.push(args);
      return { success: true, orderId: 2, message: 'ok' };
    },
  };
  return { seen, exchange };
}

/** 라우트를 그 자리에서 컴파일해 돌린다. 가로채는 것은 거래소·DB·자격증명뿐이다 */
function loadRoute(exchange, position) {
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
      if (name === '@/lib/supabase/admin') {
        return { getSupabaseAdmin: () => ({}), resolveUserId: async () => 'u1' };
      }
      if (name === '@/lib/exchanges/loadCreds') {
        return {
          loadFuturesCreds: async () => ({
            ok: true, exchange: 'binance', key: 'k', secret: 's', testnet: true,
          }),
        };
      }
      if (name === '@/lib/exchanges/futuresAdapter') {
        return { futuresPositionRisk: async () => ({ risk: position }) };
      }
      if (name === '@/lib/exchanges/binanceFutures') return exchange;
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

const LONG = { positionAmt: 0.003, markPrice: 50000, liquidationPrice: 40000 };
const SHORT = { positionAmt: -0.003, markPrice: 50000, liquidationPrice: 60000 };

async function post(extra, { position = LONG, filters = BTC_FILTERS } = {}) {
  const { seen, exchange } = recorder(filters);
  const side = Number(position.positionAmt) > 0 ? 'LONG' : 'SHORT';
  const body = { connectionId: 'c1', symbol: 'BTCUSDT', positionSide: side, ...extra };
  const { POST } = loadRoute(exchange, position);
  const res = await POST({
    json: async () => body,
    headers: { get: () => null },
    url: 'http://x/api/binance/futures/tpsl',
    method: 'POST',
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, seen };
}

/** 거래소 쓰기가 하나도 없었다 — 새 주문도, 기존 보호 취소도 */
function assertUntouched(r, label) {
  assert.equal(r.seen.cancels, 0, `${label}: 기존 보호주문을 지웠다`);
  assert.equal(r.seen.tp.length + r.seen.sl.length + r.seen.trail.length, 0,
    `${label}: 주문이 나갔다`);
  assert.notEqual(r.json.ok, true, `${label}: ok:true`);
}

// ── 가격: tickSize 에 맞춘다 (진입에서 멀어지는 쪽) ───────────

test('★ LONG 손절 49000.07 은 tick 0.1 에 맞춰 49000 으로 나간다 (내림)', async () => {
  const r = await post({ slPrice: 49000.07 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.sl.length, 1);
  assert.equal(r.seen.sl[0].stopPrice, 49000);
});

test('★ LONG 익절 52000.03 은 52000.1 로 나간다 (올림)', async () => {
  const r = await post({ tpPrice: 52000.03 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.tp[0].stopPrice, 52000.1);
});

test('★ SHORT 손절 51000.04 는 51000.1 (올림) · 익절 48000.06 은 48000 (내림)', async () => {
  const r = await post({ slPrice: 51000.04, tpPrice: 48000.06 }, { position: SHORT });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.sl[0].stopPrice, 51000.1);
  assert.equal(r.seen.tp[0].stopPrice, 48000);
});

test('★ 트레일링 발동가 51000.04 (LONG) 는 51000.1 로 나간다', async () => {
  const r = await post({ trailing: { callbackRate: 1, activationPrice: 51000.04 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.trail[0].activationPrice, 51000.1);
});

test('★ 단위에 맞춘 손절이 청산가 너머가 되면 거절 — 기존 보호는 그대로', async () => {
  // 40000.05 는 청산가 40000 안쪽이지만, 내림하면 40000.0 = 청산가다
  const r = await post({ slPrice: 40000.05 });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assertUntouched(r, 'sl 40000.05');
});

// ── 수량: stepSize 에 맞춘다 (내림) ───────────────────────────

test('★ 보유 0.007 · 50% 는 0.0035 가 아니라 0.003 으로 나간다', async () => {
  const r = await post({ slPrice: 49000, portionPct: 50 },
    { position: { ...LONG, positionAmt: 0.007 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.sl[0].quantity, 0.003);
  assert.equal(r.json.portionQty, 0.003, '응답은 실제로 보낸 수량을 적는다');
});

test('★ 부동소수 꼬리 — 보유 0.7 · 10% 는 0.07 로 나간다 (0.06999999999999999 가 아니라)', async () => {
  const r = await post({ slPrice: 49000, portionPct: 10 },
    { position: { ...LONG, positionAmt: 0.7 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.sl[0].quantity, 0.07);
});

test('★ 보유 0.003 · 33% = 0.00099 는 한 칸도 안 된다 — 거절, 기존 보호는 그대로', async () => {
  const r = await post({ slPrice: 49000, portionPct: 33 });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assertUntouched(r, 'portion 33%');
});

test('★ 트레일링 부분 수량도 같은 격자를 지난다', async () => {
  const r = await post({ trailing: { callbackRate: 1 }, portionPct: 50 },
    { position: { ...LONG, positionAmt: 0.007 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.trail[0].quantity, 0.003);
});

// ── 대조군 ─────────────────────────────────────────────────

test('대조군 — 이미 단위에 맞는 값은 바뀌지 않는다', async () => {
  const r = await post({ slPrice: 49000.5, tpPrice: 52000.1 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.sl[0].stopPrice, 49000.5);
  assert.equal(r.seen.tp[0].stopPrice, 52000.1);
  assert.equal(r.seen.sl[0].quantity, undefined, '전량은 그대로 closePosition');
});

test('대조군 — 규격을 못 읽어도 보호는 막지 않는다 (값은 지어내지 않고 그대로)', async () => {
  for (const filters of [null, new Error('exchangeInfo 실패')]) {
    const r = await post({ slPrice: 49000.07, portionPct: 50 },
      { position: { ...LONG, positionAmt: 0.007 }, filters });
    const label = String(filters);
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.seen.sl[0].stopPrice, 49000.07, label);
    assert.equal(r.seen.sl[0].quantity, 0.0035, label);
  }
});
