// 문의 대화 창 — 사용자 화면과 지원팀 화면이 **같은 함수**로 읽는다.
//
// 예전에는 두 경로가 각자 읽었다. 지원팀 경로는 최근 200건을 읽었고
// (내림차순 → 뒤집기), 사용자 경로는 오래된 200건을 읽었다(오름차순).
// 대화가 200건을 넘으면 사용자는 **새 답장을 영영 보지 못했다** — 지원팀
// 답장도, 자기가 방금 보낸 답장도. 같은 판단이 두 곳에 있으면 언젠가 갈린다.
//
// 내부 메모는 여기서 고르지 않는다(`internal=false`). DB 정책이 두 번째 겹이다.

/** 한 번에 보여 주는 대화 줄 수. 넘으면 **오래된 쪽**을 덜어 낸다 */
export const THREAD_MESSAGE_LIMIT = 200;

export type ThreadRead =
  | { ok: true; messages: any[]; limit: number }
  | { ok: false };

/** 최근 `THREAD_MESSAGE_LIMIT`건을 시간 순서(오래된 것 → 최근)로 돌려준다 */
export async function readPublicThread(sb: any, reportId: string): Promise<ThreadRead> {
  const r = await sb.from('feedback_comments').select('id,author,body,created_at')
    .eq('report_id', reportId).eq('internal', false)
    .order('created_at', { ascending: false }).limit(THREAD_MESSAGE_LIMIT);
  // 못 읽은 것을 "대화 없음"으로 적지 않는다.
  if (r.error || !Array.isArray(r.data)) return { ok: false };
  return { ok: true, messages: [...r.data].reverse(), limit: THREAD_MESSAGE_LIMIT };
}
