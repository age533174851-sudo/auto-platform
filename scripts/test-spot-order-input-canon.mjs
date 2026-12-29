// scripts/test-spot-order-input-canon.mjs
//
// **현물 주문판이 POST 전에 적은 글자를 수로 바꿔 서버 관문을 무력화하던 것.**
//
// `node --test scripts/test-*.mjs` 에 자동으로 걸린다.
//
// main 9ba32c72 의 `SpotOrderPanel.tsx:122~123`:
//
//   const px  = Number(price) || mid || 0;
//   const amt = Number(amount) || 0;
//
//   지정가 'abc'  → 현재가로 지정가 주문    (적은 적 없는 가격)
//   지정가 '0x10' → 본문 {"price":16}
//   수량   '0x10' → 본문 {"quantity":16}
//
// 서버 정본(`positionAmountOrNull`)은 그 글자를 막지만, 본문에 이미
// 평범한 숫자가 들어 있으면 막을 것이 없다. #1042 · #1044 · #1045 와
// 같은 결함군의 현물 쪽이다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const cache = new Map();
const pick = (b) => existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts';
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const r = (s) => s.startsWith('@/') ? load(pick(resolve(ROOT, 'src', s.slice(2))))
    : s.startsWith('.') ? load(pick(resolve(dirname(file), s))) : require(s);
  new Function('require', 'module', 'exports', '__dirname', js)(r, mod, mod.exports, dirname(file));
  cache.set(file, mod.exports);
  return mod.exports;
}
const PANEL = 'src/components/terminal/SpotOrderPanel.tsx';
const CANON = resolve(ROOT, 'src/lib/markets/spotOrderInput.ts');
const S = () => load(CANON);
const CE = load(resolve(ROOT, 'src/lib/engine/closeEvidence.ts'));
/** 주석 줄을 버린다 — 설명이 앵커를 대신하면 안 된다 */
const code = (rel) => readFileSync(resolve(ROOT, rel), 'utf8').split('\n')
  .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

const RADIX = ['0x10', '0X10', '0b1010', '0o12', '0xA'];
const JUNK = ['abc', '10개', 'NaN', '1,0', '--1', '1.2.3', 'Infinity', '1e'];
const DECIMAL = [['10', 10], ['  10 ', 10], ['+10', 10], ['1e1', 10], ['0.5', 0.5], ['10.', 10]];
const base = { orderType: 'MARKET', unit: 'BASE', amountRaw: '1', priceRaw: '', mid: 50_000 };

test('★ 진법·잡글자 수량은 주문이 되지 않는다 (0개로도 16개로도)', () => {
  for (const raw of [...RADIX, ...JUNK]) {
    for (const unit of ['BASE', 'QUOTE']) {
      const r = S().readSpotOrder({ ...base, unit, amountRaw: raw });
      assert.equal(r.amt, null, `${raw}/${unit}: amt=${r.amt}`);
      assert.equal(r.qty, null, `${raw}/${unit}: qty=${r.qty}`);
      assert.match(r.blockReason, /읽지 못했습니다/, `${raw}/${unit}`);
    }
  }
});

test('★ 지정가를 못 읽으면 현재가로 대신 내지 않는다', () => {
  for (const raw of [...RADIX, ...JUNK]) {
    const r = S().readSpotOrder({ ...base, orderType: 'LIMIT', priceRaw: raw });
    assert.equal(r.px, null, `${raw}: px=${r.px} (현재가 50000 으로 바뀌면 안 된다)`);
    assert.match(r.blockReason, /지정가를 수로 읽지 못했습니다/, raw);
  }
  for (const raw of ['0', '-5', '-0.1']) {
    const r = S().readSpotOrder({ ...base, orderType: 'LIMIT', priceRaw: raw });
    assert.equal(r.px, null, raw);
    assert.match(r.blockReason, /0보다 커야/, raw);
  }
});

