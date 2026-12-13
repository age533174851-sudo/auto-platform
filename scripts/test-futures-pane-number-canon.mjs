// scripts/test-futures-pane-number-canon.mjs
//
// **선물 주문판이 적은 글자를 수로 바꿔 보내지 않는다.**
//
// `Number('0x10')` 은 16이다. 주문판의 지정가·수량 칸은 사용자가 적은
// 글자를 그대로 들고 있고(`inputMode="decimal"` 은 키보드 힌트일 뿐
// 검증이 아니며 붙여넣기는 막히지 않는다), 그것을 본문에 실어
// `/api/binance/futures/order`(USDT-M 실주문)로 보낸다. 그래서
// **서버의 거부 규칙은 이미 수가 된 16만 보고 통과시킨다.**
//
// 수정 전 main(ee08802a)에서 실제로 돌려 본 값:
//   개수칸 '0x10'            → quantity 16 (16개 주문)
//   지정가 '0x10'            → price 16
//   지정가 '0x10' + USDT 1000 → 환산 기준가가 50,000 대신 16 → **62.5개**
//                              (의도는 0.02개 — 3,125배)
//   USDT 총액 '0x3e8'        → 1000 USDT · 증거금 '0x64' → 100 · 가용% '0x32' → 50
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import Module from 'node:module';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const cache = new Map();
const pick = b => existsSync(b + '.ts') ? b + '.ts' : (existsSync(b + '.tsx') ? b + '.tsx' : b + '/index.ts');
function load(p) {
  if (cache.has(p)) return cache.get(p);
  const js = ts.transpileModule(readFileSync(p, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
  }).outputText;
  const mod = { exports: {} };
  cache.set(p, mod.exports);
  const req = s => {
    if (s.startsWith('@/')) return load(pick(resolve(ROOT, 'src', s.slice(2))));
    if (s.startsWith('.')) return load(pick(resolve(dirname(p), s).replace(/\.(ts|tsx)$/, '')));
    return Module.createRequire(p)(s);
  };
  new Function('require', 'module', 'exports', '__dirname', js)(req, mod, mod.exports, dirname(p));
  cache.set(p, mod.exports);
  return mod.exports;
}
const { convertQuantity } = load(resolve(ROOT, 'src/lib/markets/quantityInput.ts'));
const { positionAmountOrNull } = load(resolve(ROOT, 'src/lib/engine/closeEvidence.ts'));

/** 주석 줄을 떼고 읽는다 — 주석에 적힌 글자가 앵커를 대신하지 않도록 */
function codeOf(rel) {
  return readFileSync(resolve(ROOT, rel), 'utf8')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
}
const PANE = 'src/components/terminal/OrderPane.tsx';
const QIN = 'src/lib/markets/quantityInput.ts';

// ── ① 정본이 진법 글자를 읽지 않는다 ──
test('정본: 진법 글자는 읽지 못한 것이다', () => {
  for (const v of ['0x10', '0b1010', '0o12', '0X10', '0B11', '0O7'])
    assert.equal(positionAmountOrNull(v), null, v);
});
test('정본: 사람이 적는 십진수는 그대로 읽는다', () => {
  assert.equal(positionAmountOrNull('0.5'), 0.5);
  assert.equal(positionAmountOrNull('1e2'), 100);
  assert.equal(positionAmountOrNull('+3'), 3);
  assert.equal(positionAmountOrNull(' 2 '), 2);
  assert.equal(positionAmountOrNull('1000'), 1000);
});

// ── ② 환산기가 진법 글자로 수량을 만들지 않는다 (실제 코드 실행) ──
const conv = (mode, value, over = {}) =>
  convertQuantity({ mode, value, price: 50000, leverage: 10, availableUsd: 10000, ...over });

