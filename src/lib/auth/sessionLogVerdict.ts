// src/lib/auth/sessionLogVerdict.ts
//
// **「현재 세션」 판정을 한 곳에 둔다.**
//
// `/api/auth/session-log`가 네 자리에서 `error`를 버리고 있었다. 그중 둘은
// 단순 기록이 아니라 **판단**이고, 못 읽은 것을 단정하면 사용자가 잘못 믿는다.
//
// ① 기존 세션 조회 (POST)
//    실패하면 `data`가 null이다. 그것을 "행이 없음"으로 읽으면 **신규 INSERT
//    경로**로 간다. `user_login_sessions`에는 `(user_id, session_token)` 유일
//    제약이 없다(`003_login_sessions.sql` — 인덱스만). 그래서 **중복 행이
//    조용히 생기고**, 로그인 기록에 같은 기기가 두 줄로 보인다. 한 줄을
//    종료해도 다른 줄은 살아 있는 것으로 남는다.
//
//    → 못 읽었으면 `UNREADABLE`이다. 신규로 넘어가지 않는다.
//      (POST 실패는 호출 쪽이 이미 삼킨다 — `useProfile.ts`의
//       `.catch(() => {})`. 그래서 멈추는 쪽이 로그인 흐름을 깨지 않는다.)
//
// ② 현재 세션 여부 조회 (DELETE)
//    실패하면 예전 코드는 `isCurrent = false`로 단정하고
//    「다른 기기는 다음 토큰 갱신 시점에 자동으로 로그아웃됩니다」를 답했다.
//    **자기 현재 세션을 끊은 사용자가 그 말을 믿고 로그아웃을 안 한다.**
//
//    → 못 읽었으면 `null`이고, 안내는 **안전한 쪽**으로 한다 —
//      "이 기기에서도 로그아웃해 주세요".
//      못 여는 것은 불편이고 로그인이 남아 있는 것은 사고다.

export type ExistingVerdict = 'UPDATE' | 'INSERT' | 'UNREADABLE';

/** 기존 세션 행이 있는가 — **못 읽은 것을 "없음"으로 적지 않는다** */
export function existingSessionVerdict(
  r: { row: { id?: string } | null; failed: boolean },
): ExistingVerdict {
  if (r.failed) return 'UNREADABLE';
  return r.row?.id ? 'UPDATE' : 'INSERT';
}

/** 끊은 세션이 지금 쓰는 세션인가 — **못 읽었으면 null이고 안전한 쪽을 안내한다** */
export function currentSessionNote(
  r: { row: { is_current?: boolean } | null; failed: boolean },
): { isCurrent: boolean | null; note: string } {
  if (r.failed) {
    return {
      isCurrent: null,
      note: '세션을 종료 표시했습니다. 다만 이것이 지금 쓰는 세션인지 '
        + '확인하지 못했습니다 — 안전하게 이 기기에서도 로그아웃해 주세요.',
    };
  }
  const isCurrent = !!r.row?.is_current;
  return {
    isCurrent,
    note: isCurrent
      ? '현재 세션 표시를 종료했습니다. 실제 로그아웃은 클라이언트에서 별도로 진행해주세요.'
      : '세션이 종료 표시되었습니다. 다른 기기는 다음 토큰 갱신 시점에 자동으로 로그아웃됩니다.',
  };
}

// ③ 「이 기기 외 모두 로그아웃」 (DELETE ?all_others=1)
//    supabase-js의 `auth.admin.signOut`은 인증 실패를 **던지지 않고**
//    `{ error }`로 돌려준다. 예전 라우트는 그 값을 버리고 try/catch만 했고,
//    함수가 없어도 그냥 지나갔다. 그래서 폐기가 거절돼도 DB에
//    `revoked=true`를 적고 `ok:true`를 답했다 — 화면은 「다른 기기에서 모두
//    로그아웃 처리되었습니다」를 띄우고, **살아 있는 세션이 목록에서
//    사라진다**(GET은 revoked=false만 본다). 도난 기기를 끊으려던 사용자가
//    끊겼다고 믿는다.
//
//    → `{ error: null }`을 받은 것만 폐기로 친다. 그 밖은 전부 미확인이다.
//      원문 오류는 응답에 싣지 않는다(토큰·내부 사정이 섞일 수 있다).

export interface RevokeOthersVerdict {
  revoked: boolean;
  /** 폐기를 확인하지 못한 이유. 확인됐으면 null */
  reason: string | null;
}

/** 다른 세션 폐기가 **확인됐는가** — 확인 못 한 것을 폐기로 적지 않는다 */
export function revokeOthersVerdict(
  r: { available: boolean; threw: boolean; result: unknown },
): RevokeOthersVerdict {
  const fail = (why: string): RevokeOthersVerdict => ({
    revoked: false,
    reason: `다른 기기의 로그인을 끊었는지 확인하지 못했습니다 — ${why}. `
      + '다른 기기는 아직 로그인돼 있을 수 있습니다. 잠시 후 다시 시도하거나 비밀번호를 바꿔 주세요.',
  });
  if (!r.available) return fail('로그아웃 기능을 쓸 수 없습니다');
  if (r.threw) return fail('로그아웃 요청이 실패했습니다');
  const res = r.result as { error?: unknown } | null | undefined;
  if (res == null || typeof res !== 'object' || !('error' in res)) {
    return fail('로그아웃 응답을 읽지 못했습니다');
  }
  if (res.error != null) return fail('로그아웃 요청이 거절됐습니다');
  return { revoked: true, reason: null };
}
