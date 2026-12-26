// 자산 기록기(`/api/wallets/snapshot`)가 **누구를** 도는가 — 판정은 여기 한 곳.
//
// 워커는 `userId` 없이 부른다. 예전에는 목록이 `exchange_connections` 하나에서만
// 왔고, 모의 계좌는 거래소 연결이 없으므로 **모의투자만 하는 사용자는 한 번도
// 찍히지 않았다** — MOCK 자산곡선이 비고, `/api/paper/account`의 「오늘 손익」
// 기준점(그날 첫 MOCK 스냅샷)도 영원히 생기지 않았다.
//
// 두 목록을 합친다. **환경은 섞지 않는다** — 여기서 정하는 것은 "누구를 볼지"
// 뿐이고, 무엇을 찍을지는 라우트가 환경별로 따로 정한다.
//
// 못 읽은 것을 「없음」으로 적지 않는다:
//   · 거래소 연결 목록 실패 → 전체 실패(예전과 같다).
//   · 모의 계좌 목록 실패 → 연결 사용자는 그대로 돌고, `paperError`로 남긴다.
//     라우트가 그것을 실패로 세어 `ok:false`가 된다 — 모의 쪽 실패가 실전 기록을
//     막지도, 조용히 사라지지도 않는다.

// 이 저장소의 tsconfig는 strictNullChecks가 꺼져 있어 `ok` 리터럴로 좁혀지지
// 않는다. 그래서 합집합이 아니라 한 모양으로 둔다 — `ok:false`면 `error`가 있다.
export type SnapshotUsers = {
  ok: boolean;
  userIds: string[];
  paperError: string | null;
  error: string | null;
};

function idsOf(data: unknown): string[] {
  const out: string[] = [];
  for (const r of data as any[]) {
    const id = r?.user_id;
    // `String(null)`은 "null"이다 — 그런 사용자는 없다.
    if (typeof id === 'string' && id.length > 0) out.push(id);
  }
  return out;
}

export async function snapshotUserIds(sb: any): Promise<SnapshotUsers> {
  const { data, error } = await sb.from('exchange_connections')
    .select('user_id').eq('is_active', true);
  if (error) return { ok: false, userIds: [], paperError: null, error: String(error.message ?? error) };
  if (!Array.isArray(data)) return { ok: false, userIds: [], paperError: null, error: 'connection_list_unreadable' };

  const ids = new Set(idsOf(data));

  let paperError: string | null = null;
  try {
    const { data: pa, error: pe } = await sb.from('paper_accounts').select('user_id');
    if (pe) paperError = String(pe.message ?? pe);
    else if (!Array.isArray(pa)) paperError = 'paper_account_list_unreadable';
    else for (const id of idsOf(pa)) ids.add(id);
  } catch (e: any) {
    paperError = String(e?.message || e);
  }

  return { ok: true, userIds: Array.from(ids), paperError, error: null };
}
