// Gate 현물 주문 응답에서 **체결 사실만** 읽는다 — 요청값을 체결로 적지 않는다.
//
// `placeOrderGate`는 이렇게 적고 있었다:
//   qty:   parseFloat(d.amount || '0')
//   price: parseFloat(d.price || d.fill_price || '0')
//   message: '주문 체결'
//
// `d.amount`는 바로 위에서 `body.amount`로 **보낸 주문 수량**이다. 그래서
// 호가에 걸려만 있는 지정가가 **전량 체결**로 적혔다. `d.price`는 지정가라
// 체결가 자리에 지정가가 들어갔고, 시장가는 `d.price`가 `'0'`(falsy)이라
// `fill_price`가 없으면 **체결가 0**이 됐다. 칸이 아예 없으면 둘 다 0 —
// 확인한 적 없는 "체결 0"을 단정했다.
//
// 같은 구멍을 Binance 쪽(`OrderResult.qty`)과 Gate 선물 쪽
// (`gatePlan.gateFillOf`)은 이미 막아 뒀다. 셋 중 현물만 남아 있었다 —
// 저장소가 이름 붙인 고장 "경로가 둘인데 한쪽만 고침"이다.
//
// 체결 읽기는 **정본 하나**(`gateSpotPlan.gateSpotFillOf`)를 쓴다.
// 거래소는 부르지 않는다 — `fetch`를 가로채 응답만 가짜로 준다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src/lib/exchanges/gate.ts');

const orig = Module._resolveFilename;
Module._resolveFilename = function (req, ...a) {
  let p = null;
  if (req.startsWith('@/')) p = path.join(ROOT, 'src', req.slice(2));
  else if (req.startsWith('.')) p = path.resolve(path.dirname(a[0]?.filename || ROOT), req);
  if (p) for (const c of [p, p + '.ts', p + '.tsx', path.join(p, 'index.ts')])
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return orig.call(this, req, ...a);
};
for (const ext of ['.ts', '.tsx']) Module._extensions[ext] = (m, f) => {
  m._compile(ts.transpileModule(fs.readFileSync(f, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React,
    },
  }).outputText, f);
};

const { placeOrderGate, placeConditionalGate } = require(SRC);

/** 거래소 응답만 가짜로 준다. 주문은 나가지 않는다. */
const reply = (body, ok = true, status = 200) => {
  globalThis.fetch = async () => ({ ok, status, text: async () => JSON.stringify(body) });
};
const order = () => placeOrderGate('k', 's', {
  symbol: 'BTC/USDT', side: 'BUY', type: 'LIMIT', quantity: 0.5, price: 50000,
}, true);

test('호가에 걸려만 있는 지정가를 전량 체결로 적지 않는다', async () => {
  reply({ id: '111', currency_pair: 'BTC_USDT', side: 'buy', status: 'open',
          amount: '0.5', left: '0.5', price: '50000', filled_total: '0' });
  const r = await order();
  assert.equal(r.success, true, '거래소가 주문은 받았다');
  assert.equal(r.qty, 0, '붙은 수량은 0이다 — 요청한 0.5가 아니다');
  assert.equal(r.price, null, '붙은 것이 없으면 체결가는 없다 — 지정가를 적지 않는다');
  assert.doesNotMatch(String(r.message), /^주문 체결$/, '접수를 체결이라 적지 않는다');
  assert.match(String(r.message), /아직 체결되지 않았습니다/);
});

test('일부만 붙었으면 붙은 만큼만 적는다', async () => {
  reply({ id: '222', currency_pair: 'BTC_USDT', side: 'buy', status: 'open',
          amount: '0.5', left: '0.2', price: '50000', filled_total: '15000' });
  const r = await order();
  assert.equal(r.qty, 0.3, '0.5 - 0.2 = 0.3');
  assert.equal(r.price, 50000);
  assert.match(String(r.message), /주문 체결 0\.3/);
});

