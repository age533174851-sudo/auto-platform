// src/lib/journal/taxYearSummary.ts
//
// **손익·세금 탭은 매매일지에 적힌 것만 센다.**
//
// 예전 화면은 연도별 하드코딩 예시 숫자에 일지 합계를 더해 "순 실현손익"
// 으로 그렸다 — 일지가 비어도 수백만 원의 손익·세금이 보였다. 판정은 여기
// 한 곳에 두고 시험을 붙인다.
//
// - 일지에 **수수료 칸이 없다** → 수수료는 null(모름). pnl에서 지어내지 않는다.
// - 금액은 진입가 × 수량이 둘 다 있을 때만. 없으면 null.
// - 손익을 읽지 못한 행은 건수에는 들어가되 합계·승패에 넣지 않고
//   `unknownPnl`로 따로 센다 — 0으로 적으면 "본전"으로 읽힌다.

export interface TaxHistoryRow {
  date: string;
  asset: string;
  side: 'buy' | 'sell';
  /** 진입가 × 수량. 둘 중 하나라도 없으면 null */
  amount: number | null;
  /** 손익. 읽지 못했으면 null */
  pnl: number | null;
  /** 일지는 수수료를 기록하지 않는다 — 항상 null */
  fee: null;
  type: '일지';
}

export interface TaxYearSummary {
  trades: number;
  winTrades: number;
  lossTrades: number;
  /** 손익을 읽지 못한 일지 행 수 */
  unknownPnl: number;
  /** 손익을 읽은 행의 합계 (수수료 미반영) */
  realized: number;
  /** 수수료는 일지에 없다 — 모른다 */
  fee: null;
  monthly: { m: string; pnl: number; trades: number }[];
  history: TaxHistoryRow[];
  hasData: boolean;
}

function finite(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function summarizeJournalYear(entries: unknown, year: string): TaxYearSummary {
  const list = Array.isArray(entries) ? entries : [];
  const rows = list.filter((e: any) => {
    if (!e || typeof e !== 'object') return false;
    const d = typeof e.date === 'string' && e.date ? e.date
      : typeof e.createdAt === 'string' ? e.createdAt : '';
    return d.startsWith(year);
  });

  const monthly = Array.from({ length: 12 }, (_, i) => ({ m: `${i + 1}월`, pnl: 0, trades: 0 }));
  let realized = 0, winTrades = 0, lossTrades = 0, unknownPnl = 0;

  const history: TaxHistoryRow[] = rows.map((e: any) => {
    const pnl = finite(e.pnl);
    const date = typeof e.date === 'string' && e.date ? e.date
      : typeof e.createdAt === 'string' ? e.createdAt.slice(0, 10) : '';
    const mi = Number(date.slice(5, 7)) - 1;
    if (mi >= 0 && mi < 12) monthly[mi].trades += 1;
    if (pnl == null) {
      unknownPnl += 1;
    } else {
      realized += pnl;
      if (pnl > 0) winTrades += 1;
      else if (pnl < 0) lossTrades += 1;
      if (mi >= 0 && mi < 12) monthly[mi].pnl += pnl;
    }
    const entryPrice = finite(e.entryPrice);
    const size = finite(e.size);
    const amount = entryPrice != null && size != null && entryPrice > 0 && size > 0
      ? entryPrice * size : null;
    return {
      date: date || '—',
      asset: typeof e.sym === 'string' && e.sym ? e.sym : '—',
      side: e.side === '매수' ? 'buy' : 'sell',
      amount, pnl, fee: null, type: '일지',
    };
  });

  return {
    trades: rows.length, winTrades, lossTrades, unknownPnl, realized,
    fee: null, monthly, history, hasData: rows.length > 0,
  };
}
