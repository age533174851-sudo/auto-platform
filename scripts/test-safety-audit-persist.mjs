#!/usr/bin/env node
// scripts/test-safety-audit-persist.mjs
//
// **`/api/safety` 가 남긴 감사 기록이 콜드 스타트에서 살아남는가.**
//
// `logAudit` 만 부르면 기록은 `src/lib/safety/index.ts` 의 **모듈 수준
// 배열**에만 남는다 — 서버리스에서는 인스턴스마다 따로고 콜드 스타트마다
// 사라지므로, `audit_events` 를 읽는 관리자 감사 화면은 그 일을 한 번도
// 보여 주지 못한다. `auditStore.ts` 가 머리말에 적어 둔 그대로다:
//
//   "사고가 나서 원인을 찾을 때쯤이면 그 기록은 이미 없다."
//
// 이 시험이 보는 두 가지:
//
//   ① DB(`audit_events`) 쓰기가 **응답 전에 끝나는가.** 불 지르고 잊은
//      insert 는 응답 뒤 실행이 정리되면서 잘릴 수 있다 — 그러면 기록은
//      있다고 믿는데 표는 비어 있다.
//   ② 장부에 **한 줄만** 적히는가. `recordAuditAsync` 는 메모리 장부에도
//      같이 남기므로, `logAudit` 을 같이 부르면 한 번 누른 일이 두 줄이
//      된다 — 그건 「두 번 눌렀다」로 읽힌다.
//
// ⚠ 범위: 긴급 정지(`kill-switch-on/off`)는 여기 없다. 그쪽은
// `activateKillSwitch` 가 내부에서 `logAudit` 을 부르므로 `recordAuditAsync`
// 를 더하면 반드시 ②가 깨지고, 그걸 막으려면 `src/lib/safety/auditStore.ts`
// (열린 PR #189 점유)를 고쳐야 한다. 승인 사항으로 남긴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.ADMIN_SECRET = 'test-admin-secret';

/**
 * 같은 ref 안에서 상대·`@/` import 를 따라가며 컴파일한다.
 *
 * ⚠ 캐시 키는 **찾아낸 실제 파일 경로**다. `src/lib/safety` 와
 *   `src/lib/safety/index` 를 따로 캐시하면 모듈이 두 벌이 되고,
 *   메모리 장부도 두 벌이 되어 개수를 셀 수 없다.
 */
