// 포지션 뒤집기가 **화면이 본 수량을 읽지 못한 상태로 뒤집지 않는가.**
//
// 왜 이 시험이 있는가
// ───────────────────
// `/api/binance/futures/reverse` 는 청산 → 확인 → 반대 진입을 서버가
// 순서대로 쥐는 경로다. 그 첫 관문이 "화면이 본 것과 지금이 같은가"다.
//
// 고치기 전 조건은 이랬다:
//   if (Number.isFinite(expQty) && expQty > 0 && 5%초과) → 409
// 앞의 두 항이 거짓이면 세 번째를 평가하지 않고 **통과한다.** 라우트를
// 그대로 실행해서 본 값(화면 1.0 · 거래소 실제 10.0):
//
//   expectedQty: 1.0       → 409 qty_changed, 주문 0건   (관문이 작동)
//   expectedQty: 'abc'·null·누락·''·[]·{}·'1,0'·0·-1
//                          → 200, 10.0 청산 → 10.0 반대 진입
//
// 그래서 이 시험은 상태 코드만 보지 않고 **거래소 주문이 몇 건 나갔는지**
// 를 본다. 막았다고 적은 것과 막은 것은 다른 사실이다.
//
// `../order/route` 는 가로채지만 관문 판정은 이 라우트 자신의 것을 쓴다.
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

class FakeReq {
  constructor(url, init) {
    this._url = String(url); this._init = init || {};
    this._h = new Map(Object.entries((init && init.headers) || {}));
  }
  get headers() { return { get: (k) => this._h.get(String(k).toLowerCase()) ?? null }; }
  get url() { return this._url; }
  async json() { return JSON.parse(this._init.body || '{}'); }
}
STUBS.set('next/server', {
  NextRequest: FakeReq,
  NextResponse: {
    json: (body, init) => ({ __json: body, status: (init && init.status) || 200, json: async () => body }),
  },
});

/** 거래소에 실제로 나간 주문. 비어 있으면 호출이 없었다는 뜻이다. */
let ORDERS = [];
/** 거래소가 들고 있는 실제 포지션 수량 */
let ACTUAL = 1.0;
let closed = false;

STUBS.set('@/lib/supabase/admin', { getSupabaseAdmin: () => ({}), resolveUserId: async () => 'u1' });
STUBS.set('@/lib/exchanges/loadCreds', {
  loadFuturesCreds: async () => ({ ok: true, exchange: 'binance', key: 'K', secret: 'S', testnet: true }),
});
STUBS.set('@/lib/exchanges/futuresAdapter', {
  futuresPositionRisk: async () => ({
    risk: closed ? { positionAmt: 0, leverage: 20 } : { positionAmt: ACTUAL, leverage: 20 },
  }),
});
STUBS.set('../order/route', {
  POST: async (req) => {
    const b = await req.json();
    ORDERS.push(b);
    if (b.reduceOnly) closed = true;
    return { status: 200, json: async () => ({ ok: true, orderId: 'X', slOrderId: b.stopLossPct ? 'SL1' : null }) };
  },
});

const route = require(path.join(ROOT, 'src/app/api/binance/futures/reverse/route.ts'));

const BASE = {
  connectionId: 'c1', symbol: 'BTCUSDT', expectedSide: 'LONG',
  stopLossPct: 2, confirmToken: 'LIVE_ORDER_CONFIRMED',
};

async function post(body, actual = 1.0) {
  ORDERS = []; closed = false; ACTUAL = actual;
  const res = await route.POST({
    headers: { get: (k) => (k === 'x-user-id' ? 'u1' : null) },
    json: async () => ({ ...BASE, ...body }),
    url: 'https://x/api/binance/futures/reverse',
  });
  return { status: res.status, body: res.__json || {}, orders: ORDERS.slice() };
}

test('대조군 — 화면과 실제가 같으면 뒤집는다 (청산 1건 + 진입 1건)', async () => {
  const r = await post({ expectedQty: 1.0 }, 1.0);
  assert.equal(r.status, 200);
  assert.equal(r.body.stage, 'done');
  assert.equal(r.orders.length, 2, '대조군이 안 돌면 이 시험은 아무것도 못 본다');
  assert.equal(r.orders[0].reduceOnly, true, '첫 주문은 청산이어야 한다');
  assert.equal(r.orders[1].quantity, 1.0);
});

test('대조군 — 5% 넘게 다르면 409 qty_changed, 주문 0건', async () => {
  const r = await post({ expectedQty: 1.0 }, 10.0);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'qty_changed');
  assert.equal(r.orders.length, 0);
});

for (const q of ['abc', true, false, null, undefined, '', ' ', [], {}, '1,0', '1.0주', [1.0]]) {
  test(`expectedQty ${JSON.stringify(q) ?? 'undefined'} — 못 읽으면 뒤집지 않는다 (실제 10.0)`, async () => {
    const r = await post({ expectedQty: q }, 10.0);
    assert.equal(r.status, 400, `${JSON.stringify(q)} 가 관문을 통과했다`);
    assert.equal(r.body.error, 'expected_qty_unreadable');
    assert.equal(r.body.ok, false, 'ok 를 true 로 적으면 화면이 성공으로 읽는다');
    assert.equal(r.body.stage, 'precheck', '청산 전에 멈춰야 한다');
    assert.equal(r.orders.length, 0, '막았다고 적고 10.0 을 청산한 상태');
    assert.match(r.body.message, /그대로라는 뜻이 아닙니다/);
  });
}

for (const q of [0, -1, '0']) {
  test(`expectedQty ${JSON.stringify(q)} — 0 이하도 확인에 쓸 수 없다`, async () => {
    const r = await post({ expectedQty: q }, 10.0);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'expected_qty_unreadable');
    assert.equal(r.orders.length, 0);
  });
}

test('지수 표기도 수다 — 1.0e0 은 1.0 으로 읽어 확인에 쓴다', async () => {
  const r = await post({ expectedQty: '1.0e0' }, 10.0);
  assert.equal(r.status, 409, '읽을 수 있는 수를 미지로 처리하면 관문이 아니라 고장이다');
  assert.equal(r.body.error, 'qty_changed');
  assert.equal(r.orders.length, 0);
});

test('읽을 수 있는 문자열 수량은 그대로 통과한다', async () => {
  const r = await post({ expectedQty: '1.0' }, 1.0);
  assert.equal(r.status, 200);
  assert.equal(r.orders.length, 2);
});

test('손절 폭 true — 1% 를 지어내 진입에 붙이지 않는다', async () => {
  const r = await post({ expectedQty: 1.0, stopLossPct: true }, 1.0);
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'stop_required');
  assert.equal(r.orders.length, 0, '손절 없이 청산만 되면 포지션이 사라진 채로 끝난다');
});

for (const s of ['abc', null, '', 0, -1, [], '2,0']) {
  test(`손절 폭 ${JSON.stringify(s)} — 기존 stop_required 관문은 그대로다`, async () => {
    const r = await post({ expectedQty: 1.0, stopLossPct: s }, 1.0);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'stop_required');
    assert.equal(r.orders.length, 0);
  });
}

test('읽을 수 있는 손절 폭은 그대로 진입에 붙는다', async () => {
  const r = await post({ expectedQty: 1.0, stopLossPct: '2.5' }, 1.0);
  assert.equal(r.status, 200);
  assert.equal(r.orders[1].stopLossPct, 2.5);
});
