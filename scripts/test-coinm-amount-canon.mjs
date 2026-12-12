// scripts/test-coinm-amount-canon.mjs
//
// **COIN-M 주문 화면이 POST 전에 진법 글자를 수로 바꿔 서버 관문이 볼
// 원문을 지웠다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// main ee08802a 에서 `CoinMOrderPanel.tsx:98~121` + submit 관문을 그대로
// 돌려 확인한 것 (단위 = 계약):
//
//   입력 '0x10'   화면 통과 → 본문 contracts=16   ← 16계약 주문
//   입력 '0b1010' 화면 통과 → 본문 contracts=10
//   입력 '0o12'   화면 통과 → 본문 contracts=10
//   입력 '10계약' · 'abc' · '' · '0' · '-5'  화면이 막음 (대조군)
//
// 서버 쪽은 이미 막는다: `positionAmountOrNull('0x10') === null`
// (#1031 이 `/api/binance/coinm/order` 에 세운 관문). 막지 못한 이유는
// **본문에 이미 평범한 숫자 16 이 들어 있었기** 때문이다 — 관문이 둘인데
// 앞의 것이 뒤의 것이 볼 증거를 지웠다. #1039 의 `tpslEdit.ts` ·
// #1042 의 `StockOrderPanel.tsx` 와 같은 결함군의 COIN-M 쪽이다.
//
// `'1e3'` 은 우회가 아니다 — 양쪽 정본이 모두 1000 으로 읽는다. 우회는
// 진법 접두사(`0x` · `0b` · `0o`)다.
//
// 이 시험은 ①진법 글자가 막히는지 ②**십진 입력이 막히지 않는지**
// (거짓 차단) ③화면과 서버가 같은 답을 내는지 ④안 적은 것과 못 읽은
// 것과 0 을 가르는지 ⑤화면이 사본으로 되돌아가지 않았는지를 본다.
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
const PANEL = 'src/components/terminal/CoinMOrderPanel.tsx';
const CANON = 'src/lib/markets/coinM.ts';
const CM = load(resolve(ROOT, CANON));
const CE = load(resolve(ROOT, 'src/lib/engine/closeEvidence.ts'));
/** 내 설명 주석이 앵커를 대신하면 안 된다 — 주석 줄을 먼저 버린다 */
const code = (rel) => readFileSync(resolve(ROOT, rel), 'utf8').split('\n')
  .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

/** 진법 글자 — `Number()` 는 수로 읽고 정본은 막는다. 이것이 우회였다 */
const RADIX = ['0x10', '0X10', '0b1010', '0B1010', '0o12', '0O12', '0xA', '0b1'];
/** 그 밖에 수가 아닌 것 */
const JUNK = ['10계약', 'abc', 'NaN', '1,0', '1 0', '--1', '1.2.3', 'Infinity',
  '1e', '0x', true, false, [10], [[10]], {}, NaN, Infinity, -Infinity];
/** 읽을 수 있는 양수 — 막히면 거짓 차단이다 */
const GOOD = [['10', 10], [10, 10], ['  10  ', 10], ['+10', 10], ['1e3', 1000],
  ['10.', 10], ['0010', 10], ['0.5', 0.5], ['2500.75', 2500.75], [1, 1]];

// ── 1. 읽기 ──

test('★ 진법으로 적은 금액은 주문이 되지 않는다', () => {
  for (const raw of RADIX) {
    const r = CM.coinMAmountInput(raw);
    assert.equal(r.kind, 'UNREADABLE', `${JSON.stringify(raw)}: kind=${r.kind}`);
    assert.equal(r.value, undefined, `${JSON.stringify(raw)}: 값을 만들었다`);
    assert.match(CM.coinMAmountMessage(r, 'CONTRACTS'), /읽지 못했습니다/);
    assert.match(CM.coinMAmountMessage(r, 'USD'), /읽지 못했습니다/);
  }
});

test('수가 아닌 것은 0계약으로 대신 내지 않는다', () => {
  for (const raw of JUNK) {
    const r = CM.coinMAmountInput(raw);
    assert.equal(r.kind, 'UNREADABLE', `${JSON.stringify(raw)}: kind=${r.kind}`);
  }
});

test('★ 안 적은 것 · 못 읽은 것 · 0 을 가른다', () => {
  for (const raw of ['', '   ', '\t', null, undefined]) {
    assert.deepEqual(CM.coinMAmountInput(raw), { kind: 'BLANK' }, `${JSON.stringify(raw)}`);
    assert.equal(CM.coinMAmountMessage({ kind: 'BLANK' }, 'USD'), '',
      '안 적은 칸에 경고를 띄운다');
  }
  for (const raw of ['0', 0, '-0', '0.0']) {
    const r = CM.coinMAmountInput(raw);
    assert.equal(r.kind, 'NOT_POSITIVE', `${JSON.stringify(raw)}: kind=${r.kind}`);
    assert.match(CM.coinMAmountMessage(r, 'CONTRACTS'), /0보다 커야/);
  }
  for (const raw of ['-5', -5, '-0.5']) {
    assert.equal(CM.coinMAmountInput(raw).kind, 'NOT_POSITIVE', `${JSON.stringify(raw)}`);
  }
  assert.equal(CM.coinMAmountInput('0x10').kind, 'UNREADABLE');
});

test('읽을 수 있는 양수는 막히지 않는다 (거짓 차단 없음)', () => {
  for (const [raw, want] of GOOD) {
    const r = CM.coinMAmountInput(raw);
    assert.equal(r.kind, 'OK', `${JSON.stringify(raw)}: kind=${r.kind}`);
    assert.equal(r.value, want, `${JSON.stringify(raw)}`);
    assert.equal(CM.coinMAmountMessage(r, 'CONTRACTS'), '');
  }
});

