// src/lib/ui/watchlistStore.ts
//
// 관심종목(`tg_watchlist_v2`)을 **쓰는 곳은 여기 하나다.**
//
// 예전에는 두 화면이 같은 키를 각자 썼다.
//
//   · `WatchlistPage` — 처음 뜰 때 한 번 읽은 목록을 **상태로 들고**,
//     추가·제거 때 그 상태를 통째로 다시 저장했다.
//   · `AssetDetailModal` — ★ 버튼이 저장소를 읽고 고쳐 저장했다.
//
// 관심종목 화면에서 주식·ETF·원자재를 누르면 이 모달이 뜬다(코인은 전체
// 화면 상세로 간다 — `detailTargetOf`). 모달에서 ★를 눌러 넣거나 빼도
// 화면은 그 사실을 모른 채 옛 목록을 그리고, **다음 추가·제거가 옛 목록을
// 통째로 다시 써서 모달이 한 일을 지웠다.** 사용자는 뺀 종목이 되살아나고
// 넣은 종목이 사라지는 것을 본다. 「경로가 둘인데 한쪽만 고침」의 모양이다.
//
// 그래서 두 가지를 한 곳에 둔다.
//
//   ① 고칠 때는 **언제나 저장소의 지금 값에서 출발한다**(`updateWatchlist`).
//      화면이 들고 있는 사본을 저장하지 않는다.
//   ② 고친 뒤에는 **알린다**(`WATCHLIST_CHANGED`). 같은 탭의 다른 화면이
//      다시 읽는다. 다른 탭은 브라우저의 `storage` 사건으로 안다.
//
// 같은 종목인지는 `watchKey` 하나로 판단한다 — 화면은 `id`로, 모달은
// `id || sym`으로 봤다. 판정이 둘이면 한쪽이 「이미 있음」이라 하고
// 다른 쪽이 「없음」이라 한다.

export const WATCHLIST_KEY = 'tg_watchlist_v2';
/** 같은 탭 안에서 관심종목이 바뀌었다는 알림 */
export const WATCHLIST_CHANGED = 'tg-watchlist-changed';
/** 모달이 예전부터 지키던 상한. 화면 쪽 추가는 예전처럼 자르지 않는다 */
export const WATCHLIST_MAX = 100;

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

function storage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch { return null; }
}

/** 같은 종목인지 가르는 열쇠. 모르면 null — 빈 열쇠끼리 같다고 하지 않는다 */
export function watchKey(item: any): string | null {
  // 모달이 쓰던 `id || sym`과 같은 순서다 — 빈 id면 sym으로 넘어간다.
  for (const k of [item?.id, item?.sym]) {
    if (k == null) continue;
    const s = String(k).trim();
    if (s !== '') return s;
  }
  return null;
}

export function readWatchlist(): any[] {
  const st = storage();
  if (!st) return [];
  try {
    const v = JSON.parse(st.getItem(WATCHLIST_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

function writeWatchlist(list: any[]): void {
  const st = storage();
  if (!st) return;
  try { st.setItem(WATCHLIST_KEY, JSON.stringify(list)); } catch { return; }
  try { window.dispatchEvent(new Event(WATCHLIST_CHANGED)); } catch { /* 알림 실패는 저장을 되돌리지 않는다 */ }
}

/**
 * **지금 저장된 목록에서 출발해** 고치고 저장한다. 화면이 들고 있는
 * 사본을 넘기지 않는다 — 그것이 다른 화면의 변경을 지우던 길이다.
 */
export function updateWatchlist(fn: (current: any[]) => any[]): any[] {
  const next = fn(readWatchlist());
  writeWatchlist(next);
  return next;
}

export function isWatched(list: any[], key: string | null): boolean {
  if (key == null) return false;
  return list.some((w) => watchKey(w) === key);
}

/**
 * 없으면 맨 앞에 넣는다. 이미 있으면 그대로 둔다. `max`를 주면 그 길이로
 * 자른다(모달의 예전 동작). 주지 않으면 자르지 않는다 — 화면 쪽 추가는
 * 원래 아무것도 버리지 않았다.
 */
export function addWatch(item: any, max?: number): any[] {
  const key = watchKey(item);
  return updateWatchlist((cur) => {
    if (key == null || isWatched(cur, key)) return cur;
    const next = [item, ...cur];
    return max == null ? next : next.slice(0, max);
  });
}

export function removeWatch(key: string | null): any[] {
  return updateWatchlist((cur) =>
    key == null ? cur : cur.filter((w) => watchKey(w) !== key));
}

/**
 * 관심종목이 바뀌면 새 목록으로 부른다 — 같은 탭(`WATCHLIST_CHANGED`)과
 * 다른 탭(`storage`) 둘 다. 돌려주는 함수로 구독을 푼다.
 */
export function subscribeWatchlist(cb: (list: any[]) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onLocal = () => cb(readWatchlist());
  const onStorage = (e: StorageEvent) => {
    if (e.key == null || e.key === WATCHLIST_KEY) cb(readWatchlist());
  };
  window.addEventListener(WATCHLIST_CHANGED, onLocal);
  window.addEventListener('storage', onStorage as EventListener);
  return () => {
    window.removeEventListener(WATCHLIST_CHANGED, onLocal);
    window.removeEventListener('storage', onStorage as EventListener);
  };
}
