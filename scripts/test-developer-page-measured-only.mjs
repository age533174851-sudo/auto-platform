// /developer 개발자 대시보드가 **측정한 것만** 적는다.
// 재지 않은 응답 시간·가동률·빌드 번호·배포 횟수를 숫자로 띄우지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = Module.createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');
const PAGE = resolve(root, 'src/app/developer/page.tsx');
const SRC = readFileSync(PAGE, 'utf8');
const CODE = SRC.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');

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

// ── 전제: 정본 리더는 실패를 빈 객체로 돌려준다 ──
//
// 이 시험이 있어야 "status 로 가른다" 가 왜 필요한지가 고정된다.
// `data` 만 보면 조회 실패가 「공급자 0개」 가 된다.
test('전제 — fetchProviderStatus 는 실패하면 data:{} · status:"error" 를 준다', async () => {
  const { fetchProviderStatus } = require('@/lib/api/client');
  const saved = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
  try {
    const r = await fetchProviderStatus();
    assert.deepEqual(r.data, {}, '실패해도 data 는 객체다 — 빈 목록과 구분되지 않는다');
    assert.equal(r.status, 'error');
    assert.equal(Object.keys(r.data).length, 0);
  } finally { globalThis.fetch = saved; }
});

test('전제 — HTTP 오류도 같은 모양이다', async () => {
  const { fetchProviderStatus } = require('@/lib/api/client');
  const saved = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  try {
    const r = await fetchProviderStatus();
    assert.equal(r.status, 'error');
    assert.deepEqual(r.data, {});
  } finally { globalThis.fetch = saved; }
});

