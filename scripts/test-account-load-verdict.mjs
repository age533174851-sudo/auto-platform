// scripts/test-account-load-verdict.mjs
//
// **로그인 상태를 못 읽은 것을 「로그아웃」으로 그리지 않는다.**
//
// `node --test scripts/test-*.mjs` (ci.yml의 글롭)에 자동으로 걸린다.
//
// 무엇이 실제로 이랬나 (기준 main ed00c1a4)
// ─────────────────────────────────────────
// 설정 → 계정 관리 카드(`AccountManagementCard.tsx`)의 `load()`가
// `sb.auth.getUser()`의 `error`를 버리고 `user`만 봤다. 망이 잠깐 끊겨
// `AuthRetryableFetchError`가 오면 `user`는 null이고, 카드는 로그인한
// 사람에게 「로그인하면 … 관리할 수 있습니다 · 로그인 / 회원가입」을
// 그렸다. 이름 저장이 **성공한 직후**에도 `load()`를 다시 부르므로,
// 그 순간 끊기면 성공 메시지가 사라지고 로그아웃 화면이 뜬다.
// 같은 자리의 `profiles` 조회도 `error`를 버렸다.
//
// 판정은 `src/lib/auth/accountLoad.ts` 한 곳에 두고, 여기서 그 파일을
// 그대로 컴파일해 쓴다(로직을 복제하지 않는다).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const root = new URL('../', import.meta.url);
const src = ts.transpileModule(
  readFileSync(new URL('src/lib/auth/accountLoad.ts', root), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const mod = {};
runInNewContext(src, {
  exports: mod,
  require(id) { throw new Error(`예상 못 한 import: ${id}`); },
});
const { accountLoadVerdict } = mod;

const USER = {
  id: 'u1', email: 'a@b.c', email_confirmed_at: '2026-01-01T00:00:00Z',
  user_metadata: { display_name: '메타이름' },
};
const authErr = (name, status) => Object.assign(new Error(name), { name, status, __isAuthError: true });

test('★ 망 오류로 user를 못 읽으면 SIGNED_OUT이 아니라 UNREADABLE이다', () => {
  for (const e of [
    authErr('AuthRetryableFetchError', 0),
    authErr('AuthUnknownError', undefined),
    authErr('AuthApiError', 500),
    new TypeError('Failed to fetch'),
  ]) {
    const v = accountLoadVerdict({ user: null, userError: e, profile: null, profileError: null });
    assert.equal(v.kind, 'UNREADABLE', `${e.name}`);
    assert.match(v.message, /로그아웃됐다는 뜻이 아닙니다/);
  }
});

test('세션이 없다는 답은 SIGNED_OUT이다', () => {
  assert.equal(accountLoadVerdict({ user: null, userError: null, profile: null, profileError: null }).kind,
    'SIGNED_OUT');
  assert.equal(accountLoadVerdict({
    user: null, userError: authErr('AuthSessionMissingError', 400), profile: null, profileError: null,
  }).kind, 'SIGNED_OUT');
  // 토큰이 만료·무효라고 서버가 답한 것은 "모른다"가 아니라 "로그인 안 됨"이다
  for (const s of [401, 403]) {
    assert.equal(accountLoadVerdict({
      user: null, userError: authErr('AuthApiError', s), profile: null, profileError: null,
    }).kind, 'SIGNED_OUT', `status ${s}`);
  }
});

test('user를 읽었으면 READY이고 프로필 이름이 우선이다', () => {
  const v = accountLoadVerdict({ user: USER, userError: null, profile: { display_name: '프로필이름' }, profileError: null });
  assert.equal(v.kind, 'READY');
  assert.deepEqual({ ...v.view }, { id: 'u1', email: 'a@b.c', emailConfirmed: true, displayName: '프로필이름' });
  assert.equal(v.profileNote, '');
});

test('★ 프로필 조회 실패는 숨기지 않는다 — 이름은 로그인 정보로 대신하고 그 사실을 적는다', () => {
  const v = accountLoadVerdict({ user: USER, userError: null, profile: null, profileError: { message: 'x' } });
  assert.equal(v.kind, 'READY');
  assert.equal(v.view.displayName, '메타이름');
  assert.match(v.profileNote, /프로필을 읽지 못했습니다/);
});

test('★ 카드가 판정을 실제로 부른다 — 이름만 있는 것은 배선이 아니다', () => {
  const card = readFileSync(new URL('src/components/settings/AccountManagementCard.tsx', root), 'utf8')
    .split('\n').filter((l) => !/^\s*import\b/.test(l)).join('\n');
  assert.match(card, /accountLoadVerdict\(\{/);
  // 예전 모양: error를 버리고 user만 꺼낸다
  assert.doesNotMatch(card, /const\s*\{\s*data\s*:\s*\{\s*user\s*\}\s*\}\s*=\s*await\s+sb\.auth\.getUser\(\)/);
  assert.doesNotMatch(card, /const\s*\{\s*data\s*:\s*profile\s*\}\s*=\s*await/);
});