test('환산기: USDT 총액칸의 0x3e8 이 1000 USDT 가 되지 않는다', () => {
  const r = conv('QUOTE_NOTIONAL', '0x3e8');
  assert.equal(r.ok, false);
  assert.equal(r.baseQty, null);
});
test('환산기: 증거금칸의 0x64 가 100 USDT 가 되지 않는다', () => {
  const r = conv('INITIAL_MARGIN', '0x64');
  assert.equal(r.ok, false);
  assert.equal(r.baseQty, null);
});
test('환산기: 가용%칸의 0x32 가 50% 가 되지 않는다', () => {
  const r = conv('ACCOUNT_PERCENT', '0x32');
  assert.equal(r.ok, false);
  assert.equal(r.baseQty, null);
});
test('환산기: 코인 개수칸의 0x10 이 16개가 되지 않는다', () => {
  const r = conv('BASE_ASSET', '0x10');
  assert.equal(r.ok, false);
  assert.equal(r.baseQty, null);
});
test('환산기: 2진·8진도 같다', () => {
  for (const v of ['0b1010', '0o12']) {
    assert.equal(conv('QUOTE_NOTIONAL', v).ok, false, v);
    assert.equal(conv('BASE_ASSET', v).ok, false, v);
  }
});
test('환산기 [대조군]: 읽을 수 있는 수는 전과 같은 값이다', () => {
  assert.equal(conv('BASE_ASSET', '0.5').baseQty, 0.5);
  assert.equal(conv('QUOTE_NOTIONAL', '1000').baseQty, 0.02);
  assert.equal(conv('QUOTE_NOTIONAL', '1e2').baseQty, 0.002);
  assert.equal(conv('INITIAL_MARGIN', '100').baseQty, 0.02);
  assert.equal(conv('BASE_ASSET', ' 2 ').baseQty, 2);
  assert.equal(conv('BASE_ASSET', '+3').baseQty, 3);
});
test('환산기 [대조군]: 수가 아닌 글자는 전과 같이 막힌다', () => {
  for (const v of ['abc', '10주', '', '  ']) {
    assert.equal(conv('BASE_ASSET', v).ok, false, v);
    assert.equal(conv('QUOTE_NOTIONAL', v).ok, false, v);
  }
});
test('환산기 [대조군]: 못 읽은 가용자산을 0으로 치지 않는다', () => {
  const r = conv('ACCOUNT_PERCENT', '50', { availableUsd: null });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'EQUITY_UNKNOWN');
});

// ── ③ 환산기가 정본을 쓴다 (사본을 다시 만들지 않는다) ──
test('환산기는 정본 하나를 import 한다', () => {
  const c = codeOf(QIN);
  assert.match(c, /import \{ positionAmountOrNull \} from '\.\.\/engine\/closeEvidence'/);
  assert.match(c, /const num = \(v: any\): number \| null => positionAmountOrNull\(v\)/);
  assert.equal(/const n = Number\(v\)/.test(c), false, 'Number(v) 사본이 남아 있다');
});

// ── ④ 주문판이 적은 글자를 수로 바꿔 보내지 않는다 ──
test('주문판에 Number(price)·Number(qty) 가 남아 있지 않다', () => {
  const c = codeOf(PANE);
  assert.equal(/Number\(price\)/.test(c), false, 'Number(price) 가 남아 있다');
  assert.equal(/Number\(qty\)/.test(c), false, 'Number(qty) 가 남아 있다');
});
test('주문판이 정본으로 두 칸을 읽는다', () => {
  const c = codeOf(PANE);
  assert.match(c, /import \{ positionAmountOrNull \} from '@\/lib\/engine\/closeEvidence'/);
  assert.match(c, /const priceNum = positionAmountOrNull\(price\)/);
  assert.match(c, /const typedQty = positionAmountOrNull\(qty\) \?\? NaN/);
});
test('본문의 지정가가 정본으로 읽은 값이다', () => {
  const c = codeOf(PANE);
  assert.match(c, /price: orderType === 'LIMIT' \? \(priceNum \|\| undefined\) : undefined/);
});
test('환산 기준가가 정본으로 읽은 값이다 — 0x10 이 기준가 16 이 되지 않는다', () => {
  const c = codeOf(PANE);
  assert.match(c, /const unitPx = \(priceNum \|\| mid\) \|\| 0/);
});
test('못 읽은 칸은 보내지 않는다 — submit 이 멈춘다', () => {
  const c = codeOf(PANE);
  assert.match(c, /if \(qtyUnreadable\) \{/);
  assert.match(c, /if \(priceUnreadable\) \{/);
  assert.match(c, /수량을 수로 읽지 못했습니다/);
  assert.match(c, /지정가를 수로 읽지 못했습니다/);
  // 관문이 '수량을 입력하세요' 보다 **앞에** 있어야 한다 — 뒤에 있으면
  // 적은 사람이 "안 적었다"는 말을 듣는다.
  assert.ok(c.indexOf('if (qtyUnreadable)') < c.indexOf("text: '수량을 입력하세요'"),
    '읽기 관문이 수량 관문보다 뒤에 있다');
});
test('못 읽은 칸은 누르기 전에 화면에 적힌다', () => {
  const c = codeOf(PANE);
  assert.match(c, /\{\(qtyUnreadable \|\| priceUnreadable\) && \(/);
  // 두 자리(관문 + 렌더)에서 쓰여야 한다
  assert.ok((c.match(/qtyUnreadable/g) || []).length >= 3, 'qtyUnreadable 배선이 모자라다');
  assert.ok((c.match(/priceUnreadable/g) || []).length >= 3, 'priceUnreadable 배선이 모자라다');
});
test('빈 칸은 읽기 실패가 아니다 — 지우는 중에 경고가 뜨지 않는다', () => {
  const c = codeOf(PANE);
  assert.match(c, /price\.trim\(\) !== ''/);
  assert.match(c, /qty\.trim\(\) !== ''/);
});