test('안내 문구가 단위를 가려 말한다', () => {
  const r = CM.coinMAmountInput('0x10');
  assert.match(CM.coinMAmountMessage(r, 'CONTRACTS'), /계약 수/);
  assert.match(CM.coinMAmountMessage(r, 'USD'), /명목가/);
});

// ── 2. 화면과 서버가 같은 답을 내는가 ──

test('★ 화면이 통과시킨 금액은 서버 정본도 같은 수로 읽는다', () => {
  const ALL = [...RADIX, ...JUNK, ...GOOD.map(g => g[0]),
    '', '0', '-5', '1e400', '1e-400', '0.5'];
  for (const raw of ALL) {
    const r = CM.coinMAmountInput(raw);
    const server = CE.positionAmountOrNull(raw);
    if (r.kind === 'OK') {
      assert.equal(server, r.value,
        `${JSON.stringify(raw)}: 화면 ${r.value} vs 서버 ${server} — 두 관문이 갈렸다`);
    } else if (r.kind === 'UNREADABLE') {
      assert.equal(server, null,
        `${JSON.stringify(raw)}: 화면은 못 읽었다는데 서버는 ${server} 로 읽는다`);
    }
  }
});

test("'1e3' 은 우회가 아니다 — 양쪽이 같이 1000 으로 읽는다", () => {
  assert.deepEqual(CM.coinMAmountInput('1e3'), { kind: 'OK', value: 1000 });
  assert.equal(CE.positionAmountOrNull('1e3'), 1000);
});

// ── 3. 계약 수 계산이 못 읽은 금액으로 돌지 않는가 ──

test('★ 진법 글자로는 계약 수가 만들어지지 않는다', () => {
  const CONTRACT_USD = 100;
  for (const raw of RADIX) {
    const r = CM.coinMAmountInput(raw);
    // 화면은 OK 가 아니면 amt 를 0 으로 둔다 → 계약 0 → 주문 못 보냄
    const amt = r.kind === 'OK' ? r.value : 0;
    assert.equal(amt, 0, `${JSON.stringify(raw)}: amt=${amt}`);
    assert.equal(Math.floor(amt), 0, `${JSON.stringify(raw)}: 계약이 만들어졌다`);
    const conv = CM.notionalToContracts(amt, CONTRACT_USD);
    assert.equal(conv.ok, false, `${JSON.stringify(raw)}: USD 환산이 통과했다`);
    assert.equal(conv.contracts, 0);
  }
  // 정상값은 그대로 계약이 된다 (거짓 차단 없음)
  const ok = CM.coinMAmountInput('1000');
  assert.equal(ok.kind, 'OK');
  const good = CM.notionalToContracts(ok.value, CONTRACT_USD);
  assert.equal(good.ok, true);
  assert.equal(good.contracts, 10);
});

// ── 4. 사본으로 되돌아가지 않았는지 (주석 줄을 버리고 본다) ──

test('★ 화면이 수 읽기 정본을 쓴다', () => {
  const c = code(PANEL);
  assert.match(c, /import \{[^}]*coinMAmountInput[^}]*\} from '@\/lib\/markets\/coinM'/s,
    `${PANEL}: 정본 import 가 없다`);
  assert.match(c, /coinMAmountInput\(amount\)/, '금액을 정본으로 읽지 않는다');
  assert.match(c, /amtRead\.kind === 'OK' \? amtRead\.value : 0/,
    '못 읽은 금액을 0 으로 두는 자리가 없다');
});

test('★ 화면에 Number( 로 읽는 사본이 없다', () => {
  const c = code(PANEL);
  assert.ok(!/Number\(amount\)/.test(c), '금액 사본이 돌아왔다');
  assert.ok(!/const amt = Number\(/.test(c), '지역 변환이 돌아왔다');
});

test('화면이 못 읽은 금액을 사용자에게 적는다 (배선)', () => {
  const c = code(PANEL);
  assert.match(c, /coinMAmountMessage\(amtRead, unit\)/,
    '안내 문구가 화면에 배선되지 않았다');
  // submit 관문과 렌더 둘 다에 있어야 한다 — 버튼이 막히기만 하면
  // 사용자는 왜 막혔는지 모른다
  const hits = (c.match(/coinMAmountMessage\(amtRead, unit\)/g) || []).length;
  assert.ok(hits >= 2, `배선이 ${hits}곳뿐이다 (submit + 렌더 둘 다 필요)`);
});

test('정본이 상대 경로로 읽는다 — worker tsconfig 는 @/ 별칭을 모른다', () => {
  const c = code(CANON);
  assert.match(c, /from '\.\.\/engine\/closeEvidence'/, '정본 import 가 상대 경로가 아니다');
  assert.ok(!/from '@\/lib\/engine\/closeEvidence'/.test(c),
    '@/ 별칭이면 npm run worker:build 가 TS2307 로 멈춘다');
});

test('정본은 읽는 규칙을 다시 쓰지 않는다 (복제가 아니다)', () => {
  const c = code(CANON);
  const fn = c.slice(c.indexOf('export function coinMAmountInput'),
    c.indexOf('export function coinMAmountMessage'));
  assert.ok(!/\bNumber\s*\(/.test(fn), 'coinMAmountInput 이 Number() 로 직접 읽는다');
  assert.match(fn, /positionAmountOrNull\(raw\)/, '정본을 부르지 않는다');
});
