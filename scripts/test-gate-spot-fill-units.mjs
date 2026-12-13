// 실제 현물 실행기/어댑터/장부 판정을 사용한다. DB와 HTTP는 메모리 fixture다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Module = require('module');
const ts = require('typescript');
Module._extensions['.ts'] = (mod, filename) => mod._compile(ts.transpileModule(
  fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  }).outputText, filename);
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  return resolve.call(this, request.startsWith('@/')
    ? path.join(ROOT, 'src', request.slice(2)) : request, parent, ...rest);
};
const load = Module._load;
Module._load = function (request, parent, ...rest) {
  if (Module._resolveFilename(request, parent) === path.join(ROOT, 'src/lib/exchanges/crypto.ts')) {
    return { decryptSecret: value => {
      assert.equal(value, 'fixture-ciphertext');
      return 'fixture-secret';
    } };
  }
  return load.call(this, request, parent, ...rest);
};
const { placeSpotOrder } = require(path.join(ROOT, 'src/lib/exchanges/spotOrderExecutor.ts'));
const { gateSpotFillOf } = require(path.join(ROOT, 'src/lib/exchanges/gateSpotPlan.ts'));

const receipt = extra => ({ id: 'fixture-order', amount: '100', left: '0',
  filled_total: '100', status: 'closed', ...extra });

async function execute(response, { duplicate = false, side = 'BUY', type = 'MARKET' } = {}) {
  const writes = [], requests = [];
  const sb = { from(table) {
    if (table === 'exchange_connections') {
      const filters = [];
      const read = {
        select() { return read; },
        eq(key, value) { filters.push([key, value]); return read; },
        async maybeSingle() {
          assert.deepEqual(filters, [['id', 'fixture-connection'], ['user_id', 'fixture-user']]);
          return { data: { id: 'fixture-connection', exchange_id: 'gate', api_key: 'fixture-key',
            api_secret_enc: 'fixture-ciphertext', has_withdrawal: false, is_testnet: true }, error: null };
        },
      };
      return read;
    }
    assert.equal(table, 'live_orders');
    return {
      insert(row) {
        writes.push({ kind: 'insert', row });
        return { select: () => ({ single: async () => ({ data: { id: 'fixture-ledger' }, error: null }) }) };
      },
      update(row) { return { eq: async (key, value) => {
        assert.equal(key, 'id'); assert.equal(value, 'fixture-ledger');
        writes.push({ kind: 'update', row }); return { error: null };
      } }; },
    };
  } };
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input)), method = init.method || 'GET';
    requests.push({ host: url.hostname, method, path: url.pathname,
      body: init.body ? JSON.parse(init.body) : null });
    assert.equal(url.origin, 'https://api-testnet.gateapi.io');
    if (method === 'GET' && url.pathname.startsWith('/api/v4/spot/orders/t-')) {
      assert.equal(url.searchParams.get('currency_pair'), 'BTC_USDT');
      return new Response(JSON.stringify(duplicate ? response : { label: 'ORDER_NOT_FOUND' }),
        { status: duplicate ? 200 : 404 });
    }
    if (method === 'GET' && url.pathname === '/api/v4/spot/currency_pairs/BTC_USDT') {
      return new Response(JSON.stringify({ id: 'BTC_USDT', amount_precision: 6, precision: 2,
        min_base_amount: '0.000001', min_quote_amount: '1', trade_status: 'tradable' }));
    }
    if (method === 'GET' && url.pathname === '/api/v4/spot/accounts') {
      return new Response(JSON.stringify([{ currency: 'BTC', available: '2', locked: '0' }]));
    }
    assert.equal(method, 'POST'); assert.equal(url.pathname, '/api/v4/spot/orders');
    return new Response(JSON.stringify(response));
  };
  try {
    const result = await placeSpotOrder(sb, { userId: 'fixture-user', connectionId: 'fixture-connection',
      symbol: 'BTCUSDT', side, type, quoteOrderQty: side === 'BUY' && type === 'MARKET' ? 100 : null,
      quantity: side === 'BUY' && type === 'MARKET' ? null : 0.002,
      price: type === 'LIMIT' ? 50000 : null });
    // 어댑터가 catch한 assertion도 놓치지 않도록 반환 뒤 전체 호출을 대조한다.
    assert(requests.every(r => r.host === 'api-testnet.gateapi.io'));
    const methods = requests.map(r => r.method);
    assert.deepEqual(methods, duplicate ? ['GET'] : side === 'SELL'
      ? ['GET', 'GET', 'GET', 'POST'] : ['GET', 'GET', 'POST']);
    const paths = requests.map(r => r.path.startsWith('/api/v4/spot/orders/t-')
      ? '/api/v4/spot/orders/t-fixture' : r.path);
    assert.deepEqual(paths, duplicate ? ['/api/v4/spot/orders/t-fixture'] : [
      ...(side === 'SELL' ? ['/api/v4/spot/accounts'] : []),
      '/api/v4/spot/orders/t-fixture', '/api/v4/spot/currency_pairs/BTC_USDT', '/api/v4/spot/orders',
    ]);
    if (!duplicate) {
      const sent = requests.at(-1).body;
      assert.equal(sent.currency_pair, 'BTC_USDT');
      assert.equal(sent.side, side.toLowerCase()); assert.equal(sent.type, type.toLowerCase());
      assert.equal(sent.amount, side === 'BUY' && type === 'MARKET' ? '100' : '0.002');
    }
    return { result, writes, requests, final: writes.filter(w => w.kind === 'update').at(-1)?.row };
  } finally { globalThis.fetch = original; }
}

