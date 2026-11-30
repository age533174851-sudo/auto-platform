// scripts/test-learning-input.mjs
//
// **지어낸 거래로 Tactical 배분을 바꾸지 않는다.**
//
// `LearningPanel`은 실제 매매가 5건이 안 되면 하드코딩된 데모 거래(36건)를
// 대신 넣었다. 화면에는 "데모"라는 말이 없었고 「학습을 Tactical에 반영」을
// 누르면 그 지어낸 표가 `tg_regime_learning_v1`에 저장되어
// `computeTactical`이 배분 비중에 곱했다 — 매매를 한 번도 안 한 사용자의
// "횡보장 Trend 비중"이 근거 없이 줄었다.
//
// 판정은 `learning.ts`의 `learningInput` 한 곳이고, 화면은 그 답만 쓴다.
// 이 파일은 같은 TS 파일을 컴파일해서 판정을 시험하고(복제하지 않는다),
// 화면이 데모 경로를 되살리지 않았는지도 본다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function compile(relativePath) {
  const path = new URL(`../${relativePath}`, import.meta.url);
  return ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function load(source, modules = {}) {
  const exports = {};
  runInNewContext(source, {
    exports,
    require(id) {
      assert.ok(Object.hasOwn(modules, id), `Unexpected fixture import: ${id}`);
      return modules[id];
    },
  });
  return exports;
}

const retrospect = load(compile('src/lib/autotrade/retrospect.ts'));
const learning = load(compile('src/lib/autotrade/learning.ts'), { './retrospect': retrospect });
const { learningInput, MIN_LEARNING_TRADES } = learning;

const enter = (asset, ts, marketState = '횡보') =>
  ({ marketState, asset, ts, action: 'enter_long', executed: true });
const sell = (symbol, ts, realized) =>
  ({ side: 'sell', symbol, ts, price: 1, qty: 1, realized, realizedPct: 0 });

test('기록이 없으면 학습 거래 0건이고 반영할 수 없다', () => {
  assert.equal(typeof learningInput, 'function', 'learningInput이 learning.ts에 있어야 한다');
  const r = learningInput(null, []);
  assert.equal(r.source, 'INSUFFICIENT');
  assert.equal(r.trades.length, 0);
  assert.equal(r.canApply, false);
});

test('매매가 최소 건수 미만이면 데모로 채우지 않는다', () => {
  const r = learningInput([sell('BTC', 10, 100), sell('BTC', 20, -50)], [enter('BTC', 1)]);
  assert.equal(r.source, 'INSUFFICIENT');
  assert.equal(r.trades.length, 0);
  assert.equal(r.canApply, false);
});

test('매매는 충분해도 국면을 이을 감사로그가 없으면 반영하지 않는다', () => {
  const orders = Array.from({ length: 6 }, (_, i) => sell('BTC', 10 + i, 100));
  const r = learningInput(orders, []);
  assert.equal(r.source, 'INSUFFICIENT');
  assert.equal(r.trades.length, 0);
  assert.equal(r.canApply, false);
});

test('실제 매매가 충분하면 그 매매만 학습한다', () => {
  assert.equal(MIN_LEARNING_TRADES, 5);
  const orders = Array.from({ length: MIN_LEARNING_TRADES },
    (_, i) => sell('BTC', 10 + i, i % 2 ? 100 : -40));
  const r = learningInput(orders, [enter('BTC', 1)]);
  assert.equal(r.source, 'LEDGER');
  assert.equal(r.canApply, true);
  assert.equal(r.trades.length, MIN_LEARNING_TRADES);
  assert.ok(r.trades.every(t => t.regime === 'RANGE'), '감사로그의 국면을 쓴다');
  assert.equal(r.trades.reduce((s, t) => s + t.pnl, 0), 100 * 2 - 40 * 3);
});

test('주문 목록이 배열이 아니면 거래로 읽지 않는다', () => {
  const r = learningInput('x', [enter('BTC', 1)]);
  assert.equal(r.source, 'INSUFFICIENT');
  assert.equal(r.canApply, false);
});

// ── 배선: 화면이 판정을 쓰고, 지어낸 거래를 다시 넣지 않는다 ──
const panel = readFileSync(new URL('../src/components/LearningPanel.tsx', import.meta.url), 'utf8');
const code = panel.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('화면에 하드코딩된 데모 거래가 없다', () => {
  assert.doesNotMatch(code, /demoTrades/);
  assert.doesNotMatch(code, /\badd\(\s*'(RANGE|TREND_UP|TREND_DOWN|VOLATILE)'/);
});

test('화면은 learningInput의 답으로 반영을 막는다', () => {
  assert.match(code, /learningInput\(/);
  assert.match(code, /canApply/);
  assert.match(code, /disabled=\{[^}]*canApply/);
  // apply 안에서도 막는다 — 버튼 속성만 믿지 않는다
  assert.match(code, /const apply\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(\s*!\s*input\.canApply\s*\)\s*return/);
});
