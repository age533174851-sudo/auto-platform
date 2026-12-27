// scripts/test-close-position-percent.mjs
//
// **수동 비율 청산이 말이 안 되는 비율을 「전량 청산」으로 읽었다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `/api/binance/futures/close-position` 은 `percent` 를
//
//     Number(percent) || 100                         (바이낸스)
//     Math.min(100, Math.max(0, Number(percent) || 100))   (Gate)
//
// 로 읽었다. 그래서 이 라우트를 그대로 실행하면:
//
//   percent: 0      → Gate **전량 청산** · 바이낸스 **100% 청산 요청**
//   percent: 'abc'  → 둘 다 **전량**
//   percent: null   → 둘 다 **전량**
//   percent: -5     → Gate **전량** (0으로 조인 뒤 「1계약 미만이면 전량」)
//   percent: true   → 1% 로 읽힘 · percent: [50] → 50% 로 읽힘
//
// 라이브러리 정본 `closeQuantityFor`(binanceFutures.ts)는 이미 이렇게 적고
// 막고 있다 — "0%는 '아무것도 하지 않음'이고 음수는 뜻이 없다 — 그때 100%로
// 해석해 전량을 닫으면 최악이다." 그런데 라우트가 **그 앞에서** 0을 100으로
// 바꿔 넘기므로 정본의 거절이 닿지 않았고, Gate 분기는 정본을 아예 거치지
// 않았다. 경로가 둘인데 한쪽만 고쳐져 있던 것이다.
//
// 보는 것은 응답 코드가 아니라 **거래소로 무엇이 나갔는지**다.
// 비율을 생략한 요청(기본 100%)과 정상 비율은 예전과 똑같이 나가야 한다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/binance/futures/close-position/route.ts';

const GATE_SIZE = 10; // 열린 LONG 10계약

function recorder() {
  const seen = { gateFull: [], gateOrders: [], binance: [], audits: [] };
  const gate = {
    getPositionGateFutures: async () => ({ contract: 'BTC_USDT', size: GATE_SIZE }),
    closePositionGateFutures: async (_k, _s, contract) => {
      seen.gateFull.push(contract);
      return { success: true, message: '전량 종료' };
    },
    placeOrderGateFutures: async (_k, _s, args) => {
      seen.gateOrders.push(args);
      return { id: 7, contract: args.contract, status: 'finished', size: args.size, left: 0 };
    },
  };
  const binance = {
    closePositionPercent: async (_k, _s, symbol, side, percent) => {
      seen.binance.push({ symbol, side, percent });
      return { success: true, closedQty: 1, fullClose: percent >= 100, message: 'ok' };
    },
  };
  return { seen, gate, binance };
}

function loadRoute(exchangeId, mocks, seen) {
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
        return { loadFuturesCreds: async () => ({
          ok: true, exchange: exchangeId, key: 'k', secret: 's', testnet: true }) };
      }
      if (name === '@/lib/exchanges/gateFutures') return mocks.gate;
      if (name === '@/lib/exchanges/binanceFutures') return mocks.binance;
      if (name === '@/lib/safety/auditStore') return { recordAudit: a => { seen.audits.push(a); } };
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

const OMIT = Symbol('omit');

async function post(exchangeId, percent) {
  const { seen, ...mocks } = recorder();
  const body = { connectionId: 'c1', symbol: 'BTCUSDT', positionSide: 'LONG' };
  if (percent !== OMIT) body.percent = percent;
  // 라우트의 동적 import 는 CommonJS 로 내려가면 Promise.resolve(require(..)) 다.
  const { POST } = loadRoute(exchangeId, mocks, seen);
  const res = await POST({ json: async () => body, headers: { get: () => null } });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, seen };
}

function assertNothingSent(r, label) {
  assert.equal(r.seen.gateFull.length, 0, `${label}: Gate 전량 청산이 나갔다`);
  assert.equal(r.seen.gateOrders.length, 0, `${label}: Gate 부분 청산 주문이 나갔다`);
  assert.equal(r.seen.binance.length, 0,
    `${label}: 바이낸스 청산이 percent=${r.seen.binance[0]?.percent} 로 나갔다`);
}

// ── 대조군: 멀쩡한 요청은 예전과 똑같이 나간다 ──────────────

test('대조군 — 비율 생략은 기본 100%: Gate 전량 · 바이낸스 100', async () => {
  const g = await post('gate', OMIT);
  assert.equal(g.status, 200, JSON.stringify(g.json));
  assert.equal(g.seen.gateFull.length, 1);
  const b = await post('binance', OMIT);
  assert.equal(b.status, 200, JSON.stringify(b.json));
  assert.deepEqual(b.seen.binance.map(x => x.percent), [100]);
});

test('대조군 — 50% 는 Gate 5계약 reduce-only · 바이낸스 50', async () => {
  for (const p of [50, '50']) {
    const g = await post('gate', p);
    assert.equal(g.status, 200, JSON.stringify(g.json));
    assert.equal(g.seen.gateFull.length, 0);
    assert.equal(g.seen.gateOrders.length, 1);
    assert.equal(g.seen.gateOrders[0].size, -5);
    assert.equal(g.seen.gateOrders[0].reduceOnly, true);
    const b = await post('binance', p);
    assert.deepEqual(b.seen.binance.map(x => x.percent), [50]);
  }
});

test('대조군 — 100 초과는 예전처럼 전량으로 조인다 (보유량보다 많이 닫을 수 없다)', async () => {
  const g = await post('gate', 150);
  assert.equal(g.seen.gateFull.length, 1);
  const b = await post('binance', 150);
  assert.equal(b.seen.binance.length, 1);
  assert.ok(b.seen.binance[0].percent >= 100);
});

// ── 말이 안 되는 비율은 어떤 거래소로도 나가지 않는다 ───────

const BAD = [
  ['0', 0], ["'0'", '0'], ['-5', -5], ["'-5'", '-5'], ["'abc'", 'abc'], ['null', null],
  ['빈 문자열', ''], ['공백', ' '], ['true', true], ['false', false], ['[50]', [50]],
  ['{}', {}], ["'50abc'", '50abc'], ["'0x32'", '0x32'], ['Infinity', 'Infinity'],
];

for (const exchangeId of ['gate', 'binance']) {
  for (const [label, value] of BAD) {
    test(`${exchangeId} — percent ${label} 는 청산을 보내지 않고 400 으로 거절한다`, async () => {
      const r = await post(exchangeId, value);
      assertNothingSent(r, `${exchangeId} percent ${label}`);
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.notEqual(r.json.ok, true);
      assert.notEqual(r.json.executed, true);
    });
  }
}