test('십진 입력은 막히지 않는다 (거짓 차단 없음) · 서버 정본과 같은 값', () => {
  for (const [raw, want] of DECIMAL) {
    assert.equal(CE.positionAmountOrNull(raw), want, `서버 정본 ${raw}`);
    const q = S().readSpotOrder({ ...base, amountRaw: raw });
    assert.equal(q.amt, want, raw); assert.equal(q.blockReason, '', raw);
    const p = S().readSpotOrder({ ...base, orderType: 'LIMIT', priceRaw: raw });
    assert.equal(p.px, want, raw); assert.equal(p.blockReason, '', raw);
  }
});

test('지정가를 안 적었으면 칸의 안내대로 현재가다 (기존 동작 유지)', () => {
  const r = S().readSpotOrder({ ...base, orderType: 'LIMIT', priceRaw: '' });
  assert.equal(r.px, 50_000); assert.equal(r.blockReason, '');
  // 현재가도 모르면 가격 0 의 지정가가 아니라 막는다
  const n = S().readSpotOrder({ ...base, orderType: 'LIMIT', priceRaw: '', mid: null });
  assert.equal(n.px, null); assert.match(n.blockReason, /현재가를 받지 못해/);
});

test('시장가는 화면에 없는 가격 칸의 남은 글자를 기준가로 쓰지 않는다', () => {
  const r = S().readSpotOrder({ ...base, orderType: 'MARKET', unit: 'QUOTE', amountRaw: '1000', priceRaw: '10' });
  assert.equal(r.px, 50_000);
  assert.equal(r.qty, 0.02);
  assert.equal(r.costUsd, 1000);
});

test('현재가를 모르면 금액→수량 환산을 0으로 지어내지 않는다', () => {
  for (const mid of [null, undefined, 0, NaN, '0x10']) {
    const r = S().readSpotOrder({ ...base, unit: 'QUOTE', amountRaw: '100', mid });
    assert.equal(r.px, null, String(mid)); assert.equal(r.qty, null, String(mid));
    const b = S().readSpotOrder({ ...base, unit: 'BASE', amountRaw: '2', mid });
    assert.equal(b.qty, 2); assert.equal(b.costUsd, null, String(mid));
  }
});

test('빈 수량은 「입력하세요」, 0 이하는 「0보다 커야」', () => {
  assert.match(S().readSpotOrder({ ...base, unit: 'QUOTE', amountRaw: '' }).blockReason, /금액을 입력하세요/);
  assert.match(S().readSpotOrder({ ...base, unit: 'BASE', amountRaw: ' ' }).blockReason, /수량을 입력하세요/);
  assert.match(S().readSpotOrder({ ...base, amountRaw: '0' }).blockReason, /0보다 커야/);
  assert.match(S().readSpotOrder({ ...base, amountRaw: '-3' }).blockReason, /0보다 커야/);
});

