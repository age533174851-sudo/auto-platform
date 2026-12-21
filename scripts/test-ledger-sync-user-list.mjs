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

// This fixture never delegates to a network or ledger writer.
globalThis.fetch = async () => { throw new Error('UNEXPECTED_REAL_FETCH'); };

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
 * 그 밖의 표와 쓰기는 즉시 실패한다. 테스트가 자격/장부 경로로 새지 않는다.
 */
function fakeSb({ userList, perUser = { data: [], error: null } }) {
  const calls = [];
  return {
    calls,
    from(table) {
      assert.equal(table, 'exchange_connections', 'no ledger/credential tables in this fixture');
      const q = { table, cols: null, filters: [] };
      const chain = {
        select(cols) { q.cols = cols; return chain; },
        eq(k, v) { q.filters.push([k, v]); return chain; },
        in() { return chain; },
        order() { return chain; },
        limit() { return chain; },
        maybeSingle() { calls.push(q); return Promise.resolve({ data: null, error: null }); },
        upsert() { throw new Error('UNEXPECTED_DB_WRITE'); },
        insert() { throw new Error('UNEXPECTED_DB_WRITE'); },
        update() { throw new Error('UNEXPECTED_DB_WRITE'); },
        delete() { throw new Error('UNEXPECTED_DB_WRITE'); },
        then(res, rej) {
          calls.push(q);
          let out = { data: [], error: null };
          if (table === 'exchange_connections') {
            out = q.filters.length === 0 ? userList : perUser;
          }
          return (out instanceof Error ? Promise.reject(out) : Promise.resolve(out)).then(res, rej);
        },
      };
      return chain;
    },
  };
}

async function callAsWorker(sb, { body = {}, adminHeader = SECRET, authUser = null, request = null } = {}) {
  const prev = process.env.ADMIN_SECRET;
  process.env.ADMIN_SECRET = SECRET;
  try {
    const load = makeLoader({
      'src/lib/supabase/admin.ts': {
        getSupabaseAdmin: () => sb,
        resolveUserId: async () => authUser,
      },
    });
    const route = load(ROUTE);
    // 워커와 같은 모양 — userId 없이, 관리자 비밀 헤더로
    const res = await route.POST(new NextRequest(request?.url ?? 'https://x/api/ledger/sync', request?.init ?? {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-secret': adminHeader },
      body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  } finally {
    if (prev === undefined) delete process.env.ADMIN_SECRET; else process.env.ADMIN_SECRET = prev;
  }
}

test('★ 사용자 목록 조회 오류를 「0명 · 성공」으로 답하지 않는다', async () => {
  const sb = fakeSb({ userList: { data: null, error: { message: 'relation unavailable' } } });
  const { status, body } = await callAsWorker(sb);
  assert.equal(status, 503, 'unreadable list must have the worker failure contract');
  assert.equal(body.ok, false, '읽지 못했는데 ok:true');
  assert.equal(body.error, 'users_unreadable');
  // 몇 명인지 모르는 것을 0명으로 적지 않는다
  assert.equal(body.users, null);
});

test('★ 오류 없이 목록이 아닌 응답도 「0명」이 아니다', async () => {
  const sb = fakeSb({ userList: { data: null, error: null } });
  const { status, body } = await callAsWorker(sb);
  assert.equal(status, 503);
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

const unreadable = [
  ['partial data with DB error', { data: [{ user_id: 'u1' }], error: { message: 'fixture-private' } }],
  ['missing query result', undefined],
  ['null query result', null],
  ['query promise rejected', new Error('fixture-private')],
  ['null row', { data: [null], error: null }],
  ['missing user ID', { data: [{}], error: null }],
  ['blank user ID', { data: [{ user_id: '' }], error: null }],
  ['whitespace user ID', { data: [{ user_id: '   ' }], error: null }],
  ['padded user ID', { data: [{ user_id: ' u1 ' }], error: null }],
  ['numeric user ID', { data: [{ user_id: 123 }], error: null }],
  ['object user ID', { data: [{ user_id: {} }], error: null }],
  ['mixed complete/incomplete rows', { data: [{ user_id: 'u1' }, {}], error: null }],
];
for (const [name, userList] of unreadable) test(`unreadable target list: ${name}`, async () => {
  const sb = fakeSb({ userList });
  const { status, body } = await callAsWorker(sb);
  assert.equal(status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'users_unreadable');
  assert.equal(body.users, null);
  assert.equal(JSON.stringify(body).includes('fixture-private'), false);
  assert.equal(sb.calls.length, 1, 'do not ingest a prefix of an unreadable list');
});

test('explicit admin user keeps the existing scoped query', async () => {
  const sb = fakeSb({ userList: new Error('global list must not be queried') });
  const { status, body } = await callAsWorker(sb, { body: { userId: 'scoped-user' } });
  assert.equal(status, 200);
  assert.equal(body.users, 1);
  assert.deepEqual(sb.calls.map(c => c.filters), [[['user_id', 'scoped-user'], ['is_active', true]]]);
});

test('authenticated user keeps the existing scoped query', async () => {
  const sb = fakeSb({ userList: new Error('global list must not be queried') });
  const { status, body } = await callAsWorker(sb, { adminHeader: '', authUser: 'session-user' });
  assert.equal(status, 200);
  assert.equal(body.users, 1);
  assert.deepEqual(sb.calls.map(c => c.filters), [[['user_id', 'session-user'], ['is_active', true]]]);
});

test('missing authorization never reads the global user list', async () => {
  const sb = fakeSb({ userList: new Error('unauthorized read') });
  const { status, body } = await callAsWorker(sb, { adminHeader: '' });
  assert.equal(status, 401);
  assert.equal(body.error, 'auth_required');
  assert.equal(sb.calls.length, 0);
});

// Execute the actual worker caller without starting its process, timers or DB.
// Its only HTTP edge goes to the actual route above with the worker's request.
function workerPoll(fetch, console) {
  const file = path.join(ROOT, 'worker/src/index.ts');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const poll = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'pollLedgerSync');
  assert.ok(poll, 'actual worker function must exist');
  const js = ts.transpileModule(`let lastLedgerSyncMs = null; const LEDGER_SYNC_MS = 60000;
    ${poll.getText(source)}; return pollLedgerSync;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  return new Function('fetch', 'console', 'APP_URL', 'APP_ADMIN_SECRET', js)(fetch, console, 'https://app.fixture', SECRET);
}

for (const [name, userList, expectError] of [
  ['DB error', { data: null, error: { message: 'fixture-private' } }, true],
  ['rejected DB promise', new Error('fixture-private'), true],
  ['confirmed empty list', { data: [], error: null }, false],
]) test(`actual worker → actual route: ${name}`, async () => {
  const sb = fakeSb({ userList }), errors = [];
  let calls = 0;
  const poll = workerPoll(async (url, init) => {
    calls++;
    assert.equal(url, 'https://app.fixture/api/ledger/sync');
    assert.equal(init.body, '{}');
    assert.equal(init.headers['x-admin-secret'], SECRET);
    const result = await callAsWorker(sb, { request: { url, init } });
    return new Response(JSON.stringify(result.body), { status: result.status });
  }, { error: s => errors.push(s), log() {}, warn() {} });
  await poll(true);
  assert.equal(calls, 1);
  assert.equal(errors.length, expectError ? 1 : 0);
  if (expectError) {
    assert.match(errors[0], /HTTP 503.*users_unreadable/);
    assert.equal(errors[0].includes('fixture-private'), false);
  }
});
