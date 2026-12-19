// 「고급 분석」 화면이 지어낸 리스크 점수·성과 지표를 **데모라고 말한다.**
//
// 기존 규칙(`src/lib/ui/demoDisclosure.test.ts`)은 소스만 읽는다. 이 시험은
// **실제로 렌더해서** 문구가 화면에 뜨는지 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = Module.createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');
const PAGE = resolve(root, 'src/components/pages/AnalyticsPage.tsx');

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req.startsWith('@/')) {
    const base = resolve(root, 'src', req.slice(2));
    for (const ext of ['.ts', '.tsx', '/index.ts', '']) {
      try { return origResolve.call(this, base + ext, ...rest); } catch {}
    }
  }
  return origResolve.call(this, req, ...rest);
};
const compile = (text, filename) => ts.transpileModule(text, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.React, esModuleInterop: true,
  }, fileName: filename,
}).outputText;
for (const ext of ['.ts', '.tsx']) {
  Module._extensions[ext] = function (m, filename) {
    m._compile(compile(readFileSync(filename, 'utf8'), filename), filename);
  };
}
function render() {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  return renderToStaticMarkup(React.createElement(
    require(PAGE).default, { prices: [], currency: 'KRW' }));
}

test('전제 — 이 화면은 체결 이력을 계산하지 않고 성과를 적는다', () => {
  const html = render();
  assert.match(html, /고급 분석/, '본문이 렌더되지 않았다');
  for (const n of ['1.82', '-12.4%', '18.2%', '67%', '2.1', '3.2일']) {
    assert.ok(html.includes(n), `${n} 이 상수에서 나오지 않았다면 이 시험을 고쳐야 한다`);
  }
  assert.ok(html.includes('>72<'), '리스크 점수 72 가 상수에서 나온다');
});

test('★ 탭 머리에 데모 고지가 뜬다', () => {
  const html = render();
  assert.match(html, /코드에 적힌 고정 예시/);
  assert.match(html, /내 거래 이력에서 계산한 값이 아닙니다/);
});

test('★ 리스크 점수가 내 계좌를 채점한 값이 아니라고 적는다', () => {
  const html = render();
  assert.match(html, /종합 리스크 점수/);
  assert.match(html, /내 계좌를 채점한 값이 아닙니다/);
});

test('★ 성과 지표가 체결 이력에서 계산하지 않았다고 적는다', () => {
  const html = render();
  assert.match(html, /성과 지표/);
  assert.match(html, /체결 이력에서 계산하지 않았습니다/);
  assert.match(html, /내 승률이 아닙니다/);
});

test('★ 섹터 배분이 보유 자산 집계가 아니라고 적는다', () => {
  const html = render();
  assert.match(html, /섹터 배분/);
  assert.match(html, /보유 자산을 집계한 값이 아닙니다/);
});

test('★ 고지가 주석에만 있는 것이 아니다', () => {
  const src = readFileSync(PAGE, 'utf8');
  const visible = src.split('\n').map(l => {
    const i = l.indexOf('//');
    if (i < 0) return l;
    const before = l.slice(0, i);
    const odd = (q) => (before.split(q).length - 1) % 2 === 1;
    return (odd("'") || odd('"') || odd('`')) ? l : before;
  }).join('\n');
  assert.ok(visible.includes('데모'), '「데모」 가 주석 안에만 있다 — 사용자는 못 본다');
});

test('★ demoDisclosure 정본 목록에 이 화면이 있다', () => {
  const srcTxt = readFileSync(resolve(root, 'src/lib/ui/demoDisclosure.test.ts'), 'utf8')
    .replace(/^import \{ test, eq, assert \}.*$/m, 'const test=()=>{},eq=()=>{},assert=()=>{};');
  const m = new Module('demoDisclosureA', null);
  m.filename = resolve(root, 'src/lib/ui/demoDisclosure.test.ts');
  m.paths = Module._nodeModulePaths(resolve(root, 'src/lib/ui'));
  m._compile(ts.transpileModule(srcTxt, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, m.filename);
  const { DEMO_PANELS, judgePanel } = m.exports;
  assert.ok(DEMO_PANELS.includes('src/components/pages/AnalyticsPage.tsx'),
    '정본 목록에 이 화면이 없다 — 규칙이 보지 못한다');
  const v = judgePanel('src/components/pages/AnalyticsPage.tsx', readFileSync(PAGE, 'utf8'));
  assert.equal(v.hasDemoInput, true);
  assert.equal(v.disclosed, true);
});

// ── 내 r379 측정의 정정을 고정한다 ──
//
// r379 에서 「고지 없이 남은 8화면」 이라고 적었는데, 그 측정은 정본의
// 표식(`데모`·`합성`) 두 개로만 센 것이었다. 실제로는 세 화면이 **다른 말로**
// 이미 고지하고 있었다. 그 사실을 시험으로 적어 둔다 — 다음 회차가 같은
// 오판을 반복하지 않도록.
test('정정 — SocialPage 는 「모의투자 기준」 으로 이미 고지한다', () => {
  const src = readFileSync(resolve(root, 'src/components/pages/SocialPage.tsx'), 'utf8');
  assert.match(src, /모든 성과는 모의투자 기준 · 실제 수익 보장 없음/);
  // 그리고 `MOCK_ACCOUNTS` 는 **렌더되지 않는다** — 정의만 있고 호출부가 없다.
  const uses = src.split('MOCK_ACCOUNTS').length - 1;
  assert.equal(uses, 1, 'MOCK_ACCOUNTS 가 쓰이기 시작했다면 고지 범위를 다시 봐야 한다');
});

test('정정 — AutoBotLabPage 는 「학습/시뮬레이션 용도」 로 이미 고지한다', () => {
  const src = readFileSync(resolve(root, 'src/components/pages/AutoBotLabPage.tsx'), 'utf8');
  assert.match(src, /학습\/시뮬레이션 용도/);
});

test('정정 — GrowthPage 의 MOCK_SIGNALS 는 렌더되지 않는다', () => {
  const src = readFileSync(resolve(root, 'src/components/pages/GrowthPage.tsx'), 'utf8');
  const uses = src.split('MOCK_SIGNALS').length - 1;
  assert.equal(uses, 1, 'MOCK_SIGNALS 가 쓰이기 시작했다면 거기도 고지가 필요하다');
});

// ── 남아 있는 것을 숨기지 않는다 ──
test('아직 남은 것 — 지어낸 상수는 그대로다 (이번 회차 범위 밖)', () => {
  const src = readFileSync(PAGE, 'utf8');
  assert.match(src, /const riskScore=72;/,
    'riskScore 가 계산으로 바뀌었다면 이 시험의 설명을 함께 고쳐야 한다');
});
