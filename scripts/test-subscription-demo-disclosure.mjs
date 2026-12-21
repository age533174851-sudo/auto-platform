// 「내 플랜」 화면이 지어낸 구독 상태를 **데모라고 말한다.**
// 그리고 `AnalyticsPage` 에 있던 죽은 사본 3개가 사라졌는지 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = Module.createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');
const PAGE = resolve(root, 'src/components/pages/SubscriptionPage.tsx');
const ANALYTICS = resolve(root, 'src/components/pages/AnalyticsPage.tsx');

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
  return renderToStaticMarkup(React.createElement(require(PAGE).default));
}

test('전제 — 이 화면은 서버를 조회하지 않고 구독 상태를 적는다', () => {
  const html = render();
  assert.match(html, /내 플랜/, '본문이 렌더되지 않았다');
  for (const n of ['2025-12-31', '2025-01-15', '활성']) {
    assert.ok(html.includes(n), `${n} 이 상수에서 나오지 않았다면 이 시험을 고쳐야 한다`);
  }
});

test('★ 탭 머리에 데모 고지가 뜬다', () => {
  const html = render();
  assert.match(html, /코드에 적힌 고정 예시/);
  assert.match(html, /서버에서 조회한 내 구독 상태가 아닙니다/);
});

test('★ 구독 정보 카드가 조회 결과가 아니라고 적는다', () => {
  const html = render();
  assert.match(html, /구독 정보/);
  assert.match(html, /내 구독을 조회한 결과가 아닙니다/);
});

test('★ 기존 「결제 준비 중」 문구는 고지를 대신하지 못한다 — 둘 다 있다', () => {
  const html = render();
  // 결제 문구는 결제에 대한 말이라 플랜이 지어낸 것임을 알리지 못한다.
  assert.match(html, /실제 결제 기능은 준비 중입니다/, '기존 문구를 지우지 않았다');
  assert.match(html, /데모/, '그와 별개로 데모 고지가 있어야 한다');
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
  const m = new Module('demoDisclosureS', null);
  m.filename = resolve(root, 'src/lib/ui/demoDisclosure.test.ts');
  m.paths = Module._nodeModulePaths(resolve(root, 'src/lib/ui'));
  m._compile(ts.transpileModule(srcTxt, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, m.filename);
  const { DEMO_PANELS, judgePanel } = m.exports;
  assert.ok(DEMO_PANELS.includes('src/components/pages/SubscriptionPage.tsx'),
    '정본 목록에 이 화면이 없다 — 규칙이 보지 못한다');
  const v = judgePanel('src/components/pages/SubscriptionPage.tsx', readFileSync(PAGE, 'utf8'));
  assert.equal(v.hasDemoInput, true);
  assert.equal(v.disclosed, true);
});

// ── 죽은 사본 제거 ──
test('★ AnalyticsPage 의 죽은 사본 3개가 사라졌다', () => {
  const src = readFileSync(ANALYTICS, 'utf8');
  for (const c of ['MOCK_CURRENT_USER', 'MOCK_USERS_ADMIN', 'MOCK_INVITE_CODES']) {
    assert.ok(!new RegExp('^const ' + c, 'm').test(src),
      `${c} 가 AnalyticsPage 에 아직 선언돼 있다`);
  }
});

test('★ 살아 있는 쪽(SubscriptionPage)은 그대로 쓰인다', () => {
  const src = readFileSync(PAGE, 'utf8');
  for (const c of ['MOCK_CURRENT_USER', 'MOCK_USERS_ADMIN', 'MOCK_INVITE_CODES']) {
    assert.ok(new RegExp('^const ' + c, 'm').test(src), `${c} 선언이 없다`);
    // 선언 + 최소 1회 사용
    assert.ok(src.split(c).length - 1 >= 2, `${c} 가 쓰이지 않는다 — 여기도 죽었다면 둘 다 지워야 한다`);
  }
  // **이름만 남기고 속을 비우는 것도 잡는다.** 사본을 지우는 수정이 살아 있는
  // 쪽의 데이터까지 비워 버리면 화면은 조용히 「0건」 이 된다 — 이 저장소가
  // 가장 자주 내는 고장이다. 그래서 각 줄의 식별자를 직접 센다.
  for (const id of ["id:'ic1'", "id:'ic2'", "id:'ic3'", "id:'ic4'"]) {
    assert.ok(src.includes(id), `MOCK_INVITE_CODES 에서 ${id} 가 사라졌다 — 빈 목록이 됐다`);
  }
  // 관리자 목록은 `email:` 로 센다 — 다른 상수와 섞이지 않는 표식이다.
  const adminRows = (src.match(/email:'/g) || []).length;
  assert.ok(adminRows >= 1,
    `MOCK_USERS_ADMIN 의 줄이 ${adminRows}개다 — 사본을 지우면서 살아 있는 쪽까지 비웠다`);
});

test('★ 같은 이름 상수가 두 파일에 동시에 있지 않다', () => {
  const a = readFileSync(ANALYTICS, 'utf8');
  const b = readFileSync(PAGE, 'utf8');
  for (const c of ['MOCK_CURRENT_USER', 'MOCK_USERS_ADMIN', 'MOCK_INVITE_CODES']) {
    const inA = new RegExp('^const ' + c, 'm').test(a);
    const inB = new RegExp('^const ' + c, 'm').test(b);
    assert.ok(!(inA && inB), `${c} 가 두 파일에 다시 생겼다 — 언젠가 한쪽만 고쳐진다`);
  }
});

// ── 남아 있는 것을 숨기지 않는다 ──
test('아직 남은 것 — 지어낸 구독 상수는 그대로다 (이번 회차 범위 밖)', () => {
  const src = readFileSync(PAGE, 'utf8');
  assert.match(src, /planType:\s*'pro'/,
    '서버 조회로 바뀌었다면 이 시험의 설명을 함께 고쳐야 한다');
});
