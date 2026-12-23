// src/lib/journal/journalEntry.ts
//
// **매매일지의 손익은 입력에서 계산될 때만 수다.**
//
// 무엇이 있었나
// ─────────────
// `HistoryPage.tsx`의 `computePnl`은 진입가·청산가·수량 중 하나라도
// 비어 있으면 `{ pnl: 0, pnlPct: 0 }`을 돌려줬고, 저장은 그 0을 그대로
// 장부(`tg_journal_v1`)에 적었다. 그러면:
//
//   - 목록 카드가 「+₩0 · +0%」 — **본전 거래**로 보였다.
//   - 「총 거래」·「승률」의 분모에 들어가 **승률이 내려갔다.**
//   - 세금 화면은 같은 장부를 읽는다 — 본전 0원이 확정 손익으로 들어갔다.
//
// 「계산할 수 없다」와 「0원 벌었다」는 같은 문장이 아니다.
// 이 파일이 그 판정의 정본이다. 화면은 여기서 받은 값을 그대로 쓴다.

/** 일지 칸 하나를 수로 읽는다. 비었거나 수가 아니면 null */
export function journalNumber(v: unknown): number | null {
  if (v == null || typeof v === 'boolean') return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 0보다 큰 수만. 가격·수량이 0 이하면 손익을 계산할 수 없다 */
function positive(v: unknown): number | null {
  const n = journalNumber(v);
  return n != null && n > 0 ? n : null;
}

export interface JournalPnl {
  /** 계산할 수 없으면 null — 0이 아니다 */
  pnl: number | null;
  pnlPct: number | null;
}

/**
 * 진입가·청산가·수량·방향에서 손익을 낸다.
 * 하나라도 못 읽으면 **둘 다 null**이다.
 */
export function journalPnl(f: {
  side?: unknown; entryPrice?: unknown; exitPrice?: unknown; size?: unknown;
}): JournalPnl {
  const entry = positive(f?.entryPrice);
  const exit = positive(f?.exitPrice);
  const size = positive(f?.size);
  const dir = f?.side === '매수' ? 1 : f?.side === '매도' ? -1 : null;
  if (entry == null || exit == null || size == null || dir == null) {
    return { pnl: null, pnlPct: null };
  }
  const raw = (exit - entry) * size * dir;
  const pct = (exit - entry) / entry * dir * 100;
  return { pnl: Math.round(raw), pnlPct: Math.round(pct * 100) / 100 };
}

/**
 * 저장된 일지 한 줄의 손익을 읽는다.
 *
 * 예전 저장분은 계산할 수 없는 거래에도 `pnl: 0`을 적었다. 그 0은
 * 진입가·청산가·수량 중 하나가 0 이하일 때만 나왔으므로, **가격·수량이
 * 갖춰지지 않은 0은 못 읽은 것으로 본다.** 가격이 갖춰진 0은 진짜 본전이다.
 */
export function journalEntryPnl(e: any): number | null {
  const pnl = journalNumber(e?.pnl);
  if (pnl == null) return null;
  if (pnl === 0) {
    const complete = positive(e?.entryPrice) != null
      && positive(e?.exitPrice) != null
      && positive(e?.size) != null;
    if (!complete) return null;
  }
  return pnl;
}

export interface JournalStats {
  total: number;
  /** 손익을 읽은 거래 수 */
  known: number;
  /** 손익을 못 읽은 거래 수 — 0으로 세지 않고 따로 적는다 */
  unknown: number;
  wins: number;
  /** 읽은 거래가 없으면 null */
  winRate: number | null;
  /** 못 읽은 줄이 하나라도 있으면 null — 일부만 더한 값을 합계로 적지 않는다 */
  totalPnl: number | null;
}

export function journalStats(entries: unknown): JournalStats {
  const rows = Array.isArray(entries) ? entries : [];
  let known = 0, wins = 0, sum = 0;
  for (const e of rows) {
    const p = journalEntryPnl(e);
    if (p == null) continue;
    known += 1;
    if (p > 0) wins += 1;
    sum += p;
  }
  const unknown = rows.length - known;
  return {
    total: rows.length,
    known,
    unknown,
    wins,
    winRate: known > 0 ? Math.round(wins / known * 100) : null,
    totalPnl: unknown === 0 ? sum : null,
  };
}
