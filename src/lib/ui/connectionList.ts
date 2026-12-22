// src/lib/ui/connectionList.ts
//
// **못 읽은 연결 목록을 「연결 0개」로 적지 않는다.**
//
// `/api/exchange?action=list`는 DB 조회가 실패하면 HTTP 500과 함께
// `connections: []`를 돌려준다. 화면이 `r.ok`를 보지 않고 `connections`만
// 집으면 그 빈 배열이 「연결된 거래소가 없습니다 · API 키를 연결하세요」가
// 된다 — 연결은 그대로 있는데 사용자는 키가 지워진 줄 알고 같은 키를 한 번
// 더 등록한다.
//
// 그래서 응답을 셋으로만 나눈다:
//   · READY       — 정상 응답이고 목록이 배열이다. 빈 배열은 진짜 「없음」이다.
//   · UNREADABLE  — HTTP 실패 · 응답 없음 · 목록이 아닌 본문. 목록을 내지
//                   않는다(`connections: null`). 빈 배열을 내면 받는 쪽이
//                   다시 「없음」으로 읽는다.
//
// 시험: `scripts/test-exchange-connection-list.mjs`

export type ConnectionListRead<T = unknown> =
  | { state: 'READY'; connections: T[]; reason: null }
  | { state: 'UNREADABLE'; connections: null; reason: string };

/** 화면에 싣는 서버 문구 상한. 긴 원문을 그대로 쏟지 않는다 */
const MAX_DETAIL = 120;

/**
 * @param res  `fetch` 응답의 `{ ok, status }`. 응답을 못 받았으면 null.
 * @param body `res.json()` 결과. 못 읽었으면 null.
 */
export function readConnectionList<T = unknown>(
  res: { ok: boolean; status: number } | null | undefined,
  body: unknown,
): ConnectionListRead<T> {
  const unreadable = (why: string): ConnectionListRead<T> => ({
    state: 'UNREADABLE', connections: null,
    reason: `연결 목록을 읽지 못했습니다 (${why}) — 연결이 없다는 뜻이 아닙니다`,
  });

  if (!res) return unreadable('응답 없음');

  const detail = body && typeof body === 'object' && typeof (body as any).error === 'string'
    ? String((body as any).error).slice(0, MAX_DETAIL)
    : '';

  if (!res.ok) {
    return unreadable(`HTTP ${Number(res.status) || '?'}${detail ? ` · ${detail}` : ''}`);
  }

  const list = body && typeof body === 'object' ? (body as any).connections : undefined;
  if (!Array.isArray(list)) return unreadable('목록이 아닌 응답');

  return { state: 'READY', connections: list as T[], reason: null };
}
