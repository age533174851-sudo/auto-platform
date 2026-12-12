// scripts/test-stock-order-input-canon.mjs
//
// **화면이 POST 전에 수로 바꿔서 서버 관문이 볼 원문을 지웠다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// main 9568d19a 에서 `StockOrderPanel.tsx:77~84` 의 관문 순서를 그대로
// 돌려 확인한 것 (실주문 경로다 — `isLive` 면 확인창까지 띄우고 실제
// 자금이 나간다):
//
//   입력 '0x10'        화면 통과 → 본문 {"quantity":16,"price":70000}
//   입력 '0b1010'      화면 통과 → 본문 {"quantity":10,...}
//   입력 '0o12'        화면 통과 → 본문 {"quantity":10,...}
//   가격 '0x10'        화면 통과 → 본문 {"quantity":10,"price":16}
//   입력 '10주'·'abc'  화면이 막음 (대조군)
//
// 그리고 그 본문이 `kisCore.buildOrderBody` 를 지나면
// **`ORD_QTY="16"`** 이 된다 — 16주 매수 주문이다.
//
// 서버 쪽은 이미 막는다: `positionAmountOrNull('0x10') === null`.
// 막지 못한 이유는 **본문에 이미 평범한 숫자 16 이 들어 있었기**
// 때문이다. `/api/stock/order` 의 주석이 "주문을 내는 쪽이 아니라
// 그리는 쪽에 관문이 있는 것이다"라고 적어 둔 그 수정(#1026)의 나머지
// 절반이다 — 관문이 둘인데 앞의 것이 뒤의 것이 볼 증거를 지웠다.
//
// 이 시험은 ①진법 글자가 막히는지 ②**십진 입력이 막히지 않는지**
// (거짓 차단) ③화면과 서버가 같은 답을 내는지 ④화면이 사본으로
// 되돌아가지 않았는지를 본다.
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
const PANEL = 'src/components/terminal/StockOrderPanel.tsx';
const CANON = 'src/lib/markets/stockOrderInput.ts';
const S = load(resolve(ROOT, CANON));
const CE = load(resolve(ROOT, 'src/lib/engine/closeEvidence.ts'));
const K = load(resolve(ROOT, 'src/lib/exchanges/kisCore.ts'));
/** 내 설명 주석이 앵커를 대신하면 안 된다 — 주석 줄을 먼저 버린다 */
const code = (rel) => readFileSync(resolve(ROOT, rel), 'utf8').split('\n')
  .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

/** 진법 글자 — `Number()` 는 수로 읽고 정본은 막는다. 이것이 우회였다 */
const RADIX = ['0x10', '0X10', '0b1010', '0B1010', '0o12', '0O12', '0xA', '0b1'];
/** 그 밖에 수가 아닌 것 */
const JUNK = ['', ' ', '\t', '10주', 'abc', 'NaN', '1,0', '1 0', '--1', '1.2.3',
  'Infinity', '1e', '0x', null, undefined, true, false, [10], [[10]], {}, NaN, Infinity];
/** 읽을 수 있는 정수 수량 — 막히면 거짓 차단이다 */
const WHOLE = [['10', 10], [10, 10], ['  10  ', 10], ['+10', 10], ['1e1', 10],
  ['10.', 10], ['10.0', 10], ['0010', 10], [1, 1]];

// ── 1. 수량 ──

test('★ 진법으로 적은 수량은 주문이 되지 않는다', () => {
  for (const raw of RADIX) {
    const r = S.stockOrderQty(raw);
    assert.equal(r.kind, 'UNREADABLE', `${JSON.stringify(raw)}: kind=${r.kind}`);
    assert.equal(r.shares, undefined, `${JSON.stringify(raw)}: 수량을 만들었다`);
    assert.match(S.stockQtyMessage(r), /읽지 못했습니다/);
  }
});

test('수가 아닌 것은 0주로 대신 내지 않는다', () => {
  for (const raw of JUNK) {
    const r = S.stockOrderQty(raw);
    assert.equal(r.kind, 'UNREADABLE', `${JSON.stringify(raw)}: kind=${r.kind}`);
  }
});

test('읽을 수 있는 정수 수량은 막히지 않는다 (거짓 차단 없음)', () => {
  for (const [raw, want] of WHOLE) {
    const r = S.stockOrderQty(raw);
    assert.equal(r.kind, 'OK', `${JSON.stringify(raw)}: kind=${r.kind}`);
    assert.equal(r.shares, want, `${JSON.stringify(raw)}`);
    assert.equal(S.stockQtyMessage(r), '');
  }
});

test('0·음수는 「못 읽음」이 아니라 「0보다 커야 한다」다', () => {
  for (const raw of ['0', 0, '-0', '-5', -5, '0.0']) {
    const r = S.stockOrderQty(raw);
    assert.equal(r.kind, 'NOT_POSITIVE', `${JSON.stringify(raw)}: kind=${r.kind}`);
    assert.match(S.stockQtyMessage(r), /0보다 커야/);
  }
});

test('소수 주는 반올림하지 않고 막는다', () => {
  for (const raw of ['1.5', 1.5, '0.5', '10.25']) {
    const r = S.stockOrderQty(raw);
    assert.equal(r.kind, 'NOT_WHOLE', `${JSON.stringify(raw)}: kind=${r.kind}`);
    assert.match(S.stockQtyMessage(r), /정수/);
  }
});

