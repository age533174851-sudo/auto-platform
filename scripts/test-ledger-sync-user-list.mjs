// 원장 수집이 "누구를 돌지" 못 읽은 것을 「돌 사람 0명 · 성공」으로 답하지 않는다
//
// 워커는 15분마다 `/api/ledger/sync`를 **userId 없이** 부른다
// (`worker/src/index.ts` pollLedgerSync — body `{}`). 그러면 라우트는
// `exchange_connections`에서 사용자 목록을 읽어 전원을 돈다.
//
// 그 한 줄이 오류를 버리고 있었다:
//
//   const { data } = await sb.from('exchange_connections').select('user_id');
//   userIds = (Array.isArray(data) ? data : []) ...
//
// 조회가 실패하면 `userIds = []` → 루프 0회 → `ok: true, users: 0` · HTTP 200.
// 같은 파일의 **사용자별 연결 조회는 이미** 오류를 받아 실패로 적는다 —
// "컬럼 오류가 나도 연결 0개로 조용히 끝났다"는 사고를 겪고 고친 자리다.
// 경로가 둘인데 한쪽만 고쳐진 상태였다. 워커는 `!r.ok || !j?.ok`일 때만
// 로그를 남기므로, 이 실패는 **로그 한 줄 없이** 수수료·펀딩 수집을 멈춘다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ROUTE = path.join(ROOT, 'src/app/api/ledger/sync/route.ts');

function makeLoader(stubs = {}) {
  const cache = new Map();
  for (const [rel, exports] of Object.entries(stubs)) {
    cache.set(path.join(ROOT, rel), { exports });
  }
  function load(abs) {
    if (cache.has(abs)) return cache.get(abs).exports;
    const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} };
    cache.set(abs, mod);
    const req = (spec) => {
      if (!spec.startsWith('@/') && !spec.startsWith('.')) return require(spec);
      const base = spec.startsWith('@/')
        ? path.join(ROOT, 'src', spec.slice(2))
        : path.resolve(path.dirname(abs), spec);
      for (const ext of ['', '.ts', '.tsx', '/index.ts']) {
        const c = base + ext;
        if (cache.has(c)) return cache.get(c).exports;
        if (fs.existsSync(c) && fs.statSync(c).isFile()) return load(c);
      }
      throw new Error('cannot resolve ' + spec);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
      req, mod, mod.exports, abs, path.dirname(abs));
    return mod.exports;
  }
  return load;
}

const { NextRequest } = require('next/server');
const SECRET = 'test-only-admin-secret-not-real';

/**
 * 가짜 Supabase. `exchange_connections`를 `user_id`만 골라 읽는 질의(전체 사용자
 * 목록)는 `userList`가 답하고, 사용자별 연결 조회는 `perUser`가 답한다.
 * 그 밖의 표는 부르면 기록만 하고 빈 성공을 준다.
 */
function fakeSb({ userList, perUser = { data: [], error: null } }) {
  const calls = [];
  return {
    calls,
    from(table) {
      const q = { table, cols: null, filters: [] };
      const chain = {
        select(cols) { q.cols = cols; return chain; },
        eq(k, v) { q.filters.push([k, v]); return chain; },
        in() { return chain; },
        order() { return chain; },
        limit() { return chain; },
        maybeSingle() { calls.push(q); return Promise.resolve({ data: null, error: null }); },
        upsert() { calls.push({ ...q, op: 'upsert' }); return Promise.resolve({ error: null }); },
        then(res, rej) {
          calls.push(q);
          let out = { data: [], error: null };
          if (table === 'exchange_connections') {
            out = q.filters.length === 0 ? userList : perUser;
          }
          return Promise.resolve(out).then(res, rej);
        },
      };
      return chain;
    },
  };
}

async function callAsWorker(sb) {
  const prev = process.env.ADMIN_SECRET;
  process.env.ADMIN_SECRET = SECRET;
  try {
    const load = makeLoader({
      'src/lib/supabase/admin.ts': {
        getSupabaseAdmin: () => sb,
        resolveUserId: async () => null,
      },
    });
    const route = load(ROUTE);
    // 워커와 같은 모양 — userId 없이, 관리자 비밀 헤더로
    const res = await route.POST(new NextRequest('https://x/api/ledger/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-secret': SECRET },
      body: JSON.stringify({}),
    }));
    return { status: res.status, body: await res.json() };
  } finally {
    if (prev === undefined) delete process.env.ADMIN_SECRET; else process.env.ADMIN_SECRET = prev;
  }
}

test('★ 사용자 목록 조회 오류를 「0명 · 성공」으로 답하지 않는다', async () => {
  const sb = fakeSb({ userList: { data: null, error: { message: 'relation unavailable' } } });
  const { status, body } = await callAsWorker(sb);
  assert.notEqual(status, 200, '읽지 못했는데 200');
  assert.equal(body.ok, false, '읽지 못했는데 ok:true');
  assert.equal(body.error, 'users_unreadable');
  // 몇 명인지 모르는 것을 0명으로 적지 않는다
  assert.notEqual(body.users, 0);
});

test('★ 오류 없이 목록이 아닌 응답도 「0명」이 아니다', async () => {
  const sb = fakeSb({ userList: { data: null, error: null } });
  const { status, body } = await callAsWorker(sb);
  assert.notEqual(status, 200);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'users_unreadable');
});

test('사용자 목록 조회 오류 원문은 응답에 싣지 않는다', async () => {
  const sb = fakeSb({ userList: { data: null, error: { message: 'secret-ish internal detail' } } });
  const { body } = await callAsWorker(sb);
  assert.ok(!JSON.stringify(body).includes('secret-ish internal detail'));
});

test('대조: 정말로 연결이 하나도 없으면 0명 · 성공이다', async () => {
  const sb = fakeSb({ userList: { data: [], error: null } });
  const { status, body } = await callAsWorker(sb);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.users, 0);
});

test('대조: 읽힌 사용자는 그대로 돈다 (중복 제거)', async () => {
  const sb = fakeSb({
    userList: { data: [{ user_id: 'u1' }, { user_id: 'u1' }, { user_id: 'u2' }], error: null },
    perUser: { data: [], error: null },
  });
  const { status, body } = await callAsWorker(sb);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.users, 2);
  const perUserCalls = sb.calls.filter(c => c.table === 'exchange_connections' && c.filters.length > 0);
  assert.deepEqual(perUserCalls.map(c => c.filters[0]), [['user_id', 'u1'], ['user_id', 'u2']]);
});
