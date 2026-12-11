// 주식 주문 라우트가 **수로 읽지 못한 수량·가격으로 증권사를 부르지
// 않는가.**
//
// 왜 이 시험이 있는가
// ───────────────────
// 화면(`StockOrderPanel`)은 이미 양수·정수를 확인한다. 그런데 확인이
// 화면에만 있으면 다른 호출자는 그 관문을 지나지 않는다. 고치기 전에
// 이 라우트를 그대로 실행해서 본 값:
//
//   quantity: true    → 증권사에 1주
//   quantity: 'abc'   → 증권사에 NaN
//   quantity: null·'' → 증권사에 0주
//   quantity: -5      → 증권사에 -5주
//   price: true       → 지정가 1원
//
// 전부 status 200 이었다. 그래서 시험은 **증권사 호출을 가로채서 무엇이
// 나갔는지** 본다 — 응답 코드만 보면 "막았다"와 "막았다고 적었다"를
// 구분할 수 없다.
//
// 점검 목록·운영 모드·무시 처리는 **진짜를 쓴다.** 거기까지 가짜로
// 바꾸면 이 시험은 라우트가 아니라 스텁을 시험한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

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
  NextResponse: {
    json: (body, init) => ({ __json: body, status: (init && init.status) || 200 }),
  },
});

/** 증권사에 실제로 나간 주문. 비어 있으면 호출이 없었다는 뜻이다. */
let PLACED = [];

STUBS.set('@/lib/supabase/admin', {
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({
        data: {
          id: 'c1', exchange_id: 'kis', api_key: 'K', api_secret_enc: 'E',
          account_no: '12345678-01', is_testnet: true,
        }, error: null }) }) }) }),
      insert: async () => ({ error: null }),
    }),
  }),
  resolveUserId: async () => 'u1',
});
STUBS.set('@/lib/exchanges/crypto', { decryptSecret: () => 'S' });
STUBS.set('@/lib/exchanges/kisTokenCache', { supabaseTokenCache: () => ({}) });
STUBS.set('@/lib/exchanges/kis', {
  getAccessToken: async () => ({ token: 'T', error: null, cacheNote: null }),
  getKisPrice: async () => ({ price: 70000, message: null }),
  getKisBalance: async () => ({ cash: 100_000_000 }),
  placeKisOrder: async (_c, _t, o) => {
    PLACED.push(o);
    return { ok: true, orderNo: 'ORD1', message: '주문 접수', plan: null };
  },
});
STUBS.set('@/lib/risk/killSwitch', { killSwitchGate: async () => ({ allowed: true }) });
STUBS.set('@/lib/risk/collectLimits', { collectAllLimits: async () => ({
  dailyLoss: null, weeklyLoss: null, lossStreak: null, aiVeto: null, aiPredictionId: null,
}) });
STUBS.set('@/lib/safety/safetyLog', { recordSafetyBlocks: async () => ({ error: null }) });
// 장 개장 여부는 바깥 사실(시계)이다 — 열어 둔다. 여기서 막히면 수량
// 관문을 시험하지 못한다.
STUBS.set('@/lib/markets/marketHours', {
  marketOfSymbol: (s) => (/^\d{6}$/.test(String(s)) ? 'KRX' : null),
  marketPhase: () => ({ canOrder: true, reason: '정규장', holidaysKnown: true }),
});

const route = require(path.join(ROOT, 'src/app/api/stock/order/route.ts'));

// 화면이 "네"를 눌렀을 때 보내는 무시 목록. 이걸 안 보내면 운영 모드·
// 시계 항목에서 막혀 수량 관문까지 가지 않는다.
const OV = ['MODE', 'CLOCK_SKEW', 'SUBACCOUNT_LIMIT', 'DAILY_LOSS_LIMIT',
  'WEEKLY_LOSS_LIMIT', 'LOSS_STREAK', 'SPREAD_COST', 'MARGIN_SUFFICIENT'];

