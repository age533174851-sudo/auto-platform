// src/lib/strategies/sync.ts
// 전략 클라우드 동기화 (Supabase) — best-effort
//
// 정책:
// - localStorage가 마스터 (오프라인 우선)
// - 로그인된 유저는 Supabase에 best-effort로 미러링
// - 실패해도 동작에 영향 X
// - 다른 기기에서 로그인 시 pullStrategies()로 가져와 병합

import type { UserStrategy } from './types';
import { listStrategies, saveStrategy } from './store';
// **판정은 여기서 새로 적지 않는다.** `syncPlan` 이 이미 그 판정을 하고
// 시험까지 붙어 있었는데(`runStrategySyncTests`), 이 파일이 그것을 **부르지
// 않았다** — `CLAUDE.md` "만들어 놓고 배선을 안 함".
import { syncPlan, updatedAtUnreadable, type SyncItem } from './syncPlan';

const PULLED_KEY  = 'tg_strategies_synced_at_v1';

/** 로그인 유저 토큰 가져오기 */
async function getAuthHeader(): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  try {
    // supabase-js client가 있다면 세션 토큰 사용
    const { getSupabaseClient } = await import('@/lib/supabase/client');
    const client = getSupabaseClient();
    if (!client) return null;
    const { data } = await client.auth.getSession();
    const token = data?.session?.access_token;
    return token ? `Bearer ${token}` : null;
  } catch { return null; }
}

export interface PullResult {
  ok: boolean;
  /** 실제로 내려받아 저장한 개수 */
  merged: number;
  /**
   * **자동으로 고르지 않은 것.** 마지막 동기화 이후 양쪽이 다 바뀌었거나,
   * 어느 쪽이 언제 바뀌었는지 확인하지 못한 전략이다. 비어 있지 않으면
   * 화면이 사용자에게 물어야 한다 — 비어 있는 것과 같게 그리면 예전과
   * 똑같이 **조용히 한쪽이 사라진 것처럼** 보인다.
   */
  conflicts: SyncItem[];
  /** 서버에 없거나 여기서만 바뀐 것 — 올릴 거리 (이 함수는 올리지 않는다) */
  uploadsPending: number;
  /** 사람이 읽을 요약 */
  summary?: string;
  error?: string;
}

/**
 * Supabase → 클라이언트.
 *
 * 예전에는 이랬다 (기준 SHA `dfaa917e`):
 *
 *     if (!l || r.updatedAt > l.updatedAt) { saveStrategy(r); merged++; }
 *
 * 최신 것 하나만 남는다. 그래서 **양쪽이 다 바뀌면 진 쪽이 흔적 없이
 * 사라졌다.** 실제로 돌려서 잰 값:
 *
 *   휴대폰에서 손절 2% (서버, T) · 이 브라우저에서 익절 3% (T+100)
 *     -> 결과 {"ok":true,"merged":0}  화면은 '동기화됨'
 *     -> 남은 손절 0% · 남은 익절 3%   손절 2% 는 사라졌다
 *
 *   같은 입력을 `syncPlan` 에 주면: conflicts 1 · "양쪽에서 모두
 *   바뀌었습니다 — 최신 것만 남기면 다른 쪽 변경이 조용히 없어집니다"
 *
 * 판정기는 이미 있었다. 이 함수가 안 불렀을 뿐이다.
 *
 * 이제 **내려받을 것만 내려받고, 충돌은 손대지 않고 돌려준다.**
 */
/**
 * `saveStrategy` 가 `null` 을 돌려준 **이유**.
 *
 * ★ **이 함수가 생긴 이유 — 내가 만든 회귀다.**
 *
 * 이 PR 의 앞 커밋에서 `store.writeAll` 이 성공 여부를 돌려주게 바뀌었고,
 * 그래서 `saveStrategy` 의 `null` 이 **두 가지**를 뜻하게 됐다:
 *
 *   ① 서버가 준 수정 시각을 읽을 수 없다 (`keepUpdatedAt` 가 거절)
 *   ② 이 브라우저에 **쓰지 못했다** (용량 초과·저장 차단)
 *
 * 그런데 여기 문구는 ①만 적고 있었다. 2026-12-09 실측 (`store.ts` 를 가짜
 * `localStorage` 로 직접 실행):
 *
 *   시각 NaN      → null · updatedAtUnreadable=true  → ① 이 맞다
 *   시각 'nope'   → null · updatedAtUnreadable=true  → ① 이 맞다
 *   시각 5000 + 쓰기 실패 → null · updatedAtUnreadable=**false**
 *                 → 그런데도 "서버가 준 수정 시각을 읽지 못했습니다" 라고
 *                   **서버 탓을 했다.** 확인하지 않은 원인을 적은 것이다
 *
 * 둘은 `updatedAtUnreadable` **정본**으로 정확히 갈린다(위 표). 사유 판정을
 * 한 곳에 두고 그것만 부른다 — 문구를 두 벌로 늘리지 않는다.
 */
