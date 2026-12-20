// scripts/test-admin-audit-logs-unreadable.mjs
//
// **관리자 감사 로그 화면이 못 읽은 것을 「로그 없음」으로 그렸다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 기준 main `9ba32c72` 에서 `/api/admin?action=audit_logs` 를 그대로 돌린 값:
//
//   Supabase 없음           → 200 { logs: [] }          ← 「기록 없음」과 같은 답
//   ?limit=abc              → `.limit(NaN)` 으로 DB 에 그대로 감
//   ?limit=-5               → `.limit(-5)` 로 DB 에 그대로 감
//   조회 결과 data:null      → 200 { logs: [] }          ← 같다
//   조회 실패               → 500 { error }
//
// 그리고 두 관리자 화면(`/admin` · 앱 안의 관리자 탭)은 응답 상태를 보지 않고
// `d.logs ?? []` · `d.logs || []` 로 읽었다. 그래서 **조회 실패가 언제나
// 「로그 없음」 · 「최근 0건」으로 그려졌다.** 감사 로그의 「0건」은
// 「아무 일도 없었다」로 읽힌다 — 확인하지 못한 것은 통과가 아니다
// (`CLAUDE.md`). 같은 고장을 `/api/safety?action=audit` 에서 고친 것이
// #1055 다. 이 파일은 관리자 쪽 같은 자리를 본다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');

// ── 바꿔 끼우는 것들 ─────────────────────────────────────────
// 관리자 관문과 DB 만 바꿔 끼운다. 라우트 코드 자체는 그대로 돈다.
let sbNow = null;
const stubs = {
  'next/server': { NextResponse: { json: (b, i) => Response.json(b, i) } },
  '@/lib/auth/isAdmin': { requireAdmin: async () => ({ userId: 'admin-1' }) },
  '@/lib/supabase/admin': { getSupabaseAdmin: () => sbNow },
  '@/lib/safety/auditStore': { recordAuditAsync: () => {} },
};

function load(file, cache = new Map()) {
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} };
  cache.set(file, module);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const pick = base => (existsSync(base + '.ts') ? base + '.ts' : base + '/index.ts');
  const local = name => {
    if (name in stubs) return stubs[name];
    if (name.startsWith('@/')) return load(pick(resolve(ROOT, 'src', name.slice(2))), cache);
    if (name.startsWith('.')) return load(pick(resolve(dirname(file), name)), cache);
    return require(name);
  };
  new Function('require', 'module', 'exports', js)(local, module, module.exports);
  return module.exports;
}

const { GET } = load(resolve(ROOT, 'src/app/api/admin/route.ts'));

/** `audit_events` 조회를 흉내 낸다. 넘겨받은 limit 을 적어 둔다. */
function fakeSb(result) {
  const seen = { limit: undefined, queried: false };
  const q = {
    select() { return q; },
    order() { return q; },
    limit(n) { seen.limit = n; seen.queried = true; return Promise.resolve(result); },
  };
  return { sb: { from: () => q }, seen };
}

const call = async (qs) => {
  const res = await GET({
    url: `http://x/api/admin?action=audit_logs${qs ?? ''}`,
    headers: { get: () => 'Bearer t' },
  });
  return { status: res.status, json: await res.json() };
};

const ROW = {
  id: 1, user_id: 'u1', action: 'ban_user', resource: 'u2',
  result: 'success', detail: { a: 1 }, created_at: '2026-12-19T00:00:00Z',
};

// ── 라우트 ─────────────────────────────────────────────────────
test('audit_logs: Supabase 가 없으면 「로그 0건」이 아니라 못 읽었다고 답한다', async () => {
  sbNow = null;
  const r = await call();
  assert.equal(r.status, 503);
  assert.equal(r.json.ok, false);
  assert.equal('logs' in r.json, false, '빈 목록을 실어 보내면 화면이 「로그 없음」으로 그린다');
});

test('audit_logs: 조회 결과가 목록이 아니면 「0건」으로 적지 않는다', async () => {
  const { sb } = fakeSb({ data: null, error: null });
  sbNow = sb;
  const r = await call();
  assert.equal(r.status, 503);
  assert.equal(r.json.ok, false);
  assert.equal('logs' in r.json, false);
});

test('audit_logs: 조회 실패는 「없다는 뜻이 아니다」로 답한다', async () => {
  const { sb } = fakeSb({ data: null, error: { message: 'boom' } });
  sbNow = sb;
  const r = await call();
  assert.equal(r.status, 503);
  assert.equal(r.json.ok, false);
  assert.match(r.json.message, /없다는 뜻이 아닙니다/);
  assert.equal('logs' in r.json, false);
});

