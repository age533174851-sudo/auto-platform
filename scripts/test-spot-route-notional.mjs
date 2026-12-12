// 현물 주문 라우트가 **지어낸 금액으로 운영 모드 상한을 판정하지 않는가.**
//
// 왜 이 시험이 있는가
// ───────────────────
// `/api/binance/spot/order` 는 거래 전 점검에 명목가를 넘겨 `gateOrder` 의
// 1회 상한을 판정하게 한다. 그 금액을 `Number()` 로 읽고 있었다.
//
// `gateOrder` 머리말에 이미 적혀 있다 — "0 · NaN · null · undefined는
// '0달러짜리 주문'이 아니라 **못 읽은 것**이다." 그래서 `'abc'` 는 "주문
// 금액을 확인하지 못해 1회 상한을 …" 으로 **옳게 막혔다.** 그런데
// `Number` 는 boolean 과 한 칸짜리 배열을 수로 바꾸므로, 그 값들만 그
// 분기를 피해 갔다.
//
// 라우트를 그대로 실행해서 본 MODE 항목 판정
// (`NEXT_PUBLIC_APP_MODE=LIVE` → LIVE_SMALL, 1회 상한 $100):
//
//   quoteOrderQty: 50     → pass   (대조군)
//   quoteOrderQty: 500    → fail   (대조군, 상한 초과)
//   quoteOrderQty: 'abc'  → fail   (금액 미확인)
//   quoteOrderQty: true   → **pass** — $1 로 읽혀 상한을 지났다
//   quoteOrderQty: [100]  → **pass** — $100 으로 읽혔다
//   quantity: true · price: true → **pass** — $1
//
// 그래서 이 시험은 응답 코드가 아니라 **MODE 항목의 판정과 사유**를 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// 상한이 살아 있는 모드에서만 이 판정을 볼 수 있다. 기본값(UI_DEMO)은
// 금액과 무관하게 전부 막아서 아무것도 구분되지 않는다.
process.env.NEXT_PUBLIC_APP_MODE = 'LIVE';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Module = require('module');
const ts = require('typescript');

Module._extensions['.ts'] = function (mod, filename) {
  const out = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
      esModuleInterop: true, jsx: ts.JsxEmit.React,
    },
    fileName: filename,
  }).outputText;
  mod._compile(out, filename);
};

const STUBS = new Map();
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (STUBS.has(request)) return request;
  let r = request;
  if (r.startsWith('@/')) r = path.join(ROOT, 'src', r.slice(2));
  try { return origResolve.call(this, r, parent, ...rest); } catch (e) {
    for (const ext of ['.ts', '.tsx', '/index.ts']) {
      try { return origResolve.call(this, r + ext, parent, ...rest); } catch {}
    }
    throw e;
  }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (STUBS.has(request)) return STUBS.get(request);
  return origLoad.call(this, request, parent, isMain);
};

STUBS.set('next/server', {
  NextResponse: { json: (b, i) => ({ __json: b, status: (i && i.status) || 200 }) },
});

/** 실행기로 넘어간 주문. 이 시험은 모드 판정을 보지만 함께 센다. */
let SENT = [];
STUBS.set('@/lib/supabase/server', {
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({
        data: { exchange_id: 'binance', is_testnet: true }, error: null }) }) }) }),
      insert: async () => ({ error: null }),
    }),
  }),
  resolveUserId: async () => 'u1',
});
STUBS.set('@/lib/exchanges/spotOrderExecutor', {
  placeSpotOrder: async (_sb, a) => {
    SENT.push(a);
    return { ok: true, status: 'FILLED', clientOrderId: 'C', orderId: 'O',
             filledQty: null, avgPrice: null, venuePrecision: null, message: 'ok' };
  },
});
STUBS.set('@/lib/risk/killSwitch', { killSwitchGate: async () => ({ allowed: true }) });
STUBS.set('@/lib/risk/collectLimits', { collectAllLimits: async () => ({
  dailyLoss: null, weeklyLoss: null, lossStreak: null, aiVeto: null, aiPredictionId: null }) });
