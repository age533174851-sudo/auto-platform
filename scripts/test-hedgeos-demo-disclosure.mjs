// 「헤지 OS」 화면이 지어낸 잔고·청산가·API 권한을 **데모라고 말한다.**
//
// 저장소에는 이미 규칙이 있다(`src/lib/ui/demoDisclosure.test.ts`). 그 규칙은
// **소스를 읽는다** — 고지 문구가 소스에 있으면 통과다. 그래서 고지를 영영
// 그려지지 않는 가지에 넣어도 통과한다. 이 시험은 **실제로 렌더해서** 그
// 문구가 화면에 뜨는지 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = Module.createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');
const PAGE = resolve(root, 'src/components/pages/HedgeOSPage.tsx');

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

function renderHedgeOS() {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  return renderToStaticMarkup(React.createElement(require(PAGE).default));
}

// ── 지어낸 수가 실제로 화면에 뜬다 (왜 고지가 필요한지) ──
test('전제 — 이 화면은 거래소를 조회하지 않고 수를 적는다', () => {
  const html = renderHedgeOS();
  assert.match(html, /헤지|Hedge/, '본문이 렌더되지 않았다');
  // 고정 예시에서만 나올 수 있는 값들
  assert.ok(html.includes('93,335,000'), '총자산이 상수에서 나오지 않았다면 이 시험을 고쳐야 한다');
  assert.ok(html.includes('70,400,000'), '청산가가 상수에서 나온다');
  assert.ok(html.includes('88,000,000'), '진입가가 상수에서 나온다');
});

// ── 고지가 화면에 실제로 뜬다 ──
test('★ 화면 맨 위에 데모 고지가 뜬다', () => {
  const html = renderHedgeOS();
  assert.match(html, /데모/, '「데모」 가 화면에 없다');
  assert.match(html, /코드에 적힌 고정 예시/);
  assert.match(html, /거래소를 조회한 값이 아니며/);
});

test('★ 청산 위험 모니터가 보유 포지션이 아니라고 적는다', () => {
  const html = renderHedgeOS();
  assert.match(html, /청산 위험 모니터/);
  assert.match(html, /보유하고 있는 포지션이 아닙니다/);
});

test('★ API 권한 보안 검사가 조회한 적 없다고 적는다', () => {
  const html = renderHedgeOS();
  assert.match(html, /API 권한 보안 검사/);
  assert.match(html, /키 권한을 조회한 적이 없습니다/);
  assert.match(html, /출금 권한 없음」 을 확인했다는 뜻이 아닙니다/);
});

test('★ 드로다운 보호가 실제 손실 집계가 아니라고 적는다', () => {
  const html = renderHedgeOS();
  assert.match(html, /드로다운 보호/);
  assert.match(html, /실제 손실 집계가 아닙니다/);
});

// ── 고지는 주석이 아니라 렌더되는 글자여야 한다 ──
test('★ 고지가 주석에만 있는 것이 아니다 — 주석을 지워도 남는다', () => {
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

// ── 정본 규칙이 이 화면을 본다 ──
test('★ demoDisclosure 정본 목록에 이 화면이 있고 MOCK_ 를 표식으로 센다', () => {
  const srcTxt = readFileSync(resolve(root, 'src/lib/ui/demoDisclosure.test.ts'), 'utf8')
    .replace(/^import \{ test, eq, assert \}.*$/m, 'const test=()=>{},eq=()=>{},assert=()=>{};');
  const m = new Module('demoDisclosure', null);
  m.filename = resolve(root, 'src/lib/ui/demoDisclosure.test.ts');
  m.paths = Module._nodeModulePaths(resolve(root, 'src/lib/ui'));
  m._compile(ts.transpileModule(srcTxt, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, m.filename);
  const { DEMO_PANELS, DEMO_INPUT_MARKERS, judgePanel } = m.exports;

  assert.ok(DEMO_PANELS.includes('src/components/pages/HedgeOSPage.tsx'),
    '정본 목록에 이 화면이 없다 — 규칙이 보지 못한다');
  assert.ok(DEMO_INPUT_MARKERS.includes('MOCK_'),
    'MOCK_ 가 표식에 없으면 이 가족을 「데모 입력 없음」 으로 판정한다');

  const v = judgePanel('src/components/pages/HedgeOSPage.tsx', readFileSync(PAGE, 'utf8'));
  assert.equal(v.hasDemoInput, true);
  assert.equal(v.disclosed, true);
  assert.equal(v.unreadable, false);
});

test('★ 규칙이 MOCK_ 만으로도 데모 입력을 잡는다', () => {
  const srcTxt = readFileSync(resolve(root, 'src/lib/ui/demoDisclosure.test.ts'), 'utf8')
    .replace(/^import \{ test, eq, assert \}.*$/m, 'const test=()=>{},eq=()=>{},assert=()=>{};');
  const m = new Module('demoDisclosure2', null);
  m.filename = resolve(root, 'src/lib/ui/demoDisclosure.test.ts');
  m.paths = Module._nodeModulePaths(resolve(root, 'src/lib/ui'));
  m._compile(ts.transpileModule(srcTxt, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, m.filename);
  const { judgePanel } = m.exports;
  assert.equal(judgePanel('x.tsx', 'const MOCK_WALLET = [];\nreturn <div>총 자산</div>;').hasDemoInput, true);
  assert.equal(judgePanel('x.tsx', 'const MOCK_WALLET = [];\nreturn <div>총 자산</div>;').disclosed, false);
});

// ── 남아 있는 것을 숨기지 않는다 ──
//
// 고지는 **지어낸 수를 지운 것이 아니다.** 잔고·포지션·키 권한을 실제로
// 읽는 경로를 붙이는 것은 기능 결정이라 이번 회차에서 하지 않았다.
// 이 시험이 그 사실을 적어 둔다.
test('아직 남은 것 — 지어낸 상수는 그대로다 (이번 회차 범위 밖)', () => {
  const src = readFileSync(PAGE, 'utf8');
  for (const c of ['MOCK_WALLET', 'MOCK_LIQ_POSITIONS', 'MOCK_API_PERMS']) {
    assert.ok(src.includes(c),
      `${c} 가 사라졌다면 실제 조회로 바뀐 것이다 — 이 시험의 설명을 함께 고쳐야 한다`);
  }
});