async function post(body) {
  PLACED = [];
  const res = await route.POST({
    headers: { get: (k) => (k === 'x-user-id' ? 'u1' : null) },
    json: async () => ({ connectionId: 'c1', symbol: '005930', overrideChecks: OV, ...body }),
  });
  return { status: res.status, body: res.__json || {}, placed: PLACED };
}

test('대조군 — 읽을 수 있는 수량은 그대로 증권사에 간다', async () => {
  const r = await post({ side: 'BUY', quantity: 10, stopLossPct: 2 });
  assert.equal(r.status, 200);
  assert.equal(r.placed.length, 1, '대조군이 주문을 안 내면 이 시험은 아무것도 못 본다');
  assert.equal(r.placed[0].quantity, 10);
});

test('지수 표기도 수다 — 1e3 은 1000주로 나간다', async () => {
  const r = await post({ side: 'BUY', quantity: '1e3' });
  assert.equal(r.status, 200);
  assert.equal(r.placed[0].quantity, 1000, '읽을 수 있는 수를 막으면 관문이 아니라 고장이다');
});

for (const q of [true, false, 'abc', '5,0', '10주', null, undefined, '', ' ', [], {}, [10]]) {
  test(`수량 ${JSON.stringify(q) ?? 'undefined'} — 수로 못 읽으면 증권사를 부르지 않는다`, async () => {
    const r = await post({ side: 'BUY', quantity: q });
    assert.equal(r.status, 400, `${JSON.stringify(q)} 가 통과했다`);
    assert.equal(r.body.error, 'quantity_unreadable');
    assert.equal(r.body.ok, false, 'ok 를 true 로 적으면 화면이 성공으로 읽는다');
    assert.equal(r.placed.length, 0, '막았다고 적고 주문은 나간 상태');
    assert.match(r.body.message, /0주로 대신 내지 않습니다/);
  });
}

for (const q of [0, -5, '0', '-0.5']) {
  test(`수량 ${JSON.stringify(q)} — 0 이하는 거절한다`, async () => {
    const r = await post({ side: 'BUY', quantity: q });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'invalid_quantity');
    assert.equal(r.body.ok, false);
    assert.equal(r.placed.length, 0);
  });
}

test('매도 경로도 같다 — 점검 목록이 수량을 안 보는 쪽이 매도다', async () => {
  const r = await post({ side: 'SELL', quantity: 'abc' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'quantity_unreadable');
  assert.equal(r.placed.length, 0);
});

test('지정가 가격 true — 1원 주문으로 만들지 않는다', async () => {
  const r = await post({ side: 'SELL', quantity: 10, orderType: 'LIMIT', price: true });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'price_unreadable');
  assert.equal(r.body.ok, false);
  assert.equal(r.placed.length, 0);
});

test('지정가 가격 0 — 기존 관문(price_required)은 그대로다', async () => {
  const r = await post({ side: 'SELL', quantity: 10, orderType: 'LIMIT', price: 0 });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'price_required');
  assert.equal(r.placed.length, 0);
});

test('지정가 대조군 — 읽을 수 있는 가격은 그대로 나간다', async () => {
  const r = await post({ side: 'SELL', quantity: 10, orderType: 'LIMIT', price: 71000 });
  assert.equal(r.status, 200);
  assert.equal(r.placed[0].price, 71000);
  assert.equal(r.placed[0].orderType, 'LIMIT');
});

test('시장가는 가격을 요구하지 않는다 — price 는 null 로 나간다', async () => {
  const r = await post({ side: 'SELL', quantity: 10, orderType: 'MARKET', price: 'abc' });
  assert.equal(r.status, 200);
  assert.equal(r.placed[0].price, null);
});

test('손절 폭 true — 1% 로 읽어 사용자가 적지 않은 폭을 적지 않는다', async () => {
  const r = await post({ side: 'BUY', quantity: 10, stopLossPct: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.sizing.known, false);
  assert.equal(r.body.sizing.effectiveStopPct, null);
  assert.match(r.body.sizing.reason, /손절 폭이 없습니다/,
    'true 가 1 로 읽히면 사유가 "손절 폭이 없습니다"가 아니다');
});
