// src/lib/strategies/syncPlan.ts
//
// **내가 틀렸던 것부터 적는다.**
//
// 앞서 `dataLocation.ts`에 "전략은 브라우저 안에만 있다, 크론을 붙여도
// 읽을 것이 없다"고 적었다. 그건 사실이 아니었다. 확인해 보니:
//
//   supabase/migrations/005_user_strategies.sql   표가 이미 있다
//   src/app/api/strategies/sync/route.ts          pull/push/delete 라우트가 있다
//   src/lib/strategies/sync.ts                    클라이언트 쪽도 있다
//   StrategyBuilderPage.tsx                       실제로 부르고 있다
//
// **전략은 서버에 미러링되고 있었다.** 서버는 읽을 수 있다. 못 읽는 게
// 아니라, 읽는 실행기가 없는 것이다 — 저장 위치 문제가 아니라 실행기
// 문제였다. 고칠 곳이 다르다.
//
// 그러면 이 파일은 왜 있는가
// ──────────────────────────
// 미러링 방식에 남은 구멍 때문이다. 지금 `pullStrategies`는 이렇다:
//
//   if (!l || r.updatedAt > l.updatedAt) saveStrategy(r);   // 최신 것이 이긴다
//
// 지우지는 않으니 최악은 피한다. 하지만:
//
//   **양쪽이 다 바뀌면 진 쪽이 조용히 사라진다.** 휴대폰에서 손절을
//   2%로 바꾸고 PC에서 익절을 3%로 바꿨다면, 최신 것 하나만 남는
//   순간 다른 하나는 흔적도 없다. 사용자는 자기가 바꾼 게 안 먹혔다고만
//   알고, 왜인지는 모른다.
//
//   **pull이 실패해도 화면은 조용하다.** `syncStatus`가 'idle'로
//   돌아갈 뿐이라, 사용자는 이 브라우저의 목록이 전부인 줄 안다.
//   없다고 새로 만들면 나중에 같은 전략이 둘이 되고, 둘 다 켜지면
//   같은 신호에 주문이 두 번 나간다.
//
// 그래서 이 파일의 규칙
// ─────────────────────
//   · **없는 것을 지운 것으로 읽지 않는다.** 한쪽에만 있으면 '추가'다
//   · **못 읽었으면 아무것도 쓰지 않고, 빈 목록도 그리지 않는다**
//   · **양쪽이 다 바뀌었으면 고르지 않고 물어본다**

import type { UserStrategy } from './types';

/**
 * `fromRow` 가 돌려주는 모양.
 *
 * `UserStrategy` 를 넓히지 않는다 — 그 타입은 점유된 파일들이 함께
 * 읽는다. 여기서만 쓰는 두 깃발을 더해, **0 이 사실인지 자리인지**를
 * 같은 파일 안의 판정이 구분할 수 있게 한다.
 */
export type StrategyWithTimeRead = UserStrategy & {
  /** `updatedAt` 을 실제로 읽었는가. `false` 면 그 숫자는 자리다 */
  updatedAtReadable?: boolean;
  /** `createdAt` 을 실제로 읽었는가 */
  createdAtReadable?: boolean;
};

/** 한 항목을 어떻게 할 것인가 */
export type SyncAction =
  /** 브라우저 것을 서버에 올린다 */
  | 'UPLOAD'
  /** 서버 것을 브라우저로 내린다 */
  | 'DOWNLOAD'
  /** 양쪽이 다 바뀌었다. **자동으로 고르지 않는다** */
  | 'CONFLICT'
  /** 같다 */
  | 'IN_SYNC';

export interface SyncItem {
  id: string;
  name: string;
  action: SyncAction;
  localUpdatedAt: number | null;
  remoteUpdatedAt: number | null;
  reason: string;
}

export interface SyncPlan {
  ok: boolean;
  /** 읽기 실패 등으로 아예 막혔는가 */
  blocked: boolean;
  uploads: SyncItem[];
  downloads: SyncItem[];
  conflicts: SyncItem[];
  inSync: SyncItem[];
  /**
   * 지울 것.
   *
   * **언제나 비어 있다.** 한쪽에 없다는 것은 지웠다는 뜻이 아니다 —
   * 새 기기이거나, 아직 안 내려받았거나, 조회가 덜 됐을 수도 있다.
   * 삭제는 사용자가 삭제 버튼을 눌렀을 때만 일어난다.
   */
  deletions: SyncItem[];
  summary: string;
  reason: string;
}

