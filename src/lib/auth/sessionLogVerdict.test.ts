// src/lib/auth/sessionLogVerdict.test.ts
//
// **「현재 세션」 판정이 조용히 틀리면 사용자가 로그아웃됐다고 믿는다.**
//
// `/api/auth/session-log`는 네 자리에서 `error`를 버렸다. 그중 둘이 판단이다:
//
//   84줄  기존 세션 조회 → 실패하면 `existing`이 null → **신규 INSERT 경로**로
//         간다. `user_login_sessions`에 `(user_id, session_token)` 유일 제약이
//         없어서(003_login_sessions.sql — 인덱스만) **중복 행이 생긴다.**
//
//   193줄 현재 세션 여부 조회 → 실패하면 `isCurrent = false`로 단정하고
//         「다른 기기는 다음 토큰 갱신 시점에 자동으로 로그아웃됩니다」를 답한다.
//         자기 현재 세션을 끊은 사용자가 **그 말을 믿고 로그아웃을 안 한다.**
//
// 판정을 여기 한 곳에 둔다 — 라우트에 다시 적지 않는다.

import { test, eq, assert } from '../../test/harness';
import { existingSessionVerdict, currentSessionNote, revokeOthersVerdict } from './sessionLogVerdict';

export function runSessionLogVerdictTests() {
  console.log('[세션 기록 — 못 읽은 것을 "없음"·"현재 아님"으로 단정하지 않는다]');

  test('행이 있으면 갱신이다', () => {
    eq(existingSessionVerdict({ row: { id: 'a' }, failed: false }), 'UPDATE');
  });

  test('행이 없으면 신규다', () => {
    eq(existingSessionVerdict({ row: null, failed: false }), 'INSERT');
  });

  test('★ 조회가 실패하면 신규로 넘어가지 않는다 (중복 행 방지)', () => {
    eq(existingSessionVerdict({ row: null, failed: true }), 'UNREADABLE');
  });

  test('★ 현재 세션 여부를 못 읽으면 false로 단정하지 않는다', () => {
    const v = currentSessionNote({ row: null, failed: true });
    assert(v.isCurrent === null, `못 읽은 것을 ${v.isCurrent}로 적었다`);
    assert(/확인하지 못/.test(v.note), `사유가 없다: ${v.note}`);
  });

  test('★ 못 읽었으면 안전한 쪽을 안내한다 (로그아웃하라고 말한다)', () => {
    const v = currentSessionNote({ row: null, failed: true });
    assert(/로그아웃/.test(v.note), `안전한 쪽 안내가 없다: ${v.note}`);
    assert(!/자동으로 로그아웃됩니다/.test(v.note),
      `못 읽었는데 "자동 로그아웃된다"고 말했다: ${v.note}`);
  });

  test('현재 세션이면 클라이언트 로그아웃을 안내한다', () => {
    const v = currentSessionNote({ row: { is_current: true }, failed: false });
    eq(v.isCurrent, true);
    assert(/별도로/.test(v.note), v.note);
  });

  test('현재 세션이 아니면 그대로 안내한다', () => {
    const v = currentSessionNote({ row: { is_current: false }, failed: false });
    eq(v.isCurrent, false);
    assert(/자동으로 로그아웃/.test(v.note), v.note);
  });

  // 배선 — 판정만 만들고 라우트가 안 쓰면 아무것도 안 바뀐다.
  //
  // **이름이 있는 것만으로는 부족하다.** 처음 쓴 판에서는 `import` 줄이
  // 이름을 담고 있어서, 호출을 떼어내도 이 시험이 통과했다(반대 증명에서
  // 잡혔다). 그래서 **import 줄을 지우고 호출 모양으로** 대조한다.
  test('★ 라우트가 두 판정을 모두 호출한다', () => {
    const src = require('node:fs').readFileSync(
      'src/app/api/auth/session-log/route.ts', 'utf8') as string;
    const code = src.replace(/\/\*[\s\S]*?\*\//g, (m: string) => m.replace(/[^\n]/g, ' '))
      .split('\n')
      .map((l: string) => l.replace(/\/\/.*$/, ''))
      .filter((l: string) => !/^\s*import\b/.test(l))
      .join('\n');
    assert(/existingSessionVerdict\s*\(/.test(code),
      '라우트가 existingSessionVerdict를 호출하지 않는다 (이름만 있는 것은 배선이 아니다)');
    assert(/currentSessionNote\s*\(/.test(code),
      '라우트가 currentSessionNote를 호출하지 않는다');
    assert(/UNREADABLE/.test(code), '라우트가 UNREADABLE을 처리하지 않는다');
    assert(/revokeOthersVerdict\s*\(/.test(code),
      '라우트가 revokeOthersVerdict를 호출하지 않는다');
  });

  test('★ 폐기 응답의 error가 있으면 폐기가 아니다', () => {
    const v = revokeOthersVerdict({ available: true, threw: false,
      result: { data: null, error: { message: 'x' } } });
    eq(v.revoked, false);
    assert(/아직 로그인돼 있을 수/.test(String(v.reason)), '안전한 쪽 안내가 없다');
  });
  test('★ 폐기 응답을 못 읽으면 폐기가 아니다 (undefined · 모양 다름)', () => {
    eq(revokeOthersVerdict({ available: true, threw: false, result: undefined }).revoked, false);
    eq(revokeOthersVerdict({ available: true, threw: false, result: {} }).revoked, false);
  });
  test('★ 폐기 기능이 없거나 던지면 폐기가 아니다', () => {
    eq(revokeOthersVerdict({ available: false, threw: false, result: undefined }).revoked, false);
    eq(revokeOthersVerdict({ available: true, threw: true, result: undefined }).revoked, false);
  });
  test('error:null 응답만 폐기다', () => {
    eq(revokeOthersVerdict({ available: true, threw: false,
      result: { data: null, error: null } }).revoked, true);
  });

  // ── 「이 기기 외 모두 로그아웃」 — 실제 폐기를 확인하지 못했으면 성공이 아니다 ──
  //
  // supabase-js의 `auth.admin.signOut`은 인증 실패를 **던지지 않고**
  // `{ error }`로 돌려준다. 예전 라우트는 그 값을 버리고 try/catch만 했다.
  // 그래서 폐기가 거절돼도 DB에 `revoked=true`를 적고 `ok:true`를 답했고,
  // 화면은 「다른 기기에서 모두 로그아웃 처리되었습니다」를 띄웠다.
  // 그 세션들은 **살아 있는 채로 목록에서 사라진다** (GET은 revoked=false만 본다).
  //
  // 실제 라우트 핸들러 + 가짜 Supabase. 실제 DB·Auth·외부 호출 없음.
  const serverPath = require.resolve('../supabase/server');
  const routePath = require.resolve('../../app/api/auth/session-log/route');
  let chain: Promise<unknown> = Promise.resolve();
  type SignOut = 'ok' | 'error' | 'throw' | 'missing';
  function revokeOthers(mode: SignOut) {
    const run = chain.then(() => revokeOthersOnce(mode));
    chain = run.catch(() => undefined);
    return run;
  }
  async function revokeOthersOnce(mode: SignOut) {
    const oldServer = require.cache[serverPath];
    const oldRoute = require.cache[routePath];
    const writes: string[] = [];
    const signOutCalls: string[] = [];
    const admin: any = {};
    if (mode !== 'missing') {
      admin.signOut = async (_jwt: string, scope: string) => {
        signOutCalls.push(scope);
        if (mode === 'throw') throw new Error('fake network failure');
        return mode === 'error'
          ? { data: null, error: { name: 'AuthApiError', message: 'fake revoke rejected', status: 403 } }
          : { data: null, error: null };
      };
    }
    const fakeSb: any = {
      auth: {
        getUser: async () => ({ data: { user: { id: 'u-fake', email: 'fake@example.test' } }, error: null }),
        admin,
      },
      from(table: string) {
        return {
          update(fields: any) {
            writes.push(`${table}:${JSON.stringify(fields)}`);
            const q: any = {
              eq() { return q; },
              neq() { return q; },
              then(res: any, rej: any) { return Promise.resolve({ data: null, error: null }).then(res, rej); },
            };
            return q;
          },
        };
      },
    };
    require.cache[serverPath] = {
      id: serverPath, filename: serverPath, loaded: true,
      exports: { getSupabaseAdmin: () => fakeSb },
    } as any;
    delete require.cache[routePath];
    const url = new URL('https://example.test/api/auth/session-log?all_others=1');
    const request: any = {
      nextUrl: url, url: url.toString(),
      headers: { get(n: string) { return n.toLowerCase() === 'authorization' ? 'Bearer fake-jwt' : null; } },
    };
    try {
      const mod = require(routePath);
      const res = await mod.DELETE(request);
      return { status: res.status, body: await res.json(), writes, signOutCalls };
    } finally {
      if (oldServer) require.cache[serverPath] = oldServer; else delete require.cache[serverPath];
      if (oldRoute) require.cache[routePath] = oldRoute; else delete require.cache[routePath];
    }
  }

  test('★ 다른 세션 폐기를 Auth가 거절하면 「모두 로그아웃」으로 답하지 않는다', async () => {
    const r = await revokeOthers('error');
    eq(r.signOutCalls.join(','), 'others', '폐기를 시도했다');
    eq(r.body.ok, false, `ok:false 여야 한다 (받은 값 ${JSON.stringify(r.body)})`);
    assert(r.status >= 500, `5xx여야 한다 (받은 값 ${r.status})`);
    eq(r.body.error, 'revoke_failed');
  });
  test('★ 폐기를 확인 못 했으면 살아 있는 세션을 revoked로 지우지 않는다', async () => {
    for (const mode of ['error', 'throw', 'missing'] as const) {
      const r = await revokeOthers(mode);
      eq(r.writes.length, 0, `${mode}: DB에 revoked를 적었다 — ${r.writes.join(' | ')}`);
      eq(r.body.ok, false, `${mode}: ok:false 여야 한다`);
    }
  });
  test('★ 폐기 함수가 던져도 성공으로 답하지 않는다 (원문 오류는 내보내지 않는다)', async () => {
    const r = await revokeOthers('throw');
    eq(r.body.ok, false);
    assert(!JSON.stringify(r.body).includes('fake network failure'), '원문 오류가 응답에 있다');
  });
  test('폐기 성공은 그대로 성공이고 DB에도 적는다', async () => {
    const r = await revokeOthers('ok');
    eq(r.status, 200);
    eq(r.body.ok, true);
    eq(r.body.all_others, true);
    eq(r.writes.length, 1, 'revoked 표시를 한 번 적는다');
  });
}