for (const duplicate of [false, true]) {
  for (const [name, extra] of [
    ['응답에 유형 없음', {}],
    ['응답도 시장가 매수', { type: 'market', side: 'buy' }],
    ['부분 지출', { left: '40', filled_total: '60' }],
    ['평균가가 있어도 수량 증거 없음', { avg_deal_price: '50000' }],
    ['주문가로 수량을 추측하지 않음', { price: '50000' }],
    ['취소 응답', { status: 'cancelled' }],
    ['요청의 단위 보존', { type: 'limit', side: 'buy' }],
  ]) {
    test(`${duplicate ? '기존 표식 대조' : '신규 응답'}: ${name}의 100 USDT를 100 BTC 체결로 쓰지 않는다`, async () => {
      const r = await execute(receipt(extra), { duplicate });
      assert.equal(r.final.filled_qty, null);
      assert.equal(r.final.status, 'RECONCILED');
      assert(r.writes.every(w => w.row.status !== 'FILLED'));
      assert.equal(r.result.status, r.final.status);
      assert.equal(r.result.filledQty, undefined);
      if (duplicate) {
        assert.equal(r.result.code, 'duplicate');
        assert(r.writes.every(w => w.row.status !== 'SENT'));
      } else assert.match(r.result.message, /체결 미확정/);
    });
  }
}

for (const [name, extra, expected] of [
  ['명시 base 체결', { filled_amount: '0.002' }, 0.002],
  ['대체 base 칸', { filled_base_amount: '0.002' }, 0.002],
  ['명시 부분 체결', { filled_amount: '0.001' }, 0.001],
  ['명시 미체결 0', { filled_amount: '0' }, 0],
]) {
  for (const duplicate of [false, true]) {
    test(`${name}은 ${duplicate ? '표식 대조' : '신규 응답'}에서도 보존한다`, async () => {
      const r = await execute(receipt(extra), { duplicate });
      assert.equal(r.final.filled_qty, expected);
      assert.equal(r.final.status, expected > 0 ? 'FILLED' : 'RECONCILED');
      assert.equal(r.result.status, r.final.status);
    });
  }
}

for (const [side, type] of [['SELL', 'MARKET'], ['BUY', 'LIMIT'], ['SELL', 'LIMIT']]) {
  test(`${type} ${side}의 base amount-left는 보존한다`, async () => {
    const r = await execute(receipt({ amount: '0.002', left: '0.001', filled_total: '50',
      type: type.toLowerCase(), side: side.toLowerCase() }), { side, type });
    assert.equal(r.final.filled_qty, 0.001);
    assert.equal(r.final.status, 'FILLED');
    assert.equal(r.result.filledQty, 0.001);
    assert.equal(r.final.avg_price, 50000);
  });
}

test('단독 응답의 market/buy도 금액을 base 체결로 읽지 않는다', () => {
  assert.equal(gateSpotFillOf(receipt({ type: 'market', side: 'buy' })).filledQty, null);
});
