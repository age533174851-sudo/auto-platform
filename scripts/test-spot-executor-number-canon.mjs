// 현물 주문 실행기가 **수가 아니었던 값으로 거래소를 부르지 않는가.**
//
// 왜 이 시험이 있는가
// ───────────────────
// `spotOrderExecutor` 는 현물 주문의 **유일한 구현**이다(사용자 라우트와
// 감시 루프가 같이 쓴다). 수량·금액·지정가를 `Number()` 로 읽고 있었고,
// 아래 세 관문은 NaN·0·음수만 본다:
//
//   invalid_quantity · invalid_quote_qty · invalid_price
//
// `Number` 는 **boolean 과 한 칸짜리 배열을 수로 바꾼다.** 그래서 그
// 값들이 관문을 지나 거래소까지 갔다. 고치기 전에 실행기를 그대로
// 돌려서 본 값(거래소 호출만 가로채고 보유 확인·의도 관문·격자 정규화는
// 진짜 · 보유 2.0):
//
//   SELL quantity: true   → 1 단위가 나갔다
//   SELL quantity: [1]    → 1 단위가 나갔다
//   BUY  quoteOrderQty: true  → 1 금액
//   BUY  quoteOrderQty: [100] → 100 금액
//   LIMIT price: true · quantity 10 → 지정가 1 로 10 단위
//
// 그래서 이 시험은 반환 코드만 보지 않고 **거래소로 넘어간 인자**를 본다.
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

/** 거래소로 실제로 넘어간 주문. 비어 있으면 호출이 없었다는 뜻이다. */
let SENT = [];
const HELD = 2.0;

STUBS.set('./crypto', { decryptSecret: () => 'SECRET' });
STUBS.set('./binance', {
  getBalancesBinance: async () => [{ currency: 'BTC', free: String(HELD), locked: '0' }],
  getSpotPrice: async () => 50000,
  placeOrderBinance: async (_k, _s, o) => {
    SENT.push(o);
    return {
      success: true, orderId: 'OID', clientOrderId: o.clientOrderId, status: 'FILLED',
      executedQty: String(o.quantity ?? 0), cummulativeQuoteQty: String(o.quoteOrderQty ?? 0), fills: [],
    };
  },
});
// 격자 정규화는 **진짜를 쓴다** — 수량 판정의 일부다. 네트워크로 규격을
// 읽는 부분만 합성 규격으로 대신한다.
STUBS.set('@/lib/markets/venueSpecSource', {
  fetchVenueSpec: async () => ({
    venue: 'BINANCE_SPOT', symbol: 'BTCUSDT', source: 'STATIC',
    tickSize: 0.01, stepSize: 0.00001, minQty: 0.00001, maxQty: null,
    minNotional: 5, marketStepSize: null, marketMinQty: null, marketMaxQty: null,
  }),
});
STUBS.set('@/lib/strategies/ledger', { tagStrategy: async () => {} });

const CONN = {
  id: 'c1', exchange_id: 'binance', api_key: 'K', api_secret_enc: 'E',
  encrypted_secret: null, has_withdrawal: false, is_testnet: true,
};
function q() {
  const o = {
    eq: () => q(), in: () => q(), order: () => q(), limit: () => q(), gte: () => q(), lte: () => q(),
    select: () => q(),
    maybeSingle: async () => ({ data: CONN, error: null }),
    single: async () => ({ data: { id: 'row1' }, error: null }),
    then: (res, rej) => Promise.resolve({ data: [], error: null }).then(res, rej),
  };
  return o;
}
const sb = { from: () => ({ select: () => q(), insert: () => q(), update: () => q(), upsert: () => q(), delete: () => q() }) };

const { placeSpotOrder } = require(path.join(ROOT, 'src/lib/exchanges/spotOrderExecutor.ts'));

async function place(args) {
  SENT = [];
  const r = await placeSpotOrder(sb, { userId: 'u1', connectionId: 'c1', symbol: 'BTCUSDT', ...args });
  return { r, sent: SENT.slice() };
}

test('대조군 — 읽을 수 있는 수량은 그대로 거래소로 간다', async () => {
  const { r, sent } = await place({ side: 'SELL', type: 'MARKET', quantity: 0.5 });
  assert.equal(r.ok, true, '대조군이 안 나가면 이 시험은 아무것도 못 본다');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].quantity, 0.5);
});

