// src/lib/journal/journalPnl.ts
//
// **매매일지의 손익 — 계산할 수 없으면 0이 아니라 null이다.**
//
// 예전에는 `HistoryPage`가 진입가·청산가·수량 중 하나라도 비면
// `{ pnl: 0, pnlPct: 0 }`을 돌려주고 그 0을 **장부에 그대로 저장했다.**
// 그래서 가격을 적지 않은 일지 한 건이
//
//   · 카드에 「+₩0 · +0%」(본전)로 적히고
//   · 승률의 분모에 들어가 승률을 끌어내리고(수익 거래가 아니므로)
//   · 총 PnL 에 0 으로 더해졌다.
//
// 「본전」과 「계산하지 못함」은 다른 사실이다. `tradeNote`가 이미 그
// 0 을 "계산하지 못함"으로 읽고 있었다 — 저장과 통계만 그것을 몰랐다.
//
// 수를 읽는 규칙은 화면 정본(`numOrNull`) 하나를 쓴다. `parseFloat`는
// `'12abc'`를 12로 읽는다.
import { numOrNull } from '@/lib/ui/display';

export interface JournalPnl {
  pnl: number | null;
  pnlPct: number | null;
}

/** 양수만 가격·수량으로 받는다. 못 읽었거나 0 이하면 null. */
export function journalAmount(v: unknown): number | null {
  const n = numOrNull(v);
  return n != null && n > 0 ? n : null;
}

/**
 * 진입가·청산가·수량이 **모두** 읽힐 때만 손익을 계산한다.
 * 하나라도 없으면 `{ pnl: null, pnlPct: null }` — 본전(0)이 아니다.
 */
export function journalPnl(f: {
  side?: unknown; entryPrice?: unknown; exitPrice?: unknown; size?: unknown;
} | null | undefined): JournalPnl {
  const entry = journalAmount(f?.entryPrice);
  const exit = journalAmount(f?.exitPrice);
  const size = journalAmount(f?.size);
  if (entry == null || exit == null || size == null) return { pnl: null, pnlPct: null };
  const long = f?.side === '매수';
  const raw = long ? (exit - entry) * size : (entry - exit) * size;
  const pct = (exit - entry) / entry * (long ? 1 : -1) * 100;
  if (!Number.isFinite(raw) || !Number.isFinite(pct)) return { pnl: null, pnlPct: null };
  // 큰 유한 수익률은 이미 소수 2자리보다 정밀도가 거칠다. *100만 넘친
  // 경우에는 원래 유한한 값을 보존하고, 보통 값의 반올림은 그대로 둔다.
  const scaledPct = pct * 100;
  const roundedPct = Number.isFinite(scaledPct) ? Math.round(scaledPct) / 100 : pct;
  return { pnl: Math.round(raw), pnlPct: roundedPct };
}

/**
 * 저장된 일지 한 건의 손익. 예전 장부에는 가격 없이 `pnl: 0`이 저장된
 * 건이 남아 있으므로, **가격이 다 있는 건만** 저장된 손익을 믿는다.
 */
export function entryPnl(e: any): number | null {
  if (journalPnl(e).pnl == null) return null;
  return numOrNull(e?.pnl);
}

export interface JournalStats {
  /** 일지 전체 건수 */
  total: number;
  /** 손익을 아는 건수 — 승률·총 PnL 의 분모 */
  known: number;
  /** 손익을 모르는 건수 */
  unknown: number;
  wins: number;
  /** 손익을 아는 건이 없으면 null */
  winRate: number | null;
  /** 손익을 아는 건이 없으면 null */
  totalPnl: number | null;
}

export function journalStats(entries: unknown): JournalStats {
  const list = Array.isArray(entries) ? entries : [];
  let known = 0, wins = 0, sum = 0;
  for (const e of list) {
    const p = entryPnl(e);
    if (p == null) continue;
    known += 1;
    sum += p;
    if (p > 0) wins += 1;
  }
  return {
    total: list.length,
    known,
    unknown: list.length - known,
    wins,
    winRate: known > 0 ? Math.round(wins / known * 100) : null,
    totalPnl: known > 0 && Number.isFinite(sum) ? sum : null,
  };
}