function ms(v: any): number | null {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

/**
 * 내용이 같은가.
 *
 * 시각은 뺀다 — 저장만 다시 눌러도 `updatedAt`은 바뀌는데 그게 변경은
 * 아니다. 시각으로만 비교하면 안 바뀐 것이 계속 충돌로 뜬다.
 */
export function fingerprintOf(s: any): string {
  if (!s || typeof s !== 'object') return '';
  const { updatedAt, createdAt, updated_at, created_at, ...rest } = s as any;
  try {
    const keys = Object.keys(rest).sort();
    return JSON.stringify(keys.map(k => [k, (rest as any)[k]]));
  } catch { return ''; }
}

export interface SyncInput {
  local: UserStrategy[] | null | undefined;
  remote: any[] | null | undefined;
  /**
   * 서버를 읽는 데 성공했는가.
   *
   * **`false`와 `null`은 다르다.** false는 "서버가 못 읽겠다고 답했다",
   * null은 "로그인을 안 했거나 물어보지도 못했다"다. 둘을 뭉개면
   * 로그아웃 상태를 조회 실패로 오해한다.
   */
  remoteReadOk: boolean | null;
  /**
   * 마지막으로 성공한 동기화 시각.
   *
   * 이걸 알면 "한쪽만 바뀌었다"를 판정할 수 있다. 모르면 양쪽이 다르다는
   * 사실만 남으므로 **충돌로 본다** — 모르는 채로 한쪽을 고르면 다른
   * 쪽의 변경이 조용히 없어진다.
   */
  lastSyncAtMs?: number | null;
}

/**
 * 무엇을 올리고 무엇을 내릴 것인가.
 *
 * **아무것도 지우지 않는다.**
 */
export function syncPlan(input: SyncInput | null | undefined): SyncPlan {
  const empty = {
    uploads: [] as SyncItem[], downloads: [] as SyncItem[],
    conflicts: [] as SyncItem[], inSync: [] as SyncItem[], deletions: [] as SyncItem[],
  };
  const i = input ?? ({} as SyncInput);

  if (i.remoteReadOk !== true) {
    return { ...empty, ok: false, blocked: true,
      summary: '동기화하지 않았습니다',
      reason: i.remoteReadOk === null
        ? '서버를 읽었는지조차 확인하지 못했습니다 — 상태를 모르는 채로 올리면'
          + ' 갱신인지 새로 만드는 건지도 모릅니다'
        : '서버에서 전략 목록을 읽지 못했습니다 — 여기서 올리면 서버에 이미 있는'
          + ' 전략과 중복되거나 덮어씁니다. 읽기가 될 때까지 아무것도 쓰지 않습니다' };
  }

  const local = Array.isArray(i.local) ? i.local : [];
  const remote = Array.isArray(i.remote) ? i.remote : [];
  const lastSync = ms(i.lastSyncAtMs);

  const byId = new Map<string, { l?: any; r?: any }>();
  for (const s of local) {
    const id = String(s?.id ?? '');
    if (!id) continue;
    byId.set(id, { ...(byId.get(id) || {}), l: s });
  }
  for (const s of remote) {
    const id = String(s?.id ?? '');
    if (!id) continue;
    byId.set(id, { ...(byId.get(id) || {}), r: s });
  }

  const out = { ...empty };

  for (const [id, pair] of byId) {
    const l = pair.l, r = pair.r;
    // ★ **자리로 넣은 0 을 시각으로 읽지 않는다.** `fromRow` 는 못 읽은
    //   시각을 `0` 으로 두고 `updatedAtReadable: false` 를 같이 남긴다
    //   (칸의 타입이 `number` 라서 모양을 못 바꾼다). 그 깃발을 여기서
    //   보지 않으면 `ms(0)` 이 `0` 이라는 **사실**로 통과해서,
    //   "마지막 동기화 이후 바뀐 적 없음"으로 읽히고 한쪽이 조용히 이긴다.
    //   `listVerdict` 는 이 깃발을 이미 본다 — 판정기도 봐야 한다.
    const lt = updatedAtUnreadable(l) ? null : ms(l?.updatedAt ?? l?.updated_at);
    const rt = updatedAtUnreadable(r) ? null : ms(r?.updatedAt ?? r?.updated_at);
    const name = String(l?.name ?? r?.name ?? id);
    const base = { id, name, localUpdatedAt: lt, remoteUpdatedAt: rt };

    // 한쪽에만 있다 — **추가이지 삭제가 아니다.**
    if (l && !r) {
      out.uploads.push({ ...base, action: 'UPLOAD',
        reason: '서버에 없는 전략입니다 — 올립니다' });
      continue;
    }
    if (!l && r) {
      out.downloads.push({ ...base, action: 'DOWNLOAD',
        reason: '이 브라우저에 없는 전략입니다 — 내려받습니다.'
          + ' 여기 없다고 지워진 것이 아닙니다' });
      continue;
    }

    if (fingerprintOf(l) === fingerprintOf(r)) {
      out.inSync.push({ ...base, action: 'IN_SYNC', reason: '' });
      continue;
    }

    // 내용이 다르다. 누가 바뀌었는가.
    if (lastSync === null || lt === null || rt === null) {
      out.conflicts.push({ ...base, action: 'CONFLICT',
        reason: '양쪽 내용이 다른데 어느 쪽이 언제 바뀌었는지 확인하지 못했습니다 —'
          + ' 한쪽을 고르면 다른 쪽 변경이 흔적 없이 사라집니다' });
      continue;
    }

    const localChanged = lt > lastSync;
    const remoteChanged = rt > lastSync;

    if (localChanged && remoteChanged) {
      out.conflicts.push({ ...base, action: 'CONFLICT',
        reason: '마지막 동기화 이후 양쪽에서 모두 바뀌었습니다 —'
          + ' 최신 것만 남기면 다른 쪽 변경이 조용히 없어집니다' });
    } else if (localChanged) {
      out.uploads.push({ ...base, action: 'UPLOAD', reason: '이 브라우저에서만 바뀌었습니다' });
    } else if (remoteChanged) {
      out.downloads.push({ ...base, action: 'DOWNLOAD', reason: '서버에서만 바뀌었습니다' });
    } else {
      // 둘 다 마지막 동기화보다 오래됐는데 내용이 다르다. 설명이 안 된다.
      out.conflicts.push({ ...base, action: 'CONFLICT',
        reason: '내용은 다른데 양쪽 다 마지막 동기화 이후 바뀐 적이 없습니다 —'
          + ' 어딘가에서 기록이 어긋났습니다. 자동으로 고르지 않습니다' });
    }
  }

  const parts: string[] = [];
  if (out.uploads.length) parts.push(`올림 ${out.uploads.length}`);
  if (out.downloads.length) parts.push(`내림 ${out.downloads.length}`);
  if (out.conflicts.length) parts.push(`충돌 ${out.conflicts.length}`);

  return {
    ...out,
    ok: true, blocked: false,
    summary: parts.length ? parts.join(' · ') : '이미 같습니다',
    reason: out.conflicts.length
      ? `충돌 ${out.conflicts.length}건은 자동으로 고르지 않습니다 — 어느 쪽을 남길지 직접 정하세요`
      : '',
  };
}

// ── 화면이 무엇을 그릴 것인가 ─────────────────────────────

export interface ListVerdict {
  strategies: UserStrategy[];
  /** 이 목록이 완전한가 */
  complete: boolean;
  /** 어디서 온 목록인가 */
  source: 'SERVER' | 'BROWSER' | 'MERGED' | 'NONE';
  warning: string;
}

/**
 * 전략 목록 화면에 무엇을 그릴 것인가.
 *
 * **서버를 못 읽었을 때 아무 말 없이 로컬 목록만 그리지 않는다.**
 * 사용자는 그게 전부인 줄 알고, 없는 전략을 새로 만든다 — 그 사이
 * 서버에는 원본이 멀쩡히 있고, 이제 같은 전략이 둘이 된다.
 * 그리고 둘 다 켜지면 같은 신호에 주문이 두 번 나간다.
 */
export function listVerdict(
  local: UserStrategy[] | null | undefined,
  remote: any[] | null | undefined,
  remoteReadOk: boolean | null,
): ListVerdict {
  const l = Array.isArray(local) ? local : [];

  if (remoteReadOk !== true) {
    return {
      strategies: l,
      complete: false,
      source: l.length ? 'BROWSER' : 'NONE',
      warning: l.length
        ? '서버 목록을 읽지 못해 이 브라우저에 저장된 것만 보여 줍니다 —'
          + ' 다른 기기에서 만든 전략은 여기 없을 수 있습니다.'
          + ' 없다고 새로 만들면 나중에 같은 전략이 둘이 됩니다'
        : '서버 목록을 읽지 못했습니다 — 전략이 없다는 뜻이 아닙니다.'
          + ' 여기서 새로 만들면 나중에 중복될 수 있습니다',
    };
  }

  const r = Array.isArray(remote) ? remote : [];
  const seen = new Set(r.map(s => String(s?.id ?? '')));
  const localOnly = l.filter(s => !seen.has(String(s?.id ?? '')));
  const all = [...(r as UserStrategy[]), ...localOnly];
  // ★ **시각을 못 읽은 줄은 최신순에 끼우지 않는다.** 끼우면 0 때문에
  //   "가장 옛날" 이라는 **하지 않은 주장**을 하게 된다. 읽은 것만
  //   정렬하고, 못 읽은 것은 뒤에 모아 **몇 개인지 화면에 말한다.**
  const undated = all.filter(updatedAtUnreadable);
  const merged = [
    ...all.filter(s => !updatedAtUnreadable(s))
      .sort((a: any, b: any) => (ms(b?.updatedAt ?? b?.updated_at) ?? 0) - (ms(a?.updatedAt ?? a?.updated_at) ?? 0)),
    ...undated,
  ];

  const timeNote = undated.length > 0
    ? `수정 시각을 읽지 못한 전략 ${undated.length}개가 있습니다 —`
      + ' 최신순에서 빼 두었습니다. 이 전략은 동기화에서 다른 기기의 수정에'
      + ' 밀릴 수 있습니다'
    : '';

  if (localOnly.length > 0) {
    const local = `아직 서버에 올라가지 않은 전략 ${localOnly.length}개가 있습니다 —`
      + ' 이 브라우저에만 있어 기기를 바꾸면 보이지 않습니다';
    return { strategies: merged, complete: true, source: 'MERGED',
      warning: timeNote ? `${local}. ${timeNote}` : local };
  }
  return { strategies: merged, complete: true, source: 'SERVER', warning: timeNote };
}

/**
 * 서버 행을 화면이 쓰는 모양으로.
 *
 * **모르는 칸을 그럴듯한 기본값으로 채우지 않는다** — `enabled`를
 * 'true' 문자열이나 1로도 켜짐으로 읽으면 사용자가 안 켠 전략이 돈다.
 */
export function fromRow(row: any): UserStrategy | null {
  if (!row || typeof row !== 'object') return null;
  const id = String(row.id ?? '');
  if (!id) return null;
  const upd = ms(row.updatedAt ?? row.updated_at);
  const crt = ms(row.createdAt ?? row.created_at);
  return {
    ...row,
    id,
    name: String(row.name ?? ''),
    enabled: row.enabled === true,
    // ★ **이 0 은 사실이 아니라 자리다.** 아래 두 깃발이 그것을 말한다.
    //
    //   이 칸의 타입이 `number` 이고 `sync.ts`·`store.ts`·
    //   `api/strategies/sync/route.ts` 가 그렇게 읽으므로 모양은 바꾸지
    //   않는다. 대신 **읽었는지 여부를 따로 남겨** 판정이 0 을 최신순의
    //   사실로 쓰지 않게 한다 (`listVerdict` 가 그 깃발을 본다).
    updatedAt: upd ?? 0,
    createdAt: crt ?? 0,
    updatedAtReadable: upd !== null,
    createdAtReadable: crt !== null,
  } as StrategyWithTimeRead;
}

/**
 * 수정 시각을 **읽지 못한** 줄인가.
 *
 * 2026-12-05 실측 — 이 판정이 없을 때 `fromRow` 가 돌려준 값:
 *
 *   updated_at: undefined · null · '' · '  ' · 'not-a-date' · '2026-13-45'
 *               · true · {} · [] · NaN · Infinity   → **전부 `updatedAt: 0`**
 *
 * 그 0 이 세 곳으로 흘렀다:
 *
 *  1. `listVerdict` 의 최신순 정렬 → **가장 옛날**로 맨 뒤에 놓이고
 *     `warning` 은 빈 문자열이었다. 화면은 아무 말도 하지 않았다
 *  2. `sync.ts:52` 의 `r.updatedAt > l.updatedAt` → **항상 false** →
 *     다른 기기에서 고친 원격 전략이 **흔적 없이 밀린다.** 이 파일의
 *     시험 머리글이 적어 둔 "진 쪽의 변경은 흔적도 없이 사라진다" 가
 *     바로 이것이다
 *  3. `api/strategies/sync/route.ts:54` 의
 *     `new Date(s.updatedAt).toISOString()` → **`1970-01-01T00:00:00.000Z`
 *     가 DB 에 다시 쓰인다.** 한 번 그렇게 적히면 그 전략은 이후 모든
 *     충돌에서 진다
 *
 * `fromRow` 주석이 "모르는 칸을 그럴듯한 기본값으로 채우지 않는다"고
 * 적어 둔 바로 아래 줄에서 시각을 0 으로 채우고 있었다.
 *
 * ★ `fromRow` 를 거치지 않은 줄(브라우저 저장소 등)도 본다 — 깃발이
 *   없으면 원래 값을 직접 읽어 판단한다. 멀쩡한 로컬 전략은
 *   `Date.now()` 로 저장되므로 여기에 걸리지 않는다.
 */
export function updatedAtUnreadable(s: any): boolean {
  if (s?.updatedAtReadable === false) return true;
  return ms(s?.updatedAt ?? s?.updated_at) === null;
}

// ── 서버 줄 ↔ 브라우저 전략 (정본 하나) ───────────────────

/**
 * `ms` 가 읽은 밀리초를 DB 에 적을 수 있는 문자열로.
 *
 * **`new Date(t).toISOString()` 은 범위를 벗어나면 던진다.** `ms` 는
 * 유한하기만 하면 통과시키므로 `1e300` 이 여기까지 온다. 실측:
 *
 *   8.64e15     → '+275760-09-13T00:00:00.000Z'
 *   8.64e15 + 1 → **RangeError**
 *   1e300       → **RangeError**
 *
 * 던지면 그 줄 하나 때문에 **batch 전체가 500** 이 된다. 그래서 던지지
 * 않고 `null` 로 답한다 — 부르는 쪽이 "못 적는다"를 보고 거절한다.
 */
function isoOf(t: number | null): string | null {
  if (t === null || !Number.isFinite(t) || Math.abs(t) > 8.64e15) return null;
  try { return new Date(t).toISOString(); } catch { return null; }
}

/**
 * 서버 줄 하나를 **동기화 라우트가 돌려주는 모양**으로.
 *
 * ★ **왜 이 함수가 여기 있는가 — 같은 판정이 두 곳에 있었다.**
 *
 * `api/strategies/sync/route.ts` 가 제 사본 `rowToStrategy` 를 들고 있었고,
 * 그 사본만 시각을 이렇게 읽었다:
 *
 *     updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
 *
 * 2026-12-09 실측 (라우트 모듈을 그대로 돌린 값):
 *
 *   updated_at: undefined · null · '' · NaN  → **updatedAt = 지금**
 *   updated_at: true                         → updatedAt = 1
 *   updated_at: '   ' · 'not-a-date' · '2026-13-45' · {} · [] · Infinity
 *                                            → updatedAt = NaN → JSON 으로 **null**
 *   그리고 `updatedAtReadable` 깃발은 **11/11 전부 없었다**
 *
 * 첫 줄이 가장 비싸다. **"지금"은 언제나 마지막 동기화보다 뒤이므로**
 * `syncPlan` 이 그 줄을 `remoteChanged` 로 읽고 `DOWNLOAD` 를 고른다 —
 * 시각을 못 읽은 서버 줄이 **이 브라우저의 수정을 조용히 덮는다.**
 * 충돌로도 안 뜬다. 그리고 깃발이 없으니 `updatedAtUnreadable` 도
 * 못 잡아서 `listVerdict` 의 "수정 시각을 읽지 못한 전략 N개" 경고가
 * 뜨지 않는다.
 *
 * 그래서 사본을 고치지 않고 **없앤다.** 판정은 `fromRow` 하나다.
 */
export function rowToStrategy(row: any): StrategyWithTimeRead | null {
  const canon = fromRow(row);
  if (!canon) return null;
  const r = row as Record<string, any>;
  return {
    ...canon,
    id: canon.id,
    name: canon.name,
    asset: String(r.asset ?? ''),
    market: r.market || 'crypto',
    timeframe: r.timeframe || '1h',
    mode: r.mode || 'paper',
    action: r.action || 'buy',
    conditions: Array.isArray(r.conditions) ? r.conditions : [],
    order: r.order_spec || { type: 'market', amount: 0, currency: 'KRW' },
    risk: r.risk || { takeProfitPct: 0, stopLossPct: 0 },
    enabled: canon.enabled,
    source: r.source || 'manual',
    prompt: r.prompt || undefined,
    // 시각·깃발은 `fromRow` 가 정한 것을 그대로 쓴다
  } as StrategyWithTimeRead;
}

/**
 * 브라우저 전략 하나를 **DB 줄 모양**으로.
 *
 * ★ **못 읽은 시각으로는 줄을 만들지 않는다.** 라우트의 사본은 이랬다:
 *
 *     updated_at: new Date(s.updatedAt).toISOString()
 *
 * 2026-12-09 실측 (라우트 모듈을 그대로 돌린 값):
 *
 *   updatedAt: undefined · 'not-a-date' · {} · NaN → **RangeError 로 던진다.**
 *     `push` 는 try 로 감싸지 않아서, 전략 **하나** 때문에 최대 50개
 *     batch 전체가 설명 없는 500 이 된다
 *   updatedAt: null → **'1970-01-01T00:00:00.000Z' 가 DB 에 적힌다.**
 *     한 번 그렇게 적히면 그 전략은 이후 **모든 충돌에서 진다**
 *
 * 둘 다 "모르는 것을 그럴듯한 값으로 적는" 쪽이다. 여기서는 **적지 않고
 * 이유를 돌려준다** — 조용히 빼면 사용자는 저장된 줄 안다.
 */
export function toRow(s: any, uid: string): { row: Record<string, unknown> } | { bad: string } {
  if (!s || typeof s !== 'object' || Array.isArray(s)) {
    return { bad: '전략의 모양이 올바르지 않습니다' };
  }
  const id = String(s.id ?? '');
  if (!id) return { bad: 'id 가 없는 전략이 있습니다' };
  const who = String(s.name ?? id);

  const createdAt = isoOf(ms(s.createdAt ?? s.created_at));
  const updatedAt = isoOf(ms(s.updatedAt ?? s.updated_at));
  if (createdAt === null || updatedAt === null) {
    const which = [createdAt === null ? '생성' : null, updatedAt === null ? '수정' : null]
      .filter(Boolean).join('·');
    return { bad: `'${who}' 의 ${which} 시각을 읽지 못했습니다` };
  }

  return {
    row: {
      id,
      user_id: uid,
      name: s.name,
      asset: s.asset,
      market: s.market,
      timeframe: s.timeframe,
      mode: s.mode,
      action: s.action,
      conditions: s.conditions,
      order_spec: s.order,
      risk: s.risk,
      // ★ 읽기와 달리 **쓰기는 느슨한 쪽을 그대로 둔다.** `fromRow` 가
      //   `=== true` 인 것은 "안 켠 전략이 돌면 안 된다"는 쪽이고, 여기서
      //   `=== true` 로 조이면 `'true'`·`1` 로 저장된 켜진 봇을 DB 에
      //   **false 로 적어 꺼 버린다.** 사용자가 켠 것을 내가 끄지 않는다.
      enabled: !!s.enabled,
      source: s.source || 'manual',
      prompt: s.prompt || null,
      created_at: createdAt,
      updated_at: updatedAt,
    },
  };
}