test('대조군 — 문자열 수량·지수 표기도 수다', async () => {
  const a = await place({ side: 'SELL', type: 'MARKET', quantity: '0.5' });
  assert.equal(a.sent[0].quantity, 0.5);
  const b = await place({ side: 'BUY', type: 'MARKET', quoteOrderQty: '1e4' });
  assert.equal(b.sent[0].quoteOrderQty, 10000, '읽을 수 있는 수를 막으면 관문이 아니라 고장이다');
});

for (const v of [true, [1], ['0.5'], [[1]]]) {
  test(`SELL quantity ${JSON.stringify(v)} — 수로 못 읽으면 거래소를 부르지 않는다`, async () => {
    const { r, sent } = await place({ side: 'SELL', type: 'MARKET', quantity: v });
    assert.equal(r.ok, false, `${JSON.stringify(v)} 가 관문을 통과했다`);
    assert.equal(r.code, 'quantity_unreadable');
    assert.equal(sent.length, 0, '막았다고 적고 보유분이 나간 상태');
    assert.match(r.message, /1 단위로 대신 내지 않습니다/);
  });
}

for (const v of ['abc', '', ' ', [], {}, '1,5', 0, -1, false]) {
  test(`SELL quantity ${JSON.stringify(v)} — 기존 관문도 그대로 막는다`, async () => {
    const { r, sent } = await place({ side: 'SELL', type: 'MARKET', quantity: v });
    assert.equal(r.ok, false);
    assert.ok(r.code === 'invalid_quantity' || r.code === 'quantity_unreadable',
      `예상 밖 코드: ${r.code}`);
    assert.equal(sent.length, 0);
  });
}

for (const v of [true, [100]]) {
  test(`BUY quoteOrderQty ${JSON.stringify(v)} — 금액을 지어내지 않는다`, async () => {
    const { r, sent } = await place({ side: 'BUY', type: 'MARKET', quoteOrderQty: v });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'quote_qty_unreadable');
    assert.equal(sent.length, 0);
    assert.match(r.message, /1 로 대신 내지 않습니다/);
  });
}

test('BUY quoteOrderQty 0 — 기존 invalid_quote_qty 는 그대로다', async () => {
  const { r, sent } = await place({ side: 'BUY', type: 'MARKET', quoteOrderQty: 0 });
  assert.equal(r.code, 'invalid_quote_qty');
  assert.equal(sent.length, 0);
});

test('지정가 true — 최소 명목가를 넘겨도 지정가 1 로 내지 않는다', async () => {
  // 수량이 작으면 BELOW_MIN_NOTIONAL 로 우연히 막힌다. 수량을 키워
  // 그 우연을 없앤 상태에서 본다.
  const { r, sent } = await place({ side: 'BUY', type: 'LIMIT', quantity: 10, price: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'price_unreadable');
  assert.equal(sent.length, 0);
});

test('지정가 [49000] — 한 칸 배열도 가격이 아니다', async () => {
  const { r, sent } = await place({ side: 'BUY', type: 'LIMIT', quantity: 0.5, price: [49000] });
  assert.equal(r.code, 'price_unreadable');
  assert.equal(sent.length, 0);
});

test('대조군 — 읽을 수 있는 지정가는 그대로 간다', async () => {
  const { r, sent } = await place({ side: 'BUY', type: 'LIMIT', quantity: 0.5, price: 49000 });
  assert.equal(r.ok, true);
  assert.equal(sent[0].price, 49000);
  assert.equal(sent[0].type, 'LIMIT');
});

test('안 보낸 것과 보냈는데 못 읽은 것을 사유로 가른다', async () => {
  // 수량만 보내면 금액 미지로 막지 않는다 (quoteOrderQty 는 아예 없다).
  const a = await place({ side: 'SELL', type: 'MARKET', quantity: 0.5 });
  assert.equal(a.r.ok, true);
  // 금액을 보냈는데 못 읽으면 **금액** 사유가 나온다 — 수량 사유가 아니다.
  const b = await place({ side: 'BUY', type: 'MARKET', quoteOrderQty: true });
  assert.equal(b.r.code, 'quote_qty_unreadable');
});
