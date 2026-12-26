// scripts/test-auth-me-profile-read.mjs
//
// `/api/auth/me`는 프로필을 **못 읽은 것**과 프로필이 **없는 것**을 가른다.
//
// 왜 시험이 필요한가
// ──────────────────
// 예전 라우트는 `profiles` 조회의 `error`와 「행 없음」을 한 갈래로 묶었다.
// 그 갈래는 「트리거가 빠뜨린 프로필을 만든다」는 뜻이었지만, 실제로는
// `upsert(onConflict: 'id')`라서 **이미 있는 행을 덮어쓴다.** 그래서 DB가
// 한 번 시간 초과만 내도
//
//   role          admin · developer · founder · vip … → 'user'
//   display_name  사용자가 정한 이름 → 이메일 앞부분
//
// 으로 조용히 바뀌었다. 승급 목록(ADMIN_EMAILS 등)에 없는 관리자·유료 등급은
// 다시 올라갈 길도 없다. 읽기 실패 한 번이 권한을 지운 셈이다.
//
// **행동으로 확인한다.** 라우트를 실제로 불러 ①읽기 실패면 아무것도 쓰지
// 않고 503 인지 ②정말 없을 때만 만드는지 ③있으면 그대로 돌려주는지 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = process.cwd();

const TOKEN = 'token-of-a-user';
const USER_ID = '11111111-2222-3333-4444-555555555555';
const EMAIL = 'founder@example.test';

/**
 * 프로필 조회 결과를 고정한 가짜 Supabase.
 * `single`·`maybeSingle` 둘 다 같은 결과를 준다 — 어느 쪽을 부르든
 * 시험이 「조회가 실패했다 / 행이 없다」는 상황 자체를 재현하게.
 */
function fakeSupabase(read) {
  const writes = [];
  const sb = {
    writes,
    auth: {
      async getUser(token) {
        return token === TOKEN
          ? { data: { user: { id: USER_ID, email: EMAIL } }, error: null }
          : { data: null, error: { message: 'invalid token' } };
      },
    },
    from(table) {
      const q = {
        select: () => q,
        eq: () => q,
        async single() { return read; },
        async maybeSingle() { return read; },
        upsert(row, opts) {
          writes.push({ table, row, opts });
          return {
            select: () => ({ single: async () => ({ data: { ...row }, error: null }) }),
          };
        },
      };
      return q;
    },
  };
  return sb;
}

function makeLoader(sb) {
  const cache = new Map();
  cache.set(path.join(ROOT, 'src/lib/supabase/server.ts'), { getSupabaseAdmin: () => sb });
  function load(file) {
    const abs = path.resolve(file);
    if (cache.has(abs)) return cache.get(abs);
    const js = ts.transpileModule(readFileSync(abs, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} };
    cache.set(abs, mod.exports);
    const req = (spec) => {
      if (spec.startsWith('@/')) return load(path.join(ROOT, 'src', spec.slice(2) + '.ts'));
      if (spec.startsWith('.')) {
        const base = path.resolve(path.dirname(abs), spec);
        for (const c of [base + '.ts', base + '.tsx', path.join(base, 'index.ts')]) {
          try { readFileSync(c); return load(c); } catch { /* 다음 후보 */ }
        }
      }
      return require(spec);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
      req, mod, mod.exports, abs, path.dirname(abs));
    cache.set(abs, mod.exports);
    return mod.exports;
  }
  return load;
}

async function call(read) {
  // 승급 목록이 비어 있어야 「목록에 없는 등급」 상황이 된다.
  for (const k of Object.keys(process.env)) {
    if (/_EMAILS$/.test(k)) delete process.env[k];
  }
  const sb = fakeSupabase(read);
  const route = makeLoader(sb)('src/app/api/auth/me/route.ts');
  const res = await route.GET(new Request('http://x/api/auth/me',
    { headers: { authorization: `Bearer ${TOKEN}` } }));
  return { res, body: await res.json(), writes: sb.writes };
}

test('프로필 조회가 실패하면 아무것도 쓰지 않고 503 — 등급을 user 로 덮지 않는다', async () => {
  const { res, body, writes } = await call({
    data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' },
  });
  assert.equal(writes.length, 0,
    `읽기 실패 뒤 profiles 에 썼다: ${JSON.stringify(writes.map(w => w.row))}`);
  assert.equal(res.status, 503);
  assert.equal(body.error, 'profile_unreadable');
  // 「프로필 없음」으로 읽히는 모양을 내지 않는다
  assert.equal(body.profile, undefined);
});

test('네트워크 오류처럼 code 가 없는 실패도 같다', async () => {
  const { res, writes } = await call({ data: null, error: { message: 'fetch failed' } });
  assert.equal(writes.length, 0);
  assert.equal(res.status, 503);
});

test('행이 정말 없으면 그때만 만든다 — 트리거 누락 복구는 그대로', async () => {
  const { res, body, writes } = await call({ data: null, error: null });
  assert.equal(res.status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].table, 'profiles');
  assert.equal(writes[0].row.id, USER_ID);
  assert.equal(writes[0].row.role, 'user');
  assert.equal(body.profile.id, USER_ID);
});

test('행이 있으면 쓰지 않고 그대로 돌려준다 — 목록에 없는 등급도 보존', async () => {
  for (const role of ['founder', 'vip', 'lifetime', 'admin', 'developer', 'super_admin']) {
    const { res, body, writes } = await call({
      data: { id: USER_ID, email: EMAIL, display_name: '내가 정한 이름', role }, error: null,
    });
    assert.equal(res.status, 200);
    assert.equal(writes.length, 0, `${role} 행을 다시 썼다`);
    assert.equal(body.profile.role, role);
    assert.equal(body.profile.display_name, '내가 정한 이름');
  }
});