for (const bad of ['abc', 'true', '-5', '0', '1.5', '0x10', 'NaN', 'Infinity']) {
  test(`audit_logs: 못 읽거나 쓸 수 없는 개수(limit=${bad})는 DB 에 보내지 않고 400`, async () => {
    const { sb, seen } = fakeSb({ data: [ROW], error: null });
    sbNow = sb;
    const r = await call(`&limit=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400);
    assert.equal(r.json.ok, false);
    assert.equal(seen.queried, false, `limit=${bad} 로 감사 로그를 읽으면 안 된다`);
  });
}

test('대조군: 개수를 안 적으면 기존 기본값 100 으로 읽는다', async () => {
  const { sb, seen } = fakeSb({ data: [ROW], error: null });
  sbNow = sb;
  const r = await call();
  assert.equal(r.status, 200);
  assert.equal(seen.limit, 100);
  assert.equal(r.json.logs.length, 1);
  assert.equal(r.json.logs[0].actor_id, 'u1');
  assert.equal(r.json.logs[0].target_id, 'u2');
  assert.deepEqual(r.json.logs[0].details, { a: 1 });
});

test('대조군: 읽히는 개수는 그대로, 500 을 넘으면 기존처럼 500 으로 자른다', async () => {
  for (const [q, want] of [['20', 20], [' 50 ', 50], ['500', 500], ['9999', 500]]) {
    const { sb, seen } = fakeSb({ data: [], error: null });
    sbNow = sb;
    const r = await call(`&limit=${encodeURIComponent(q)}`);
    assert.equal(r.status, 200, `limit=${q}`);
    assert.equal(seen.limit, want, `limit=${q}`);
  }
});

test('대조군: 기록이 정말 없으면 200 · 빈 목록이다 (막지 않는다)', async () => {
  const { sb } = fakeSb({ data: [], error: null });
  sbNow = sb;
  const r = await call();
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.logs, []);
});

// ── 화면이 응답을 읽는 정본 ──────────────────────────────────
const VIEW = resolve(ROOT, 'src/lib/ui/adminAuditLogs.ts');
const view = () => load(VIEW);

test('readAuditLogsResponse: 실패 응답을 빈 목록으로 바꾸지 않는다', () => {
  const { readAuditLogsResponse } = view();
  for (const [ok, body] of [
    [false, { error: 'boom' }],
    [false, { ok: false, error: 'audit_unreadable', message: '감사 로그를 읽지 못했습니다' }],
    [true, {}],
    [true, { logs: null }],
    [true, { logs: 'x' }],
    [true, null],
    [false, { logs: [] }],     // 상태가 실패면 몸통에 무엇이 있든 실패다
    [true, { ok: false, logs: [], message: '감사 로그 조회 실패' }],
    [true, { ok: false, logs: [ROW] }], // HTTP 200도 명시한 실패를 덮지 않는다
  ]) {
    const r = readAuditLogsResponse(ok, body);
    assert.equal(r.ok, false, JSON.stringify([ok, body]));
    assert.equal(typeof r.reason, 'string');
    assert.ok(r.reason.length > 0);
    assert.equal('logs' in r, false);
  }
});

test('readAuditLogsResponse: 서버가 적은 이유를 그대로 보여 준다', () => {
  const { readAuditLogsResponse } = view();
  const r = readAuditLogsResponse(false, { message: '감사 로그를 읽지 못했습니다 — 없다는 뜻이 아닙니다' });
  assert.match(r.reason, /없다는 뜻이 아닙니다/);
});

test('readAuditLogsResponse: 성공이고 목록이면 그대로, 0건도 0건이다', () => {
  const { readAuditLogsResponse } = view();
  assert.deepEqual(readAuditLogsResponse(true, { logs: [] }), { ok: true, logs: [] });
  const r = readAuditLogsResponse(true, { logs: [ROW] });
  assert.equal(r.ok, true);
  assert.equal(r.logs.length, 1);
});

// ── 배선 — 두 화면 모두 같은 정본을 쓴다 ───────────────────────
// 같은 판단이 두 곳에 있으면 언젠가 갈린다. 한쪽만 고치면 다른 쪽은 여전히
// 「로그 없음」을 그린다.
for (const file of ['src/app/admin/page.tsx', 'src/components/pages/AdminPage.tsx']) {
  test(`배선: ${file} 가 감사 로그를 정본으로 읽고 실패를 빈 목록으로 만들지 않는다`, () => {
    const src = readFileSync(resolve(ROOT, file), 'utf8');
    assert.match(src, /readAuditLogsResponse\(/, '정본을 부르지 않는다');
    assert.doesNotMatch(src, /set(?:Audit|Logs)\(\s*d\.logs\s*(?:\?\?|\|\|)\s*\[\]\s*\)/,
      '실패 응답의 빈 logs 를 「0건」으로 넣는 줄이 남아 있다');
  });
}
