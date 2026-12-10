// 손익 계산기의 "현재가 자동 입력"이 원화 가격을 달러 칸에 넣던 자리
// (src/lib/pnl/calcCurrency.ts · src/components/PnLCalculator.tsx)
//
// 왜 `scripts/`에 있는가 — `scripts/run-tests.mjs`의 등록표와
// `src/lib/pnl/pnl.test.ts`는 열린 PR이 잡고 있다. `ci.yml`이
// `node --test scripts/test-*.mjs` 글롭으로 이 파일을 찾는다.
//
// 고장 (main b1032e91):
//   시장 화면에서 NVDA의 "손익 계산" → 화면 현재가는 원화(`Asset.p`,
//   assetTypes.ts: "Current price in KRW") 201,000.
//   계산기는 us_stock을 **달러로 적는다고** 본다(quoteCurrencyOf).
//   가격 칸에 "201000"이 그대로 들어가 $201,000짜리 주식으로 계산했다 —
//   매수금액·수수료·양도세(250만 원 공제를 환율로 바꿔 뺀 뒤)가 전부
//   약 1,375배로 부풀었다. 배너는 "현재가 ₩201,000 · 자동 입력됨"이라
//   적어 사용자는 맞게 들어간 줄 안다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

/** calcCurrency.ts 는 import 가 없는 leaf 다 */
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

const { prefillBuyPrice, quoteCurrencyOf } = load('src/lib/pnl/calcCurrency.ts');

test('달러로 적는 자산에는 원화 현재가를 넣지 않는다', () => {
  assert.equal(typeof prefillBuyPrice, 'function');
  for (const t of ['us_stock', 'etf']) {
    assert.equal(quoteCurrencyOf(t), 'USD');
    assert.equal(prefillBuyPrice(t, 201_000), null, t);
  }
});

test('원화로 적는 자산에는 원화 현재가를 그대로 넣는다', () => {
  assert.equal(prefillBuyPrice('crypto', 97_200_000), 97_200_000);
  assert.equal(prefillBuyPrice('kr_stock', 78_500), 78_500);
  assert.equal(prefillBuyPrice('futures', 350.5), 350.5);
});

test('모르는 현재가(0·음수·NaN·없음)는 넣지 않는다 — 0은 가격이 아니다', () => {
  for (const v of [0, -1, NaN, Infinity, undefined, null, '97200000']) {
    assert.equal(prefillBuyPrice('crypto', v), null, String(v));
  }
});

test('계산기 화면이 같은 판정을 쓴다 — 가격 칸 초기값과 배너 둘 다', () => {
  const src = readFileSync(resolve(root, 'src/components/PnLCalculator.tsx'), 'utf8');
  assert.match(src, /import \{[^}]*prefillBuyPrice[^}]*\} from '@\/lib\/pnl\/calcCurrency'/);
  // 예전 줄: prefill.currentPrice 를 그대로 가격 칸에 넣었다
  assert.doesNotMatch(src, /useState\(prefill\?\.currentPrice \? String\(prefill\.currentPrice\)/);
  // 배너가 "자동 입력됨"을 적는 것은 실제로 넣었을 때뿐이다
  const banner = src.slice(src.indexOf('Prefill banner'));
  assert.ok(banner.includes('prefilledPrice'), '배너가 넣은 값(prefilledPrice)을 보고 적어야 한다');
});
