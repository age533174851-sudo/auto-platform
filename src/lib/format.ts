/**
 * src/lib/format.ts — Safe number formatting (never returns NaN/Infinity/undefined)
 */

/** Returns 0 if value is not a finite number */
export function safeNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Safe percentage string: "±X.XX%" */
export function safePercent(value: unknown, decimals = 2): string {
  const n = safeNumber(value, 0);
  const sign = n >= 0 ? '+' : '';
  return `${sign}${n.toFixed(decimals)}%`;
}

/** Safe KRW price string: "₩1,234,567" */
export function formatKRW(value: unknown): string {
  const n = safeNumber(value, 0);
  // 손실을 '₩0'으로 그리지 않는다 — 평가손익·실현손익이 이 함수로 그려진다.
  if (n < 0) return '-' + formatKRW(-n);
  if (n >= 1e12) return '₩' + (n / 1e12).toFixed(1) + '조';
  if (n >= 1e8)  return '₩' + (n / 1e8).toFixed(1)  + '억';
  if (n >= 1e4)  return '₩' + Math.round(n).toLocaleString('ko-KR');
  if (n >= 1)    return '₩' + n.toFixed(2);
  if (n > 0)     return '₩' + n.toFixed(8); // SHIB etc.
  return '₩0';
}

/** Safe price: auto-format KRW or USD */
export function formatPrice(value: unknown, currency = 'KRW', symbol = '₩'): string {
  const n = safeNumber(value, 0);
  if (n === 0) return symbol + '0';
  if (currency === 'KRW') return formatKRW(n);
  if (n >= 1e6) return symbol + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return symbol + n.toFixed(2);
  if (n >= 1)   return symbol + n.toFixed(3);
  return symbol + n.toFixed(8);
}

/** Safe volume: "1.2B", "345M", "12.3K" */
export function formatVolume(value: unknown): string {
  const n = safeNumber(value, 0);
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return n.toFixed(0);
}

/** Replace NaN/Infinity with dash */
export function safeDisplay(value: unknown, fallback = '-'): string {
  if (value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return String(value);
}


/**
 * 시각을 읽지 못했을 때 화면에 적는 말.
 *
 * **'방금 전'이 아니다.** 예전에는 못 읽은 시각도 '방금 전'이었고, 그래서
 * 시각이 깨진 뉴스가 **가장 새 소식처럼** 보였다. 모르는 것은 모른다고
 * 적는다 — 화면이 덜 예뻐도 틀리지는 않는다.
 */
export const TIME_UNKNOWN_TEXT = '시각 확인 불가';

/**
 * 화면에 쓸 시각을 epoch ms 로 읽는다. **못 읽으면 `null`.**
 *
 * 왜 `new Date(x)` 를 그대로 쓰지 않나
 * ─────────────────────────────────
 * `new Date(x)` 는 시각이 아닌 것도 날짜로 만든다. 실측(이 파일의 두
 * 함수를 직접 호출, main 9ba32c72):
 *   `true`  → "1월 1일 오전 12:00"   ← 1970년이 진짜 날짜처럼 보인다
 *   `[1]`   → "1월 1일"              ← 같다
 * 그래서 **글자·수·Date 만** 시각으로 받는다. 참·거짓·배열·객체는
 * 시각이 아니다.
 */
export function displayTimeMsOrNull(value: unknown): number | null {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number') {
    // **유한해도 `Date` 가 표현하지 못하는 수가 있다.** 시각의 범위는
    // ±8.64e15ms 다(약 ±27만 년). 그 밖이면 `new Date(v).getTime()` 이
    // `NaN` 이고, 그대로 돌려주면 화면에 영문 **"Invalid Date"** 가 찍히거나
    // — 더 나쁘게 — 상대시각이 **"방금 전"** 이 된다.
    //
    // 실측(이 PR 의 직전 HEAD 6e2738b8 에서 두 함수를 직접 호출):
    //   8640000000000001        → news "Invalid Date" · rel "방금 전"
    //   -8640000000000001       → news "Invalid Date" · rel "Invalid Date"
    //   ±Number.MAX_VALUE       → 같다 (양수 rel 은 "방금 전")
    //   8640000000000000(경계)   → 읽힌다. 경계는 막지 않는다.
    const t = new Date(value).getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  const t = new Date(s).getTime();
  return Number.isFinite(t) ? t : null;
}

/** Safe date formatter — 못 읽은 시각은 `TIME_UNKNOWN_TEXT` 로 적는다 */
export function formatNewsDate(value: unknown): string {
  const t = displayTimeMsOrNull(value);
  if (t == null) return TIME_UNKNOWN_TEXT;
  try {
    return new Date(t).toLocaleString('ko-KR', {
      month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  } catch {
    // 서식을 못 만든 것도 '방금 전'이 아니다
    return TIME_UNKNOWN_TEXT;
  }
}

/** Relative time: "5분 전", "2시간 전", "어제" */
export function formatRelativeTime(value: unknown): string {
  const t = displayTimeMsOrNull(value);
  if (t == null) return TIME_UNKNOWN_TEXT;
  try {
    const diffSec = Math.floor((Date.now() - t) / 1000);
    // 읽은 시각이 1분 안이면 **진짜로** 방금이다 — 이 가지는 그대로 둔다
    if (diffSec < 60)      return '방금 전';
    if (diffSec < 3600)    return Math.floor(diffSec / 60) + '분 전';
    if (diffSec < 86400)   return Math.floor(diffSec / 3600) + '시간 전';
    if (diffSec < 604800)  return Math.floor(diffSec / 86400) + '일 전';
    return new Date(t).toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
  } catch {
    return TIME_UNKNOWN_TEXT;
  }
}

/* ── Standardized fallback helpers (item 18) ── */
export function safeText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return fallback;
  try { return String(value); } catch { return fallback; }
}

export function safeArray<T>(value: unknown, fallback: T[] = []): T[] {
  return Array.isArray(value) ? (value as T[]) : fallback;
}