// ── 지어낸 수가 소스에서 사라졌다 ──
test('하드코딩된 응답 시간·가동률 표가 남아 있지 않다', () => {
  assert.ok(!/API_STATUS/.test(CODE), 'API_STATUS 상수가 남아 있다');
  for (const n of ['142ms', '892ms', '341ms', '99.8%', '94.2%', '98.1%']) {
    assert.ok(!CODE.includes(n), `지어낸 값 ${n} 이 소스에 남아 있다`);
  }
  assert.ok(!/latency:/.test(CODE), 'latency 상수가 남아 있다');
  assert.ok(!/uptime:\s*'/.test(CODE), 'uptime 상수가 남아 있다');
});

test('하드코딩된 빌드 번호·가동 시간·배포 횟수가 남아 있지 않다', () => {
  assert.ok(!/builds:\s*\d/.test(CODE), 'builds 상수가 남아 있다');
  assert.ok(!/deploys:\s*\d/.test(CODE), 'deploys 상수가 남아 있다');
  assert.ok(!/hours:\s*\d/.test(CODE), 'hours 상수가 남아 있다');
  assert.ok(!/\[uptime\]\s*=\s*useState/.test(CODE), 'uptime 고정 상태가 남아 있다');
  assert.ok(!/l:'서버 상태',v:'정상'/.test(CODE), '측정하지 않은 「서버 상태 정상」 이 남아 있다');
});

// ── 서버에 물어본다 ──
test('공급자 상태는 정본 리더로 서버에 물어본다', () => {
  assert.match(SRC, /import \{ fetchProviderStatus, type ProviderStatus \} from '@\/lib\/api\/client'/);
  assert.match(CODE, /fetchProviderStatus\(\)/);
  assert.match(CODE, /r\.status==='live'/, 'status 로 가르지 않는다');
});

test('배포 사실은 /api/system/deployment 에서 읽는다', () => {
  assert.match(CODE, /\/api\/system\/deployment/);
  assert.match(CODE, /vercel\?\.short/);
  assert.match(CODE, /fly\?\.short/);
  assert.match(CODE, /scheduler\?\.alive/);
  assert.match(CODE, /migrations\?\.pendingCount/);
});

test('못 읽은 것을 0 이나 「미설정」 으로 적지 않는다', () => {
  assert.ok(!/providers\s*(\?\?|\|\|)\s*\{\}/.test(CODE), 'providers 를 빈 객체로 떨어뜨린다');
  assert.ok(!/pendingCount\s*(\?\?|\|\|)\s*0/.test(CODE), '밀린 마이그레이션을 0 으로 떨어뜨린다');
  assert.match(CODE, /'확인 못 함'/, '못 읽었다는 표시가 없다');
  assert.match(CODE, /typeof deploy\?\.migrations\?\.pendingCount==='number'/,
    '수인지 보지 않고 적는다');
});

// ── 실제 렌더: 아직 못 읽은 상태(초기값)에서 무엇을 적나 ──
//
// SSR 에서는 useEffect 가 돌지 않으므로 `providers`·`deploy` 가 `null` 그대로다.
// 즉 아래 마크업은 **아직 아무것도 못 읽은 화면 그 자체**다.
function renderAsDeveloper() {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const patched = SRC
    .replace("const [role,setRole]=useState<string|null>(null);",
             "const [role,setRole]=useState<string|null>('developer');")
    .replace("const [loading,setLoading]=useState(true);",
             "const [loading,setLoading]=useState(false);");
  assert.ok(patched !== SRC, '역할 고정 치환이 적용되지 않았다 — 시험이 빈 화면을 보고 있다');
  const m = new Module(PAGE, null);
  m.filename = PAGE;
  m.paths = Module._nodeModulePaths(resolve(root, 'src/app/developer'));
  m._compile(compile(patched, PAGE), PAGE);
  return renderToStaticMarkup(React.createElement(m.exports.default));
}

test('아직 못 읽은 화면 — 지어낸 수가 하나도 뜨지 않는다', () => {
  const html = renderAsDeveloper();
  assert.match(html, /개발자 대시보드/, '본문까지 렌더되지 않았다');
  for (const n of ['#127', '142ms', '99.8%', '892ms', '94.2%', '341ms', '98.1%']) {
    assert.ok(!html.includes(n), `지어낸 값 ${n} 이 화면에 떴다`);
  }
  assert.ok(!/>4h</.test(html), '가동 시간 4h 가 떴다');
  assert.ok(!/14회/.test(html), '배포 횟수 14회 가 떴다');
});

test('아직 못 읽은 화면 — 「확인 못 함」 과 이유를 적는다', () => {
  const html = renderAsDeveloper();
  assert.match(html, /확인 못 함/);
  assert.match(html, /배포 상태를 불러오는 중입니다/, '배포 쪽 이유를 안 적는다');
  assert.match(html, /공급자 상태를 불러오는 중입니다/, '공급자 쪽 이유를 안 적는다');
  assert.match(html, /읽지 못한 것을 「미설정」 으로 적지 않습니다/);
  assert.match(html, /응답 시간·가동률은 재지 않으므로 적지 않습니다/);
});

test('아직 못 읽은 화면 — 공급자 줄을 하나도 그리지 않는다', () => {
  const html = renderAsDeveloper();
  assert.ok(!/Binance REST/.test(html), '읽지 않았는데 공급자 줄을 그렸다');
  assert.ok(!/연결됨/.test(html), '읽지 않았는데 「연결됨」 을 적었다');
});

// ── 남아 있는 것을 숨기지 않는다 ──
//
// 같은 화면의 「에러 로그」 탭은 아직 `MOCK_ERRORS` 상수다. 이번 회차에서
// 고치지 않았고, 고친 척하지도 않는다 — 이 시험이 그 사실을 적어 둔다.
test('아직 남은 것 — 에러 로그 탭은 여전히 상수다 (이번 회차 범위 밖)', () => {
  assert.match(CODE, /const MOCK_ERRORS = \[/,
    'MOCK_ERRORS 가 사라졌다면 이 시험의 설명을 함께 고쳐야 한다');
});
