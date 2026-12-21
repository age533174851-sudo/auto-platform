// 초기 자본을 양수로 읽지 못하면 포트폴리오 합산 수치를 적지 않는다.
//
// 합산 곡선은 `초기자본 × 배수`다. 자본이 0이면 곡선이 통째로 0이 되어
// 총수익률이 `(0 - 0) / 0 = NaN`이 되고, 화면의 `safePercent`가 그 NaN을
// **0으로 접어** "+0.00%"를 적었다 — 못 구한 것이 본전으로 보였다.
// 자본이 음수면 "자본 -5,000원에 +14.60%"가 나왔다.
//
// 화면은 `safeNumber(initialCash, 1_000_000)`을 넘긴다. 칸을 **비우면**
// `Number('')`가 0이라 0이 그대로 들어온다 — 글자였을 때만 기본값으로
// 떨어진다. 그래서 "자본 칸을 지웠다"가 가장 닿기 쉬운 경로다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const ROOT = process.cwd();
const LIB = path.join(ROOT, 'src/lib/backtest/portfolio.ts');
const VIEW = path.join(ROOT, 'src/components/PortfolioBacktestView.tsx');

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

const { runPortfolioBacktest } = require(LIB);
const { safeNumber, safePercent } = require(path.join(ROOT, 'src/lib/format.ts'));

const LEGS = [
  { id: 'a', name: '전략 A', weightPct: 60, equityCurve: [{ t: 1, equity: 100 }, { t: 2, equity: 110 }, { t: 3, equity: 121 }] },
  { id: 'b', name: '전략 B', weightPct: 40, equityCurve: [{ t: 1, equity: 100 }, { t: 2, equity: 95 }, { t: 3, equity: 105 }] },
];

const nulls = (r) => {
  assert.equal(r.capitalOk, false, 'capitalOk 가 false 여야 한다');
  assert.equal(r.totalReturnPct, null, '총수익률을 0 으로 적지 않는다');
  assert.equal(r.maxDrawdownPct, null, 'MDD 를 0 으로 적지 않는다');
  assert.equal(r.sharpe, null, '샤프를 0 으로 적지 않는다');
  assert.equal(r.diversificationBenefit, null, '분산효과를 수로 적지 않는다');
  assert.deepEqual(r.combined, [], '합산 곡선을 그리지 않는다');
};

test('자본 칸을 비우면(=0) 합산 수치를 적지 않는다 — 화면이 넘기는 경로 그대로', () => {
  nulls(runPortfolioBacktest(LEGS, safeNumber('', 1_000_000)));
});

const scaledLegs = (ws, curves = LEGS.map(l => l.equityCurve)) =>
  LEGS.map((l, i) => ({ ...l, weightPct: ws[i], equityCurve: curves[i] }));
const samePerformance = (actual, expected) => {
  assert.equal(actual.capitalOk, true);
  for (const key of ['totalReturnPct', 'maxDrawdownPct', 'sharpe', 'weightedAvgMdd', 'diversificationBenefit']) {
    assert.ok(Number.isFinite(actual[key]), key + ' must remain finite');
    assert.ok(Math.abs(actual[key] - expected[key]) < 1e-9, key + ' is invariant under weight scaling');
  }
  assert.equal(actual.combined.length, expected.combined.length);
  actual.combined.forEach((p, i) => {
    assert.equal(p.t, expected.combined[i].t);
    assert.ok(Math.abs(p.equity - expected.combined[i].equity) <= Math.max(1, Math.abs(expected.combined[i].equity)) * 1e-12);
  });
  actual.legStats.forEach((s, i) => assert.ok(Math.abs(s.weightPct - expected.legStats[i].weightPct) < 1e-10));
  assert.deepEqual(actual.correlationMatrix, expected.correlationMatrix);
};

test('유한한 큰 가중치 두 개의 합산 넘침이 거짓 전액 손실을 만들지 않는다', () => {
  samePerformance(runPortfolioBacktest(scaledLegs([1e308, 1e308]), 1e6),
    runPortfolioBacktest(scaledLegs([50, 50]), 1e6));
});
test('서로 다른 큰 가중치도 같은 배분 비율의 성과를 보존한다', () => {
  samePerformance(runPortfolioBacktest(scaledLegs([1e308, 8e307]), 1e6),
    runPortfolioBacktest(scaledLegs([100, 80]), 1e6));
});
test('가중치 합산 넘침 대조는 자본 크기에 의존하지 않는다', () => {
  samePerformance(runPortfolioBacktest(scaledLegs([1e308, 1e308]), 37),
    runPortfolioBacktest(scaledLegs([1, 1]), 37));
});
test('큰 가중치와 일정한 자산곡선은 확인된 수익률 0을 유지한다', () => {
  const curves = LEGS.map(() => [{t:1,equity:100},{t:2,equity:100},{t:3,equity:100}]);
  const r=runPortfolioBacktest(scaledLegs([1e308, 1e308],curves),1000);
  samePerformance(r,runPortfolioBacktest(scaledLegs([1,1],curves),1000));
  assert.equal(r.totalReturnPct,0); assert.equal(r.maxDrawdownPct,0);
});
test('세 전략의 큰 가중치 합산에도 같은 배분을 보존한다', () => {
  const legs=[...LEGS,{...LEGS[0],id:'c',name:'전략 C'}];
  samePerformance(runPortfolioBacktest(legs.map(l=>({...l,weightPct:1e308})),1e6),
    runPortfolioBacktest(legs.map(l=>({...l,weightPct:1})),1e6));
});
test('가중치 0인 전략은 큰 가중치 정규화에서도 자금을 받지 않는다', () => {
  const legs=[...LEGS,{...LEGS[0],id:'c',name:'전략 C'}];
  samePerformance(runPortfolioBacktest(legs.map((l,i)=>({...l,weightPct:i===2?0:1e308})),1e6),
    runPortfolioBacktest(legs.map((l,i)=>({...l,weightPct:i===2?0:1})),1e6));
});


