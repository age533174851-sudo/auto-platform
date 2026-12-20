#!/usr/bin/env node
// scripts/test-kill-switch-audit-persist.mjs
//
// **관리자 「긴급 정지」가 남긴 감사 기록이 살아남는가.**
//
// `/api/safety` 의 `kill-switch-on` · `kill-switch-off` 은 `logAudit` 만
// 불렀다. 그 장부는 `src/lib/safety/index.ts` 의 **모듈 수준 배열**이라
// Vercel 서버리스에서는 인스턴스마다 따로고 콜드 스타트마다 사라진다 —
// `auditStore.ts` 가 머리말에 적어 둔 그대로다:
//
//   "사고가 나서 원인을 찾을 때쯤이면 그 기록은 이미 없다."
//   "화면의 감사 로그가 비어 있으면 '아무 일도 없었다'로 읽힌다."
//
// 그래서 **관리자 화면(`audit_events` 를 읽는다)은 긴급 정지를 한 번도
// 보여 주지 못한다.** 형제 경로인 `/api/risk/kill-switch/trigger` 는 같은
// 일을 하면서 `recordAudit` 으로 DB 에도 남긴다 — 같은 판단이 두 곳에
// 있는데 한쪽만 영구 기록을 한다 (`CLAUDE.md` 의 고장 ②).
//
// 이 시험은 **DB 쓰기가 실제로 일어나는지**만 본다. 메모리 기록은 그대로
// 남아야 하므로 그것도 같이 확인한다 (화면이 방금 한 일을 바로 보여 주는
// 경로다 — 없애면 안 된다).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dirname, '..');
const SECRET = 'test-admin-secret';
process.env.ADMIN_SECRET = SECRET;

/** 같은 ref 안에서 상대·`@/` import 를 따라가며 컴파일한다. */
function makeLoader(overrides) {
  const cache = new Map();
  function load(rel) {
    if (overrides[rel]) return overrides[rel];
    if (cache.has(rel)) return cache.get(rel);
    let src = null;
    for (const c of [rel + '.ts', rel + '.tsx', rel + '/index.ts', rel]) {
      const abs = path.join(ROOT, c);
      if (existsSync(abs) && statSync(abs).isFile()) { src = readFileSync(abs, 'utf8'); break; }
    }
    // 타입 전용 import 는 transpileModule 이 지우지 못해 require 로 남는다.
    if (src == null) { cache.set(rel, {}); return {}; }
    const js = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const m = { exports: {} };
    cache.set(rel, m.exports);
    const dir = path.posix.dirname(rel);
    // ⚠ 베어 specifier(`next/server`)도 overrides 를 먼저 본다. 전에는
    //   상대·`@/` 만 load() 로 보내서 `next/server` 대역이 **한 번도 안 쓰였고**,
    //   라우트는 진짜 NextResponse 를 받아 `__status` 가 undefined 였다.
    const req = (id) => overrides[id] ? overrides[id]
              : id.startsWith('@/') ? load('src/' + id.slice(2))
              : id.startsWith('.') ? load(path.posix.normalize(path.posix.join(dir, id)))
              : require(id);
    new Function('require', 'module', 'exports', js)(req, m, m.exports);
    cache.set(rel, m.exports);
    return m.exports;
  }
  return load;
}

const { createRequire } = await import('node:module');
globalThis.require = createRequire(import.meta.url);

/** 라우트를 한 번 적재하고, DB 쓰기를 받아 적는다. */
function loadRoute() {
  const writes = [];
  const sbStub = {
    from: (table) => ({
      insert: async (row) => { writes.push({ table, action: row?.action, row }); return { error: null }; },
    }),
  };
  const load = makeLoader({
    'next/server': {
      NextResponse: { json: (body, init) => ({ __body: body, __status: init?.status ?? 200 }) },
      NextRequest: class {},
    },
    'src/lib/supabase/admin': {
      getSupabaseAdmin: () => sbStub,
      resolveUserId: async () => 'admin-user',
    },
  });
  const route = load('src/app/api/safety/route');
  const safety = load('src/lib/safety/index');
  return { route, safety, writes };
}

const reqOf = (body, admin = true) => ({
  url: 'https://x.test/api/safety',
  headers: { get: (k) => k === 'x-admin-secret' ? (admin ? SECRET : null) : k === 'x-user-id' ? 'admin-user' : null },
  json: async () => body,
});

// fire-and-forget(`recordAudit`)이 끝나길 기다린다.
const settle = () => new Promise(r => setTimeout(r, 80));

test('긴급 정지 켜기 — 감사 기록이 audit_events 에 남는다', async () => {
  const { route, writes } = loadRoute();
  const res = await route.POST(reqOf({ action: 'kill-switch-on', reason: '계좌 보호 — 긴급 정지' }));
  assert.equal(res.__status, 200, '관리자 요청은 200 이어야 한다');
  assert.equal(res.__body?.ok, true);
  await settle();
  const persisted = writes.filter(w => w.table === 'audit_events' && w.action === 'GLOBAL_KILL_SWITCH_ON');
  assert.equal(persisted.length, 1,
    `긴급 정지가 audit_events 에 남지 않았다 (DB 쓰기 ${writes.length}건: `
    + `${writes.map(w => w.action).join(', ') || '없음'})`);
  // 사유를 같이 남긴다 — 「왜 껐는지」가 사고 조사의 전부다.
  assert.match(JSON.stringify(persisted[0].row), /긴급 정지/);
});

test('긴급 정지 끄기 — 감사 기록이 audit_events 에 남는다', async () => {
  const { route, writes } = loadRoute();
  await route.POST(reqOf({ action: 'kill-switch-on', reason: '먼저 켠다' }));
  await settle();
  const res = await route.POST(reqOf({ action: 'kill-switch-off' }));
  assert.equal(res.__status, 200);
  await settle();
  const off = writes.filter(w => w.table === 'audit_events' && w.action === 'GLOBAL_KILL_SWITCH_OFF');
  assert.equal(off.length, 1,
    `긴급 정지 해제가 audit_events 에 남지 않았다 (DB 쓰기: ${writes.map(w => w.action).join(', ') || '없음'})`);
});

test('메모리 장부는 그대로 남는다 — 화면이 방금 한 일을 바로 보여 주는 경로다', async () => {
  const { route, safety, writes } = loadRoute();
  await route.POST(reqOf({ action: 'kill-switch-on', reason: '메모리 확인' }));
  await settle();
  const mem = safety.getAuditLog(undefined, 50) || [];
  assert.ok(mem.some(e => e.action === 'GLOBAL_KILL_SWITCH_ON'),
    '메모리 감사 장부에서 긴급 정지가 사라졌다 — DB 로 옮기면서 즉시 읽기를 잃으면 안 된다');
  assert.ok(writes.length > 0, 'DB 쓰기도 같이 있어야 한다');
});

test('관리자가 아니면 403 이고 감사 기록도 남기지 않는다', async () => {
  const { route, writes } = loadRoute();
  const res = await route.POST(reqOf({ action: 'kill-switch-on', reason: '권한 없음' }, false));
  assert.equal(res.__status, 403);
  await settle();
  assert.equal(writes.length, 0, '거부된 요청이 감사 기록을 남겼다');
});

test('사유가 없으면 400 이고 감사 기록도 남기지 않는다', async () => {
  const { route, writes } = loadRoute();
  const res = await route.POST(reqOf({ action: 'kill-switch-on' }));
  assert.equal(res.__status, 400);
  await settle();
  assert.equal(writes.length, 0, '사유 없이 거부된 요청이 감사 기록을 남겼다');
});