// ── 2. 지정가 ──

test('★ 진법으로 적은 지정가는 주문이 되지 않는다', () => {
  for (const raw of RADIX) {
    const r = S.stockOrderPrice(raw);
    assert.equal(r.kind, 'UNREADABLE', `${JSON.stringify(raw)}: kind=${r.kind}`);
    assert.equal(r.price, undefined);
  }
});

test('지정가는 소수를 허용한다 (주식 호가는 정수지만 거래소가 판정한다)', () => {
  const r = S.stockOrderPrice('70000.5');
  assert.equal(r.kind, 'OK');
  assert.equal(r.price, 70000.5);
  for (const [raw, want] of [['70000', 70000], [70000, 70000], [' 70000 ', 70000], ['7e4', 70000]]) {
    assert.deepEqual(S.stockOrderPrice(raw), { kind: 'OK', price: want }, `${JSON.stringify(raw)}`);
  }
});

test('0·음수 지정가는 시장가로 대신 내지 않는다', () => {
  for (const raw of ['0', 0, '-1']) {
    const r = S.stockOrderPrice(raw);
    assert.equal(r.kind, 'NOT_POSITIVE', `${JSON.stringify(raw)}`);
    assert.match(S.stockPriceMessage(r), /0보다 커야/);
  }
});

// ── 3. 화면과 서버가 같은 답을 내는가 ──

test('★ 화면이 통과시킨 수량은 서버 정본도 같은 수로 읽는다', () => {
  const ALL = [...RADIX, ...JUNK, ...WHOLE.map(w => w[0]),
    '0', '-5', '1.5', '70000.5', '1e400', '1e-400'];
  for (const raw of ALL) {
    const r = S.stockOrderQty(raw);
    const server = CE.positionAmountOrNull(raw);
    if (r.kind === 'OK') {
      assert.equal(server, r.shares,
        `${JSON.stringify(raw)}: 화면 ${r.shares} vs 서버 ${server} — 두 관문이 갈렸다`);
    } else if (r.kind === 'UNREADABLE') {
      assert.equal(server, null,
        `${JSON.stringify(raw)}: 화면은 못 읽었다는데 서버는 ${server} 로 읽는다`);
    }
  }
});

test('★ 거래소로 나가는 본문에 진법 글자가 만든 수량이 없다', () => {
  for (const raw of RADIX) {
    const r = S.stockOrderQty(raw);
    assert.equal(r.kind, 'UNREADABLE', `${JSON.stringify(raw)}`);
    // 화면이 막았으므로 본문이 만들어지지 않는다. 혹시 통과했다면
    // buildOrderBody 가 무엇을 보냈을지도 함께 적어 둔다.
    const p = K.buildOrderBody({ cano: '12345678', acntPrdtCd: '01', symbol: '005930',
      side: 'BUY', orderType: 'MARKET', quantity: raw });
    assert.ok(p.ok, '대조: buildOrderBody 자체는 라우트 관문에 의존한다');
  }
  const ok = S.stockOrderQty('10');
  const p = K.buildOrderBody({ cano: '12345678', acntPrdtCd: '01', symbol: '005930',
    side: 'BUY', orderType: 'MARKET', quantity: ok.shares });
  assert.equal(p.body.ORD_QTY, '10', '정상 수량이 막혔다');
});

// ── 4. 사본으로 되돌아가지 않았는지 (주석 줄을 버리고 본다) ──

test('★ 화면이 수 읽기 정본을 쓴다', () => {
  const c = code(PANEL);
  assert.match(c, /import \{[^}]*stockOrderQty[^}]*\} from '@\/lib\/markets\/stockOrderInput'/s,
    `${PANEL}: 정본 import 가 없다`);
  assert.match(c, /stockOrderQty\(qty\)/, '수량을 정본으로 읽지 않는다');
  assert.match(c, /stockOrderPrice\(price\)/, '지정가를 정본으로 읽지 않는다');
});

test('★ 화면에 Number( 로 읽는 사본이 없다', () => {
  const c = code(PANEL);
  assert.ok(!/const q = Number\(qty\)/.test(c), '수량 사본이 돌아왔다');
  assert.ok(!/Number\(price\)/.test(c), '지정가 사본이 돌아왔다');
  assert.ok(!/Number\.isFinite\(q\)/.test(c), '지역 유한성 검사가 돌아왔다');
});

test('정본이 상대 경로로 읽는다 — worker tsconfig 는 @/ 별칭을 모른다', () => {
  const c = code(CANON);
  assert.match(c, /from '\.\.\/engine\/closeEvidence'/, '정본 import 가 상대 경로가 아니다');
  assert.ok(!/from '@\/lib\/engine\/closeEvidence'/.test(c),
    '@/ 별칭이면 npm run worker:build 가 TS2307 로 멈춘다');
});

test('정본은 읽는 규칙을 다시 쓰지 않는다 (복제가 아니다)', () => {
  const c = code(CANON);
  assert.ok(!/Number\.isFinite/.test(c), '유한성 판정을 복제했다');
  assert.ok(!/\bNumber\s*\(/.test(c), 'Number() 로 직접 읽는다');
  assert.match(c, /positionAmountOrNull\(raw\)/, '정본을 부르지 않는다');
});