STUBS.set('@/lib/safety/safetyLog', { recordSafetyBlocks: async () => ({ error: null }) });
STUBS.set('@/lib/exchanges/binance', { getSpotServerTime: async () => Date.now() });

const route = require(path.join(ROOT, 'src/app/api/binance/spot/order/route.ts'));
const BASE = { connectionId: 'c1', symbol: 'BTCUSDT', confirmToken: 'SPOT_ORDER_CONFIRMED' };

async function modeVerdict(body) {
  SENT = [];
  const res = await route.POST({
    headers: { get: (k) => (k === 'x-user-id' ? 'u1' : null) },
    json: async () => ({ ...BASE, ...body }),
  });
  const j = res.__json || {};
  const mode = (j.checklist?.results || []).find(r => r.id === 'MODE');
  assert.ok(mode, 'MODE 항목이 점검 목록에 없다 — 이 시험이 아무것도 못 본다');
  return { status: mode.status, detail: String(mode.detail ?? ''), sent: SENT.length };
}

test('대조군 — 상한 아래 금액은 통과한다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'MARKET', quoteOrderQty: 50 });
  assert.equal(m.status, 'pass', '대조군이 안 지나면 이 시험은 아무것도 못 본다');
});

test('대조군 — 상한을 넘는 금액은 상한 사유로 막는다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'MARKET', quoteOrderQty: 500 });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /1회 상한/);
});

test('대조군 — 못 읽은 문자열은 「확인하지 못해」로 막는다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'MARKET', quoteOrderQty: 'abc' });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /확인하지 못해/);
});

for (const v of [true, [100], ['100'], [[1]]]) {
  test(`quoteOrderQty ${JSON.stringify(v)} — 지어낸 금액으로 상한을 통과하지 않는다`, async () => {
    const m = await modeVerdict({ side: 'BUY', type: 'MARKET', quoteOrderQty: v });
    assert.equal(m.status, 'fail', `${JSON.stringify(v)} 가 상한 판정을 통과했다`);
    assert.match(m.detail, /확인하지 못해/,
      '상한 초과가 아니라 **금액을 못 읽었다**로 적혀야 한다');
    assert.equal(m.sent, 0);
  });
}

test('수량·가격이 수가 아니면 곱해서 금액을 만들지 않는다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'LIMIT', quantity: true, price: true });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /확인하지 못해/);
});

test('수량·가격이 한 칸 배열이어도 금액이 아니다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'LIMIT', quantity: [10], price: [100] });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /확인하지 못해/);
});

test('읽을 수 있는 수량×가격은 그대로 금액이 된다 — 상한 아래', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'LIMIT', quantity: 0.001, price: 50000 });
  assert.equal(m.status, 'pass', '0.001 × 50000 = $50 는 상한 아래다');
});

test('읽을 수 있는 수량×가격이 상한을 넘으면 상한 사유로 막는다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'LIMIT', quantity: 0.01, price: 50000 });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /1회 상한/, '$500 는 상한 초과이고, 미지가 아니다');
});

test('quoteOrderQty 0 — 0 달러 주문이 아니라 못 읽은 것으로 막는다', async () => {
  // `gateOrder` 머리말: "0 · NaN · null 은 0달러짜리 주문이 아니라 못 읽은
  // 것이다." 여기서 0 을 그대로 넘기면 어떤 상한도 넘지 않으므로, 그 판정이
  // 열리는 자리가 된다.
  const m = await modeVerdict({ side: 'BUY', type: 'MARKET', quoteOrderQty: 0 });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /확인하지 못해/);
});

test('quoteOrderQty 음수 — 금액이 아니다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'MARKET', quoteOrderQty: -50 });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /확인하지 못해/);
});

test('수량만 읽히고 가격을 못 읽으면 금액을 만들지 않는다', async () => {
  // 한쪽만 읽힌 것을 곱해서 금액으로 쓰지 않는다. `null` 을 0 으로 접으면
  // 0 이 되고, 0 은 어떤 상한도 넘지 않는다.
  const m = await modeVerdict({ side: 'BUY', type: 'LIMIT', quantity: 0.001, price: true });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /확인하지 못해/);
});