function makeLoader(overrides) {
  const cache = new Map();
  function resolveFile(rel) {
    for (const c of [rel + '.ts', rel + '.tsx', rel + '/index.ts', rel]) {
      const abs = path.join(ROOT, c);
      if (existsSync(abs) && statSync(abs).isFile()) return abs;
    }
    return null;
  }
  function load(rel) {
    if (overrides[rel]) return overrides[rel];
    const abs = resolveFile(rel);
    // 타입 전용 import 는 transpileModule 이 지우지 못해 require 로 남는다.
    if (!abs) { cache.set(rel, {}); return cache.get(rel); }
    if (cache.has(abs)) return cache.get(abs);
    const js = ts.transpileModule(readFileSync(abs, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const m = { exports: {} };
    cache.set(abs, m.exports);
    const dir = path.posix.dirname(rel);
    // ⚠ 베어 specifier(`next/server`)도 overrides 를 먼저 본다.
    const req = (id) => overrides[id] ? overrides[id]
              : id.startsWith('@/') ? load('src/' + id.slice(2))
              : id.startsWith('.') ? load(path.posix.normalize(path.posix.join(dir, id)))
              : require(id);
    new Function('require', 'module', 'exports', js)(req, m, m.exports);
    cache.set(abs, m.exports);
    return m.exports;
  }
  return load;
}

const { createRequire } = await import('node:module');
globalThis.require = createRequire(import.meta.url);

/**
 * 라우트를 한 번 적재한다.
 * @param {{ gate?: Promise<void>, adminThrows?: boolean }} opt
 */
function loadRoute(opt = {}) {
  const writes = [];
  const sbStub = {
    from: (table) => ({
      insert: async (row) => {
        writes.push({ table, action: row?.action, row });
        if (opt.gate) await opt.gate;   // 보류 promise — 응답이 기다리는지 본다
        return { error: null };
      },
    }),
  };
  const load = makeLoader({
    'next/server': {
      NextResponse: { json: (body, init) => ({ __body: body, __status: init?.status ?? 200 }) },
      NextRequest: class {},
    },
    'src/lib/supabase/admin': {
      getSupabaseAdmin: () => {
        if (opt.adminThrows) throw new Error('no service key');
        return sbStub;
      },
      resolveUserId: async () => 'u-1',
    },
  });
  const route  = load('src/app/api/safety/route');
  const safety = load('src/lib/safety/index');
  return { route, safety, writes };
}

const reqOf = (body, admin = false) => ({
  url: 'https://x.test/api/safety',
  headers: {
    get: (k) => k === 'x-admin-secret' ? (admin ? 'test-admin-secret' : null)
              : k === 'x-user-id'      ? 'u-1'
              : null,
  },
  json: async () => body,
});

const memCount = (safety, action) =>
  (safety.getAuditLog(undefined, 200) || []).filter(e => e.action === action).length;

const dbCount = (writes, action) =>
  writes.filter(w => w.table === 'audit_events' && w.action === action).length;

test('거래 결과 보고 — audit_events 에 남고, 장부에는 한 줄만', async () => {
  const { route, safety, writes } = loadRoute();
  const res = await route.POST(reqOf({ action: 'record-result', isWin: false, lossAmount: 12.5, symbol: 'BTCUSDT' }));
  assert.equal(res.__status, 200, '정상 보고는 200 이어야 한다');
  assert.equal(dbCount(writes, 'TRADE_RESULT'), 1,
    `거래 결과가 audit_events 에 남지 않았다 (DB 쓰기: ${writes.map(w => w.action).join(', ') || '없음'})`);
  assert.equal(memCount(safety, 'TRADE_RESULT'), 1,
    '한 번 보고한 거래 결과가 메모리 장부에 한 줄이 아니다 — 두 줄이면 두 번 보고한 것으로 읽힌다');
  assert.match(JSON.stringify(writes[0].row), /BTCUSDT/, '어느 종목인지 같이 남아야 한다');
});

test('거래 결과 보고 — DB 쓰기가 끝나기 전에는 응답하지 않는다', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const { route, writes } = loadRoute({ gate });

  let settled = false;
  const p = route.POST(reqOf({ action: 'record-result', isWin: true })).then(r => { settled = true; return r; });
  await new Promise(r => setTimeout(r, 60));
  assert.equal(writes.length, 1, 'insert 가 시작되지도 않았다');
  assert.equal(settled, false,
    '**insert 가 끝나기 전에 200 을 돌려줬다** — 서버리스에서는 그 뒤 실행이 정리되며 쓰기가 잘릴 수 있다');

  release();
  const res = await p;
  assert.equal(res.__status, 200, 'insert 가 끝난 뒤에는 200 이어야 한다');
});

test('수동 쿨다운 — audit_events 에 남고, 장부에는 한 줄만', async () => {
  const { route, safety, writes } = loadRoute();
  const res = await route.POST(reqOf({ action: 'set-cooldown', minutes: 30, userId: 'u-2' }, true));
  assert.equal(res.__status, 200);
  assert.equal(res.__body?.minutes, 30);
  assert.equal(dbCount(writes, 'MANUAL_COOLDOWN'), 1,
    `관리자가 건 쿨다운이 audit_events 에 남지 않았다 (DB 쓰기: ${writes.map(w => w.action).join(', ') || '없음'})`);
  assert.equal(memCount(safety, 'MANUAL_COOLDOWN'), 1, '한 번 건 쿨다운이 장부에 한 줄이 아니다');
  // 누구에게 걸었는지가 기록의 핵심이다 — 관리자는 남의 계정에 걸 수 있다.
  assert.match(JSON.stringify(writes[0].row), /u-2/, '누구에게 걸었는지 남아야 한다');
});

test('거절된 거래 결과 — 400 이고 감사 기록도 남기지 않는다', async () => {
  for (const body of [
    { action: 'record-result', isWin: 'yes' },                       // boolean 이 아니다
    { action: 'record-result', isWin: false, lossAmount: 'abc' },     // 손실 금액을 못 읽는다
  ]) {
    const { route, safety, writes } = loadRoute();
    const res = await route.POST(reqOf(body));
    assert.equal(res.__status, 400, `거절돼야 한다: ${JSON.stringify(body)}`);
    assert.equal(writes.length, 0, '거절된 보고가 DB 에 기록을 남겼다');
    assert.equal(memCount(safety, 'TRADE_RESULT'), 0, '거절된 보고가 메모리 장부에 남았다');
  }
});

test('거절된 쿨다운 — 400 이고 감사 기록도 남기지 않는다', async () => {
  const { route, safety, writes } = loadRoute();
  const res = await route.POST(reqOf({ action: 'set-cooldown', minutes: 'abc' }));
  assert.equal(res.__status, 400, '쿨다운 분을 못 읽으면 거절한다');
  assert.equal(writes.length, 0, '거절된 쿨다운이 DB 에 기록을 남겼다');
  assert.equal(memCount(safety, 'MANUAL_COOLDOWN'), 0, '거절된 쿨다운이 메모리 장부에 남았다');
});

test('DB 를 못 써도 보고 자체는 실패하지 않는다', async () => {
  const { route, safety, writes } = loadRoute({ adminThrows: true });
  const res = await route.POST(reqOf({ action: 'record-result', isWin: true }));
  assert.equal(res.__status, 200, '기록이 안 됐다고 거래 결과 보고가 실패하면 안 된다');
  assert.equal(writes.length, 0, 'DB 가 없으니 쓰기도 없다');
  assert.equal(memCount(safety, 'TRADE_RESULT'), 1, '그래도 메모리 장부에는 남아야 한다');
});
