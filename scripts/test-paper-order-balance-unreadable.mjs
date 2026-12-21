// 모의 주문(`/api/paper/order`)이 기본 계좌 잔고를 `Number(acct.balance) || 0`
// 으로 읽던 자리.
//
// 같은 라우트 안에서 경로가 둘이었다:
//   챌린지 계좌 → "못 읽은 것을 0으로 적지 않는다" — 모름으로 두고 막는다
//   기본 계좌   → `Number(acct.balance) || 0` — 못 읽은 잔고가 0이 된다
//
// 0이 되면 `buildPaperPlan`은 "잔고를 확인하지 못했습니다"가 아니라
//   "가상 잔고가 부족합니다 — 필요 120.00 / 보유 0.00 USDT.
//    120.00 USDT를 충전하거나 수량을 줄이세요."
// 를 낸다. 사용자는 **없는 부족분을 채우려고 충전한다.** 진입이 막히는
// 결과는 같지만 이유가 거짓이다.
//
// 읽기 라우트(`/api/paper/account` · `/api/paper/positions`)는 이미
// `paperAvailable`로 잔고를 읽는다(`' \t'` · `[]` · `'0x2710'`도 모름).
// 주문 라우트도 같은 판정을 써야 화면과 주문의 답이 갈리지 않는다.
//
// **왜 핸들러를 직접 부르지 않는가** — `paperWiring.test.ts` ⑥ 참조:
// 공용 모듈을 `require.cache`로 갈아끼우면 동시에 도는 다른 시험이 가짜를
// 물어 간다. 판정은 `test-paper-available-coercion.mjs`가 덮고, 여기서는
// 라우트가 그 판정을 쓰는지와, 옛 식이 실제로 무엇을 내는지를 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

function load(rel) {
  const file = resolve(root, rel);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(require, module, module.exports);
  return module.exports;
}

const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');

const ROUTE = 'src/app/api/paper/order/route.ts';
const code = stripComments(readFileSync(resolve(root, ROUTE), 'utf8'));

const { availableBalance } = load('src/lib/engine/paperAvailable.ts');

/** 장부에서 잔고 칸이 이렇게 올 수 있다 — 전부 "모름"이어야 한다 */
const UNREADABLE = [null, undefined, '', ' \t', 'abc', [], NaN];

test('전제: 옛 식은 못 읽은 잔고를 0으로 만들고, 공용 판정은 모름(null)으로 둔다', () => {
  for (const bad of UNREADABLE) {
    assert.equal(Number(bad) || 0, 0, `옛 식 balance=${JSON.stringify(bad)}`);
    assert.equal(availableBalance(bad, { used: 0, unreadable: 0 }), null,
      `balance=${JSON.stringify(bad)} 를 읽었다고 했다`);
  }
});

test('주문 라우트가 잔고를 `Number(x.balance) || 0`으로 읽지 않는다', () => {
  assert.ok(!/Number\(\s*\w+\??\.balance\s*\)\s*\|\|\s*0/.test(code),
    '못 읽은 잔고를 0으로 만드는 `Number(...balance) || 0`이 남아 있다 — '
    + '사용자가 "잔고 부족 · 충전하세요"를 보게 된다');
});

test('주문 라우트의 가용 잔고는 paperAvailable.availableBalance 한 곳에서 낸다', () => {
  assert.ok(/availableBalance\s*\(/.test(code), 'availableBalance를 부르지 않는다');
  assert.ok(/\{[^}]*\bavailableBalance\b[^}]*\}\s*=\s*await\s+import\(\s*['"]@\/lib\/engine\/paperAvailable['"]\s*\)/.test(code),
    'availableBalance를 paperAvailable에서 불러오지 않는다');
  assert.ok(!/available\s*=\s*balance\s*-\s*used\.used/.test(code),
    '가용 잔고를 라우트 안에서 따로 빼고 있다 — 읽기 라우트와 답이 갈린다');
});

test('챌린지 경로의 fail-closed 관문은 그대로 남는다', () => {
  assert.ok(code.includes("throw new Error('챌린지 계좌 잔고를 읽지 못했습니다')"),
    '챌린지 잔고를 못 읽었을 때 막는 관문이 사라졌다');
  assert.ok(/available\s*=\s*null/.test(code), '모르면 null로 두는 catch가 사라졌다');
});