test('가격만 읽히고 수량을 못 읽어도 같다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'LIMIT', quantity: true, price: 50000 });
  assert.equal(m.status, 'fail');
  assert.match(m.detail, /확인하지 못해/);
});

test('문자열로 온 금액도 읽는다 — 정본은 십진 문자열을 받는다', async () => {
  const m = await modeVerdict({ side: 'BUY', type: 'MARKET', quoteOrderQty: '50' });
  assert.equal(m.status, 'pass');
});

// MODE가 보는 금액은 실행기가 실제로 소비하는 필드에서만 나온다.
// 인증·DB·실행기는 위 합성 경계이며 LIVE_SMALL은 상한 판정용 모형이다.
for (const [name, body, status, reason] of [
  ['지정가의 미사용 금액으로 $500 주문을 $50로 낮추지 않는다',
    { side: 'BUY', type: 'LIMIT', quantity: 0.01, price: 50000, quoteOrderQty: 50 }, 'fail', /요청 \$500\.00/],
  ['지정가의 미사용 금액으로 $50 주문을 $500로 높이지 않는다',
    { side: 'BUY', type: 'LIMIT', quantity: 0.001, price: 50000, quoteOrderQty: 500 }, 'pass', null],
  ['지정가의 미사용 boolean 금액 대신 수량과 가격을 본다',
    { side: 'BUY', type: 'LIMIT', quantity: 0.01, price: 50000, quoteOrderQty: true }, 'fail', /요청 \$500\.00/],
  ['금액 시장가 매수는 미사용 수량·가격 대신 $50를 본다',
    { side: 'BUY', type: 'MARKET', quantity: 0.01, price: 50000, quoteOrderQty: 50 }, 'pass', null],
  ['금액 미전달 시장가 매수의 기존 수량×가격 경로는 보존한다',
    { side: 'BUY', type: 'MARKET', quantity: 0.001, price: 50000 }, 'pass', null],
  ['지정가의 미사용 금액이 있어도 가격 미확인은 그대로다',
    { side: 'BUY', type: 'LIMIT', quantity: 0.001, quoteOrderQty: 50 }, 'fail', /확인하지 못해/],
  ['음수 수량과 음수 가격을 곱해 양수 명목가를 만들지 않는다',
    { side: 'BUY', type: 'LIMIT', quantity: -0.001, price: -50000 }, 'fail', /확인하지 못해/],
  ['주문 유형의 대소문자가 달라도 지정가는 수량×가격이다',
    { side: 'buy', type: 'limit', quantity: 0.01, price: 50000, quoteOrderQty: 50 }, 'fail', /요청 \$500\.00/],
]) {
  test(name, async () => {
    const m = await modeVerdict(body);
    assert.equal(m.status, status, m.detail);
    if (reason) assert.match(m.detail, reason);
    if (status === 'fail') assert.equal(m.sent, 0);
  });
}
for (const quoteOrderQty of ['abc', true, 0, -50]) {
  test(`금액 시장가 매수의 ${JSON.stringify(quoteOrderQty)}를 수량×가격으로 대신하지 않는다`, async () => {
    const m = await modeVerdict({ side: 'BUY', type: 'MARKET',
      quoteOrderQty, quantity: 0.001, price: 50000 });
    assert.equal(m.status, 'fail', m.detail);
    assert.match(m.detail, /확인하지 못해/);
    assert.equal(m.sent, 0);
  });
}
for (const type of [undefined, '', false]) {
  test(`주문 유형 ${JSON.stringify(type)}의 기존 MARKET 기본값과 같은 금액을 본다`, async () => {
    const m = await modeVerdict({ side: 'BUY', type,
      quoteOrderQty: 500, quantity: 0.001, price: 50000 });
    assert.equal(m.status, 'fail', m.detail);
    assert.match(m.detail, /요청 \$500\.00/);
    assert.equal(m.sent, 0);
  });
}