test('★ 화면이 정본을 쓰고, Number() 사본으로 되돌아가지 않았다', () => {
  const src = code(PANEL);
  assert.match(src, /from '@\/lib\/markets\/spotOrderInput'/, '정본을 import 하지 않는다');
  assert.match(src, /readSpotOrder\(/, '정본을 부르지 않는다');
  assert.doesNotMatch(src, /Number\(\s*price\s*\)/, '지정가를 Number() 로 읽는다');
  assert.doesNotMatch(src, /Number\(\s*amount\s*\)/, '수량을 Number() 로 읽는다');
  assert.match(src, /blockReason/, 'submit 이 정본의 차단 이유를 보지 않는다');
});

// 실제 컴포넌트의 submit을 호출한다. 상태/조회 훅과 fetch만 합성이다.
// effect·브라우저·서버·거래소는 실행하지 않으며 응답은 고정 실패다.
async function submitSpotFixture(i) {
  const posts = [], messages = [];
  const state = ['BUY', 'MARKET', i.unit ?? 'QUOTE', '', i.amount, false, null, 1000, null];
  let cursor = 0;
  const react = {
    memo: f => f, useEffect: () => {},
    useState: () => {
      const index = cursor++;
      return [state[index], value => { state[index] = value; if (index === 6) messages.push(value); }];
    },
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  };
  const deps = {
    react,
    '@/lib/http/errorText': { errorTextOf: () => '합성 응답 실패' },
    './theme': { C: {}, FS: {}, NUM: {}, input: {}, fmtPrice: String,
      pnlColor: () => '', primaryBtn: () => ({}), ghostBtn: () => ({}) },
    './TerminalContext': { useTerminal: () => ({
      symbol: { id: 'BTCUSDT' }, auth: 'synthetic-only', mode: {},
      connections: [{ id: 'synthetic', exchange_id: 'binance' }],
      tradeMode: i.paper ? 'PAPER' : 'TESTNET', modeResolution: { ok: true, connId: 'synthetic' },
    }) },
    './AccountLine': { AccountLine: () => null },
    '@/lib/markets/tradeMode': { marketSupportsExchange: () => ({ ok: true }) },
    './PaperWallet': { usePaperAccount: () => ({ acct: { balance: 1000 } }) },
    '@/lib/hooks/useBinanceStream': { useBinanceStream: () => ({ lastPrice: i.mid }) },
    '@/lib/trading/usePaperTarget': { usePaperTarget: () => [{ kind: 'DEFAULT' }] },
    '@/lib/trading/paperTarget': { targetRequestFields: () => ({}) },
    '@/lib/markets/marketType': load(resolve(ROOT, 'src/lib/markets/marketType.ts')),
    '@/lib/markets/spotOrderInput': S(),
  };
  const js = ts.transpileModule(readFileSync(resolve(ROOT, PANEL), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  const mockFetch = async (url, options) => {
    posts.push({ url, body: JSON.parse(options.body) });
    return { ok: false, status: 400, json: async () => ({ ok: false }) };
  };
  new Function('require', 'module', 'exports', 'fetch', js)(name => {
    assert.ok(Object.hasOwn(deps, name), `합성하지 않은 의존성 ${name}`);
    return deps[name];
  }, mod, mod.exports, mockFetch);
  const buttons = [];
  const visit = value => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    if (value.type === 'button') buttons.push(value);
    (value.children ?? []).forEach(visit);
  };
  visit(mod.exports.SpotOrderPanel({}));
  const submit = buttons.find(b => b.children.includes('BTC 매수'));
  assert.ok(submit, '실제 매수 버튼');
  await submit.props.onClick();
  return { posts, messages };
}

for (const [name, amount, mid] of [
  ['시세를 못 받은 금액 환산', '100', null],
  ['양수 입력의 환산 underflow', '5e-324', 50000],
  ['양수 입력의 환산 overflow', '1e308', 1e-308],
]) {
  test(`실제 submit: PAPER ${name}은 1개 검사로 대신하지 않고 전송 전에 막는다`, async () => {
    const r = await submitSpotFixture({ paper: true, amount, mid });
    assert.equal(r.posts.length, 0, JSON.stringify(r.posts));
    assert.equal(r.messages.at(-1)?.ok, false);
    assert.match(r.messages.at(-1)?.text, /수량/);
  });
}

test('실제 submit: 정상 PAPER 금액은 환산한 수량 그대로 별도 주소로 보낸다', async () => {
  const r = await submitSpotFixture({ paper: true, amount: '100', mid: 50000 });
  assert.deepEqual(r.posts, [{ url: '/api/paper/order', body: {
    market: 'SPOT', symbol: 'BTCUSDT', side: 'LONG', quantity: 0.002, leverage: 1,
  } }]);
});

test('실제 submit: PAPER 수량 입력은 시세가 없어도 입력한 수량을 유지한다', async () => {
  const r = await submitSpotFixture({ paper: true, unit: 'BASE', amount: '2', mid: null });
  assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0].url, '/api/paper/order');
  assert.equal(r.posts[0].body.quantity, 2);
});

test('실제 submit: 거래소 시장가 금액은 시세가 없어도 quoteOrderQty를 유지한다', async () => {
  const r = await submitSpotFixture({ paper: false, amount: '100', mid: null });
  assert.deepEqual(r.posts, [{ url: '/api/binance/spot/order', body: {
    connectionId: 'synthetic', confirmToken: 'SPOT_ORDER_CONFIRMED', symbol: 'BTCUSDT',
    side: 'BUY', type: 'MARKET', quoteOrderQty: 100,
  } }]);
});
