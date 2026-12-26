// 워커의 15분 자산 기록이 **모의투자만 하는 사용자를 한 번도 찍지 않던 것.**
//
// `/api/wallets/snapshot`은 워커가 `userId` 없이 부른다. 그러면 라우트가
// 돌 사용자 목록을 스스로 만드는데, 예전에는 그 목록이
// `exchange_connections`(is_active) **하나에서만** 왔다. 모의 계좌는 거래소
// 연결이 없으므로 — 라우트 안의 MOCK 절 주석이 바로 그 이유로 MOCK 기록을
// 따로 붙였는데도 — 거래소를 연결하지 않은 사용자는 그 절에 닿지 못했다.
//
// 결과: 모의투자만 하는 사용자의 MOCK 자산곡선은 한 줄도 없고,
// `/api/paper/account`의 「오늘 손익」 기준점(그날 첫 MOCK 스냅샷)도 영원히
// 없다. 화면은 "기준점 없음"을 정직하게 적지만, 그 이유는 고장이었다.
//
// 여기서는 **실제 라우트 파일**을 가짜 DB 위에서 돌린다. 거래소는 부르지
// 않는다 — 지갑 조회는 「연결 없음」으로, 모의 자산은 READY로 막아 둔다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/wallets/snapshot/route.ts';
const ADMIN = 'fixed-fake-admin-value-for-test';

/** 표마다 돌려줄 답. `{ data, error }` 그대로. */
function fakeDb(tables) {
  const upserts = [];
  const reads = [];
  const sb = {
    from(table) {
      const q = {
        select() { reads.push(table); return q; },
        eq() { return q; },
        order() { return q; },
        range() { return q; },
        limit() { return q; },
        upsert(row) { upserts.push({ table, row }); return Promise.resolve({ error: null }); },
        then(ok, bad) {
          const r = tables[table] ?? { data: null, error: { message: `unexpected table ${table}` } };
          return Promise.resolve(r).then(ok, bad);
        },
      };
      return q;
    },
  };
  return { sb, upserts, reads };
}

function loader(sb, paperByUser) {
  const cache = new Map();
  return function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name === '@/lib/supabase/admin') {
        return { getSupabaseAdmin: () => sb, resolveUserId: async () => null };
      }
      // 거래소 연결이 없는 사용자 — 지갑 조회는 「환경 없음」으로 끝난다.
      if (name === '@/lib/portfolio/walletRead') {
        return { readUserWallets: async () => ({ ok: true, envs: [] }) };
      }
      if (name === '@/lib/portfolio/paperRead') {
        return {
          readPaperEquity: async (_sb, uid) => paperByUser[uid]
            ?? { ok: true, code: 'NOT_STARTED', equity: {} },
        };
      }
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  };
}

async function runWorkerCall(tables, paperByUser) {
  const prev = process.env.ADMIN_SECRET;
  process.env.ADMIN_SECRET = ADMIN;
  try {
    const db = fakeDb(tables);
    const { POST } = loader(db.sb, paperByUser)(resolve(ROOT, ROUTE));
    const req = {
      headers: new Headers({ 'x-admin-secret': ADMIN }),
      json: async () => ({}),
    };
    const r = await POST(req);
    return { status: r.status, body: await r.json(), ...db };
  } finally {
    if (prev === undefined) delete process.env.ADMIN_SECRET; else process.env.ADMIN_SECRET = prev;
  }
}

const READY = (totalEquity) => ({
  ok: true, code: 'READY', equity: { totalEquity, unrealizedPnl: 0, note: '' },
});

test('★ 거래소를 연결하지 않은 모의투자 사용자도 MOCK 자산이 찍힌다', async () => {
  const r = await runWorkerCall({
    exchange_connections: { data: [], error: null },
    paper_accounts: { data: [{ user_id: 'paper-only-user' }], error: null },
  }, { 'paper-only-user': READY(10_420) });

  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.scanned, 1, '모의 계좌를 가진 사용자를 돌아야 한다');
  const mock = r.upserts.filter(u => u.table === 'account_equity_snapshots' && u.row.env === 'MOCK');
  assert.equal(mock.length, 1, `MOCK 스냅샷이 없다: ${JSON.stringify(r.body)}`);
  assert.equal(mock[0].row.user_id, 'paper-only-user');
  assert.equal(Number(mock[0].row.total_equity), 10_420);
});

test('거래소 연결 사용자와 모의 사용자가 겹치면 한 번만 돈다', async () => {
  const r = await runWorkerCall({
    exchange_connections: { data: [{ user_id: 'u1' }, { user_id: 'u1' }], error: null },
    paper_accounts: { data: [{ user_id: 'u1' }, { user_id: 'u2' }], error: null },
  }, { u1: READY(1000), u2: READY(2000) });

  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.scanned, 2);
  const mock = r.upserts.filter(u => u.row.env === 'MOCK').map(u => u.row.user_id).sort();
  assert.deepEqual(mock, ['u1', 'u2']);
});

test('★ 모의 계좌 목록을 못 읽은 것은 「모의 사용자 없음」이 아니다 — 실패로 남는다', async () => {
  const r = await runWorkerCall({
    exchange_connections: { data: [{ user_id: 'u1' }], error: null },
    paper_accounts: { data: null, error: { message: 'boom' } },
  }, { u1: READY(1000) });

  // 거래소 연결 사용자는 그대로 돈다 — 모의 목록 실패가 실전 기록을 막지 않는다.
  assert.equal(r.body.scanned, 1);
  // 하지만 **성공으로 적지 않는다.** 워커 로그에 이유가 남아야 한다.
  assert.equal(r.body.ok, false, JSON.stringify(r.body));
  assert.equal(r.status, 500);
  assert.ok(r.body.results.some(x => x.ok === false && x.env === 'MOCK' && /모의 계좌 목록/.test(x.error)),
    JSON.stringify(r.body.results));
});

test('모의 계좌 응답이 목록이 아니어도 「없음」으로 읽지 않는다', async () => {
  const r = await runWorkerCall({
    exchange_connections: { data: [], error: null },
    paper_accounts: { data: null, error: null },
  }, {});
  assert.equal(r.body.ok, false, JSON.stringify(r.body));
});

test('거래소 연결 목록을 못 읽으면 예전처럼 503 — 아무것도 찍지 않는다', async () => {
  const r = await runWorkerCall({
    exchange_connections: { data: null, error: { message: 'down' } },
    paper_accounts: { data: [{ user_id: 'u1' }], error: null },
  }, { u1: READY(1000) });
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'users_unreadable');
  assert.equal(r.upserts.length, 0);
});

test('user_id 가 비었거나 null 인 줄을 "null" 사용자로 돌지 않는다', async () => {
  const r = await runWorkerCall({
    exchange_connections: { data: [{ user_id: null }], error: null },
    paper_accounts: { data: [{ user_id: '' }, { user_id: 'u9' }], error: null },
  }, { u9: READY(500) });
  assert.equal(r.body.scanned, 1, JSON.stringify(r.body));
  assert.deepEqual(r.upserts.map(u => u.row.user_id), ['u9']);
});
