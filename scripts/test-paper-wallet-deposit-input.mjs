// scripts/test-paper-wallet-deposit-input.mjs
//
// **모의 지갑의 「넣기」가 POST 전에 적은 글자를 수로 바꿔 서버 관문을
// 무력화하던 것.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `/api/paper/account` 의 deposit 은 #1036 부터 금액을 정본
// `positionAmountOrNull` 로 읽는다 — `'0x10'` 은 `null` 이 되어
// `invalid_amount` 로 막힌다. 그런데 그 요청을 보내는 단 하나의 화면
// `PaperWallet.tsx` 는 본문을 `{ amount: Number(amount) }` 로 만들었다:
//
//   입력 '0x10'   → 버튼 활성 → 본문 {"amount":16}  → 16 USDT 충전
//   입력 '0b1010' → 버튼 활성 → 본문 {"amount":10}  → 10 USDT 충전
//   입력 '0o12'   → 버튼 활성 → 본문 {"amount":10}
//
// 충전은 **초기자본도 같이 올린다** — 수익률의 분모가 사용자가 적었다고
// 생각한 것과 다른 값으로 바뀐다. 서버 관문은 본문에 이미 평범한 숫자가
// 있었기 때문에 막지 못했다. #1042(주식)·#1044(COIN-M)와 같은 고장이다.
//
// 이 시험은 ①진법 글자가 막히는지 ②십진 입력이 막히지 않는지(거짓 차단)
// ③화면과 서버가 같은 답을 내는지 ④화면이 `Number(amount)` 로 되돌아가지
// 않았는지를 본다.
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

const PANEL = 'src/components/terminal/PaperWallet.tsx';
const CANON = 'src/lib/trading/paperDepositInput.ts';
const CE = load(resolve(ROOT, 'src/lib/engine/closeEvidence.ts'));
/** 설명 주석이 앵커를 대신하면 안 된다 — 주석 줄을 먼저 버린다 */
const code = (rel) => readFileSync(resolve(ROOT, rel), 'utf8').split('\n')
  .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const canon = () => {
  assert.ok(existsSync(resolve(ROOT, CANON)), `${CANON} 가 없다`);
  return load(resolve(ROOT, CANON));
};

test('진법 글자는 충전 금액이 되지 않는다', () => {
  const { paperDepositAmountOrNull } = canon();
  for (const raw of ['0x10', '0X10', '0b1010', '0o12', ' 0x10 ', 'Infinity', '1,000', '10 USDT', 'abc', '', '   ']) {
    assert.equal(paperDepositAmountOrNull(raw), null, `${JSON.stringify(raw)} 는 금액이 아니다`);
  }
});

test('0 이하는 충전 금액이 아니다', () => {
  const { paperDepositAmountOrNull } = canon();
  for (const raw of ['0', '-5', '0.0', '-0']) {
    assert.equal(paperDepositAmountOrNull(raw), null, `${raw}`);
  }
});

test('십진 입력은 막지 않는다 (거짓 차단 없음)', () => {
  const { paperDepositAmountOrNull } = canon();
  const cases = [['500', 500], ['1000', 1000], ['0.5', 0.5], ['.5', 0.5], [' 500 ', 500], ['5e2', 500], ['50000', 50000]];
  for (const [raw, want] of cases) assert.equal(paperDepositAmountOrNull(raw), want, raw);
});

test('화면이 통과시킨 값은 서버 정본도 같은 수로 읽는다', () => {
  const { paperDepositAmountOrNull } = canon();
  for (const raw of ['0x10', '0b1010', '500', '0.5', '5e2', 'abc', '-5', '0']) {
    const ui = paperDepositAmountOrNull(raw);
    const server = CE.positionAmountOrNull(raw);
    const serverAccepts = server != null && server > 0;
    assert.equal(ui != null, serverAccepts, `${raw}: 화면과 서버의 통과 판정이 갈린다`);
    if (ui != null) assert.equal(ui, server, raw);
  }
});

test('화면은 본문을 Number(amount) 로 만들지 않고 정본을 부른다', () => {
  const src = code(PANEL);
  assert.ok(!/Number\(\s*amount\s*\)/.test(src), 'PaperWallet 이 아직 Number(amount) 를 쓴다');
  assert.match(src, /paperDepositAmountOrNull\(\s*amount\s*\)/, 'PaperWallet 이 정본을 부르지 않는다');
  // 정본이 사본이 아니라 서버와 같은 함수를 부르는지
  assert.match(code(CANON), /positionAmountOrNull\(/, '정본이 서버와 같은 읽기 함수를 쓰지 않는다');
});