test('자본 0 · 0.0 둘 다 막는다', () => {
  nulls(runPortfolioBacktest(LEGS, 0));
  nulls(runPortfolioBacktest(LEGS, safeNumber('0.0', 1_000_000)));
});

test('음수 자본에 수익률을 적지 않는다', () => {
  // 수정 전에는 cap=-5000 에서 "+14.60% · 샤프 36.38" 이 나왔다
  nulls(runPortfolioBacktest(LEGS, -5000));
});

test('NaN · Infinity 자본도 막는다', () => {
  nulls(runPortfolioBacktest(LEGS, NaN));
  nulls(runPortfolioBacktest(LEGS, Infinity));
  nulls(runPortfolioBacktest(LEGS, -Infinity));
});

test('수가 아닌 자본(문자열·boolean)도 막는다', () => {
  nulls(runPortfolioBacktest(LEGS, '1000000'));
  nulls(runPortfolioBacktest(LEGS, true));
  nulls(runPortfolioBacktest(LEGS, null));
});

test('정상 자본은 전과 같이 수를 돌려준다', () => {
  const r = runPortfolioBacktest(LEGS, 1_000_000);
  assert.equal(r.capitalOk, true);
  assert.ok(Number.isFinite(r.totalReturnPct), '총수익률이 수여야 한다');
  assert.ok(Number.isFinite(r.maxDrawdownPct));
  assert.ok(Number.isFinite(r.sharpe));
  assert.equal(r.combined.length, 3);
  assert.equal(r.legStats.length, 2);
  assert.equal(r.totalReturnPct.toFixed(2), '14.60', '기존 계산 결과가 바뀌지 않는다');
});

test('전략이 없는 경우는 전과 같다 (자본은 정상)', () => {
  const r = runPortfolioBacktest([], 1_000_000);
  assert.equal(r.capitalOk, true, '자본은 읽었다 — 전략이 없을 뿐이다');
  assert.deepEqual(r.combined, []);
  assert.deepEqual(r.legStats, []);
});

test('자본 관문이 전략 관문보다 먼저다', () => {
  const r = runPortfolioBacktest([], 0);
  assert.equal(r.capitalOk, false, '자본을 못 읽은 것이 먼저 적힌다');
});

test('화면이 null 을 0 으로 접는다 — 그래서 관문이 위에 있어야 한다', () => {
  // `safePercent` 는 `safeNumber(value, 0)` 을 쓴다. 이 시험은 그 동작을
  // 바꾸라는 것이 아니라, **화면을 믿고 null 을 내려보내면 안 된다**는
  // 이유를 고정한다.
  assert.equal(safePercent(null), '+0.00%');
  assert.equal(safePercent(NaN), '+0.00%');
});

test('소스 앵커 — 화면이 capitalOk 를 읽고 이유를 적는다', () => {
  const txt = fs.readFileSync(VIEW, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.match(txt, /!result\.capitalOk/, 'capitalOk 를 분기에 쓴다');
  assert.match(txt, /초기 자본을 양수로 읽지 못해/, '이유를 화면에 적는다');
  const i = txt.indexOf('!result.capitalOk');
  const j = txt.indexOf('!result.combined.length');
  assert.ok(i >= 0 && j > i, '자본 분기가 빈 곡선 분기보다 먼저여야 조용히 사라지지 않는다');
});

test('소스 앵커 — 화면이 result 의 null 가능 칸을 직접 toFixed 하지 않는다', () => {
  const txt = fs.readFileSync(VIEW, 'utf8');
  for (const bad of [
    'result.maxDrawdownPct.toFixed', 'result.sharpe.toFixed',
    'result.diversificationBenefit.toFixed', 'safePercent(result.totalReturnPct)',
  ]) {
    assert.ok(!txt.includes(bad), `${bad} 가 남아 있으면 null 이 화면으로 샌다`);
  }
});

test('소스 앵커 — 라이브러리 관문이 살아 있다', () => {
  const txt = fs.readFileSync(LIB, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.match(txt, /Number\.isFinite\(initialCapital\)/, '유한 검사가 있어야 한다');
  assert.match(txt, /initialCapital > 0/, '양수 검사가 있어야 한다');
  assert.match(txt, /capitalOk: false/, '거절 가지가 있어야 한다');
});