test('시장가 체결가를 0으로 적지 않는다', async () => {
  // `d.price`가 `'0'`이라 falsy다. 예전 코드는 `fill_price`가 없으면 0을 적었다.
  reply({ id: '333', currency_pair: 'BTC_USDT', side: 'buy', status: 'closed',
          amount: '0.5', left: '0', price: '0', filled_total: '25500' });
  const r = await order();
  assert.equal(r.qty, 0.5);
  assert.equal(r.price, 51000, '25,500 / 0.5 = 51,000');
  assert.notEqual(r.price, 0, '체결했는데 체결가 0을 적지 않는다');
});

test('거래소가 체결 칸을 안 주면 모른다고 적는다 — 0이 아니다', async () => {
  reply({ id: '444', currency_pair: 'BTC_USDT', side: 'buy', status: 'open' });
  const r = await order();
  assert.equal(r.qty, null, '못 읽은 것을 "체결 0"으로 단정하지 않는다');
  assert.equal(r.price, null);
  assert.match(String(r.message), /읽지 못했습니다/);
});

test('Gate가 따로 주는 체결 수량이 있으면 그쪽을 믿는다 (시장가 매수)', async () => {
  // 시장가 매수는 amount가 금액이라 `amount - left`가 수량이 아니다.
  reply({ id: '555', currency_pair: 'BTC_USDT', side: 'buy', status: 'closed',
          amount: '25500', left: '0', filled_amount: '0.5', filled_total: '25500' });
  const r = await order();
  assert.equal(r.qty, 0.5, '금액이 아니라 체결 수량을 적는다');
  assert.equal(r.price, 51000);
});

test('응답을 그대로 남긴다 (raw) · 주문 식별자·종목·방향은 그대로', async () => {
  reply({ id: '666', currency_pair: 'BTC_USDT', side: 'buy', status: 'open',
          amount: '0.5', left: '0.5' });
  const r = await order();
  assert.equal(r.orderId, '666');
  assert.equal(r.symbol, 'BTC_USDT');
  assert.equal(r.side, 'buy');
  assert.ok(r.raw && r.raw.id === '666', '원문을 버리지 않는다');
});

test('거래소가 거절하면 전과 같이 success:false 다', async () => {
  reply({ label: 'BALANCE_NOT_ENOUGH', message: 'not enough balance' }, false, 400);
  const r = await order();
  assert.equal(r.success, false);
  assert.equal(r.qty, undefined, '실패에는 체결 수량 자체가 없다');
});

test('조건부 주문 등록은 전과 같다 — 등록은 요청값을 적는 것이 맞다', async () => {
  reply({ id: '777' });
  const r = await placeConditionalGate('k', 's', {
    pair: 'BTC_USDT', triggerPrice: 48000, orderPrice: 47900,
    amount: 0.5, side: 'sell', rule: '<=',
  }, true);
  assert.equal(r.success, true);
  assert.equal(r.qty, 0.5, '등록한 수량이다 — 체결이 아니다');
  assert.equal(r.price, 47900);
  assert.match(String(r.message), /조건부 주문 등록/);
});

test('소스 앵커 — 체결을 정본 하나로 읽고, 옛 패턴이 남아 있지 않다', () => {
  const txt = fs.readFileSync(SRC, 'utf8');
  assert.match(txt, /import \{[^}]*gateSpotFillOf[^}]*\} from '\.\/gateSpotPlan'/,
    '정본을 import 해서 쓴다 — 복제하지 않는다');
  const code = txt.replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(!/parseFloat\(d\.amount/.test(code), '요청 수량을 체결로 읽던 줄이 남아 있으면 안 된다');
  assert.ok(!/parseFloat\(d\.price \|\| d\.fill_price/.test(code), '지정가를 체결가로 읽던 줄도 마찬가지다');
  assert.match(code, /gateSpotFillOf\(d\)/, '주문 응답에 정본을 적용한다');
});

test('소스 앵커 — 계약이 null 을 허용한다', () => {
  const txt = fs.readFileSync(SRC, 'utf8');
  const i = txt.indexOf('export interface GateOrderResult');
  const block = txt.slice(i, i + 1600);
  assert.match(block, /qty\?:\s*number \| null/, '체결 수량은 모를 수 있다');
  assert.match(block, /price\?:\s*number \| null/, '체결가도 모를 수 있다');
});