export function downloadFailReason(row: unknown): string {
  return updatedAtUnreadable(row)
    ? '서버가 준 수정 시각을 읽지 못했습니다 — 지금 시각으로 지어내면'
      + ' 다른 기기의 진짜 변경을 이깁니다'
    : '이 브라우저에 저장하지 못했습니다 (저장 공간이 가득 찼거나 막혀 있습니다)'
      + ' — 내려받은 것으로 세지 않습니다';
}

export async function pullStrategies(): Promise<PullResult> {
  const none = { merged: 0, conflicts: [] as SyncItem[], uploadsPending: 0 };
  if (typeof window === 'undefined') return { ok: false, ...none };
  const auth = await getAuthHeader();
  if (!auth) return { ok: false, ...none, error: 'not_logged_in' };

  try {
    const r = await fetch('/api/strategies/sync?action=pull', {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return { ok: false, ...none, error: `status_${r.status}` };
    const d = await r.json();
    if (!d.synced) return { ok: false, ...none, error: d.reason || 'sync_disabled' };

    const remote: UserStrategy[] = Array.isArray(d.strategies) ? d.strategies : [];
    const local = listStrategies();

    // 마지막으로 성공한 동기화 시각. 이걸 알아야 "한쪽만 바뀌었다"를
    // 가릴 수 있다. 없으면 `syncPlan` 이 전부 충돌로 본다 — 모르는 채로
    // 한쪽을 고르지 않는 쪽이 맞다.
    let lastSyncAtMs: number | null = null;
    try {
      const raw = window.localStorage.getItem(PULLED_KEY);
      const n = raw == null ? NaN : Number(raw);
      lastSyncAtMs = Number.isFinite(n) ? n : null;
    } catch { lastSyncAtMs = null; }

    const plan = syncPlan({ local, remote, remoteReadOk: true, lastSyncAtMs });
    if (!plan.ok) return { ok: false, ...none, error: plan.reason || 'plan_blocked' };

    const remoteById = new Map(remote.map(x => [String(x?.id ?? ''), x]));
    let merged = 0;
    const unreadable: SyncItem[] = [];
    for (const item of plan.downloads) {
      const row = remoteById.get(item.id);
      if (!row) continue;
      // **서버가 적은 시각을 그대로 둔다.** 지금으로 다시 찍으면 다음
      // 기기에서 비교가 뒤집힌다.
      if (saveStrategy(row, { keepUpdatedAt: true }) != null) { merged++; continue; }
      // 저장이 안 됐다. **내려받은 것으로 세지 않고, 왜인지도 지어내지 않는다.**
      unreadable.push({ ...item, action: 'CONFLICT', reason: downloadFailReason(row) });
    }

    const conflicts = [...plan.conflicts, ...unreadable];

    // **충돌이 남아 있으면 동기화 시각을 올리지 않는다.** 올리면 다음
    // pull 이 "한쪽만 바뀌었다"로 잘못 판정해서 그 충돌을 조용히 해소한다.
    if (conflicts.length === 0) {
      try { window.localStorage.setItem(PULLED_KEY, String(Date.now())); } catch {}
    }

    return { ok: true, merged, conflicts, uploadsPending: plan.uploads.length,
      summary: plan.summary };
  } catch (e) {
    return { ok: false, ...none, error: e instanceof Error ? e.message : 'unknown' };
  }
}

/** 클라이언트 → Supabase (저장/수정/토글 후 호출) */
export async function pushStrategies(strategies?: UserStrategy[]): Promise<{ ok: boolean; error?: string }> {
  if (typeof window === 'undefined') return { ok: false };
  const auth = await getAuthHeader();
  if (!auth) return { ok: false, error: 'not_logged_in' };

  const list = strategies ?? listStrategies();
  if (list.length === 0) return { ok: true };
  if (list.length > 50) {
    return { ok: false, error: 'too_many_strategies' };
  }

  try {
    const r = await fetch('/api/strategies/sync', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Authorization: auth },
      body: JSON.stringify({ action: 'push', strategies: list }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      return { ok: false, error: d.error || `status_${r.status}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'unknown' };
  }
}

/** 단일 전략 삭제 — Supabase에서도 제거 */
export async function deleteStrategyCloud(id: string): Promise<{ ok: boolean; error?: string }> {
  if (typeof window === 'undefined') return { ok: false };
  const auth = await getAuthHeader();
  if (!auth) return { ok: false, error: 'not_logged_in' };

  try {
    const r = await fetch('/api/strategies/sync', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Authorization: auth },
      body: JSON.stringify({ action: 'delete', id }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      return { ok: false, error: d.error || `status_${r.status}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'unknown' };
  }
}

/** 마지막 동기화 시각 */
export function getLastSyncedAt(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(PULLED_KEY);
    return raw ? parseInt(raw, 10) : 0;
  } catch { return 0; }
}
