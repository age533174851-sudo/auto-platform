// scripts/test-ui-num-canon.mjs
//
// **화면이 숫자를 읽는 규칙이 하나인가.**
//
// `numOrNull` 이라는 같은 이름의 함수가 세 곳에 따로 있었다:
// `lib/ui/display.ts`(정본) · `components/terminal/SymbolSearch.tsx` ·
// `components/pages/WalletPage.tsx`. 그리고 셋이 다른 답을 냈다 —
// main 9568d19a 에서 나란히 돌려 잰 값:
//
//   `' '`(공백만) → display **0**   · SymbolSearch null · WalletPage **0**
//   `'0x32'`      → display **50**  · SymbolSearch **0** · WalletPage **50**
//   `'99abc'`     → display null    · SymbolSearch **99** · WalletPage null
//   `[]`          → display **0**   · SymbolSearch null · WalletPage **0**
//   `[99]`        → display **99**  · SymbolSearch **99** · WalletPage **99**
//
// 못 읽은 것이 화면에 **0** 으로 적혔고(지갑의 "사용 가능 0 · OK"),
// 같은 값을 화면 두 곳이 0 과 50 으로 달리 적었다. `/api/strategies/spot`
// 의 주석이 이 느슨함을 이미 적어 두고 정본을 따로 부르고 있었다.
//
// 이 시험은 **정본이 10진 정본과 같은 답을 내는지** 28개 입력으로 확인하고,
// 화면 두 곳에 로컬 사본이 다시 생기면 빨강이 된다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import Module from 'node:module';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const cache = new Map();
const pick = (b) => (existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts');
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  cache.set(file, exports);
  const req = (n) =>
    n.startsWith('@/') ? load(pick(resolve(ROOT, 'src', n.slice(2))))
    : n.startsWith('.') ? load(pick(resolve(dirname(file), n)))
    : Module.createRequire(file)(n);
  new Function('require', 'module', 'exports', '__dirname', js)(req, { exports }, exports, dirname(file));
  return exports;
}
const { numOrNull } = load(resolve(ROOT, 'src/lib/ui/display.ts'));
const { positionAmountOrNull } = load(resolve(ROOT, 'src/lib/engine/closeEvidence.ts'));

// ── 1. 못 읽은 것을 0 으로 적지 않는다 ──
for (const [label, raw] of [
  ['공백만 " "', ' '], ['탭', '\t'], ['줄바꿈', '\n'], ['빈 배열 []', []],
]) {
  test(`${label} 은 0 이 아니라 null 이다`, () => {
    assert.equal(numOrNull(raw), null);
  });
}

// ── 2. 진법 표기는 수가 아니다 ──
for (const [label, raw] of [
  ['16진 0x32', '0x32'], ['16진 대문자 0X32', '0X32'],
  ['2진 0b101', '0b101'], ['8진 0o17', '0o17'],
]) {
  test(`${label} 은 수로 읽지 않는다`, () => {
    assert.equal(numOrNull(raw), null);
  });
}

// ── 3. 배열은 수가 아니다 ──
for (const [label, raw] of [['[99]', [99]], ['[[99]]', [[99]]], ['["99"]', ['99']]]) {
  test(`배열 ${label} 은 수로 읽지 않는다`, () => {
    assert.equal(numOrNull(raw), null);
  });
}

// ── 4. 정상 입력은 그대로 통과한다 (거짓 차단을 만들지 않는다) ──
for (const [raw, want] of [
  [118400, 118400], ['118400', 118400], ['0.5', 0.5], ['.5', 0.5],
  ['-5', -5], [-5, -5], [0, 0], ['0', 0], ['1e3', 1000], ['1E5', 100000],
  [' 99', 99], ['99 ', 99], ['99.', 99], ['+99', 99], [0.00000001, 0.00000001],
]) {
  test(`${JSON.stringify(raw)} 는 ${want} 로 읽는다`, () => {
    assert.equal(numOrNull(raw), want);
  });
}

// ── 5. 전과 같이 거절하는 것 (계약 보존) ──
for (const [label, raw] of [
  ['빈 문자열', ''], ['null', null], ['undefined', undefined],
  ['NaN', NaN], ['Infinity', Infinity], ['"Infinity"', 'Infinity'],
  ['true', true], ['false', false], ['객체', {}],
  ['꼬리 글자 99abc', '99abc'], ['머리 글자 abc99', 'abc99'],
]) {
  test(`${label} 은 전과 같이 null`, () => {
    assert.equal(numOrNull(raw), null);
  });
}

// ── 6. 정본과 **같은 답**이다 — 규칙이 하나다 ──
const SAME = [
  118400, '118400', '0.5', '.5', '-5', -5, 0, '0', '1e3', '1E5',
  ' 99', '99 ', '99.', '+99', '', ' ', '\t', '[]',
  '0x32', '0b101', '0o17', '99abc', 'abc99', 'Infinity',
  [99], [[99]], {}, true, false, null, undefined, NaN, Infinity, [],
];
for (const raw of SAME) {
  test(`정본과 같은 답: ${JSON.stringify(raw)}`, () => {
    assert.equal(numOrNull(raw), positionAmountOrNull(raw));
  });
}

// ── 7. 소스 앵커 — 사본이 다시 생기면 빨강 ──
test('display.ts 가 정본을 부르고 Number() 를 직접 쓰지 않는다', () => {
  const src = readFileSync(resolve(ROOT, 'src/lib/ui/display.ts'), 'utf8');
  const body = src.slice(src.indexOf('export function numOrNull'));
  const fn = body.slice(0, body.indexOf('\n}') + 2);
  assert.match(fn, /positionAmountOrNull/, '정본을 부르지 않는다');
  assert.doesNotMatch(fn, /Number\(/, 'numOrNull 안에서 수를 직접 읽는다');
});
for (const [label, path] of [
  ['SymbolSearch.tsx', 'src/components/terminal/SymbolSearch.tsx'],
  ['WalletPage.tsx', 'src/components/pages/WalletPage.tsx'],
]) {
  test(`${label} 가 numOrNull 사본을 두지 않고 정본을 import 한다`, () => {
    const src = readFileSync(resolve(ROOT, path), 'utf8');
    const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(code, /(function|const)\s+numOrNull\s*[=(]/, '로컬 사본이 다시 생겼다');
    assert.match(code, /import \{[^}]*numOrNull[^}]*\} from '@\/lib\/ui\/display'/, '정본을 import 하지 않는다');
  });
}
