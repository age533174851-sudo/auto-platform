// 계정 관리 카드가 「누구로 로그인했는가」를 읽은 결과의 판정.
//
// **못 읽은 것을 「로그아웃」으로 그리지 않는다.** `sb.auth.getUser()`는
// 실패를 던지지 않고 `error`로 돌려준다. 그 `error`를 버리고 `user`만 보면
// 망이 잠깐 끊긴 순간 로그인한 사람에게 「로그인 / 회원가입」이 뜬다.
//
// 세 갈래다:
//   SIGNED_OUT — 세션이 없다고 확인됐다 (오류 없음 · 세션 없음 · 401/403)
//   UNREADABLE — 확인하지 못했다 (망 오류 · 5xx · 알 수 없는 오류)
//   READY      — 사용자를 읽었다. 프로필을 못 읽었으면 그 사실을 적는다.
//
// import가 없다 — `scripts/test-account-load-verdict.mjs`가 이 파일을
// 그대로 컴파일해 쓴다.

export type AccountView = {
  id: string;
  email: string;
  emailConfirmed: boolean;
  displayName: string;
};

export type AccountLoadVerdict =
  | { kind: 'READY'; view: AccountView; profileNote: string }
  | { kind: 'SIGNED_OUT' }
  | { kind: 'UNREADABLE'; message: string };

export interface AccountLoadInput {
  user: any;
  userError: any;
  profile: any;
  profileError: any;
}

/** 서버가 「이 세션은 로그인 상태가 아니다」라고 답한 오류인가 */
function isSignedOutError(e: any): boolean {
  if (!e) return true;
  if (e.name === 'AuthSessionMissingError') return true;
  const status = Number(e.status);
  return e.name === 'AuthApiError' && (status === 401 || status === 403);
}

export function accountLoadVerdict(input: AccountLoadInput): AccountLoadVerdict {
  const { user, userError, profile, profileError } = input;

  if (!user?.id) {
    if (isSignedOutError(userError)) return { kind: 'SIGNED_OUT' };
    return {
      kind: 'UNREADABLE',
      message: '로그인 상태를 확인하지 못했습니다 — 로그아웃됐다는 뜻이 아닙니다. 잠시 뒤 다시 시도해 주세요.',
    };
  }

  const profileName = profileError ? '' : String(profile?.display_name || '');
  return {
    kind: 'READY',
    view: {
      id: String(user.id),
      email: String(user.email || ''),
      emailConfirmed: !!user.email_confirmed_at,
      displayName: profileName || String(user.user_metadata?.display_name || ''),
    },
    profileNote: profileError
      ? '프로필을 읽지 못했습니다 — 이름은 로그인 정보에 저장된 값을 보여 줍니다.'
      : '',
  };
}
