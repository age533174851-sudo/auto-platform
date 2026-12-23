// src/lib/ui/taxYearSummary.ts
//
// **세금 리포트의 연도 합계는 사용자의 매매일지로만 만든다.**
//
// 예전 TaxPage 는 연도마다 하드코딩된 `YEAR_DATA`(실현손익·거래 수·거래
// 다섯 줄)를 두고 그 위에 매매일지(`tg_journal_v1`)를 **더했다.** 그래서
// 일지가 비어 있어도 "2025년 순 실현손익 +2,746,000" 이 떴고, CSV
// 다운로드는 사용자가 한 적 없는 거래(예: "NVDA 주식CFD +420,000")를
// 「TRAIGO_2025_손익.csv」로 내려 줬다. 일지 줄의 금액은 `|손익| × 10`,
// 수수료는 `|손익| × 0.001` 로 지어냈다.
//
// 이 파일이 지키는 규칙
//   · 일지에 없는 거래는 없다. 비어 있으면 0건이고 「기록 없음」이다.
//   · 일지에 없는 칸(수수료)은 `null` 이다 — 0원도, 추정값도 아니다.
//   · 손익을 읽지 못한 줄은 **본전 0원으로 세지 않는다.** 거래 수에는
//     들어가지만 합계·승패에서 빠지고, 그 개수를 `unknownPnl` 로 낸다.
//   · 손실 연도의 예상 세금은 0 이다 — 음수 세금은 없다.

export type TaxSide = 'buy' | 'sell' | null;

export interface TaxHistoryRow {
  date: string;
  asset: string;
  side: TaxSide;
  /** 진입가 × 수량. 둘 중 하나라도 모르면 null */
  amount: number | null;
  /** 모르면 null — 0원 본전이 아니다 */
  pnl: number | null;
  /** 일지에는 수수료 칸이 없다 */
  fee: number | null;
  type: string;
}

export interface TaxMonth { m: string; pnl: number; trades: number }

export interface TaxYearSummary {
  year: string;
  hasData: boolean;
  trades: number;
  winTrades: number;
  lossTrades: number;
  /** 손익을 읽지 못한 줄 수 — 합계에 넣지 않았다 */
  unknownPnl: number;
  realized: number;
  /** 일지가 수수료를 적지 않으므로 알 수 없다 */
  fee: number | null;
  net: number;
  taxRate: number;
  taxEst: number;
  monthly: TaxMonth[];
  history: TaxHistoryRow[];
}

/** 참고용 세율(%) — 계산기 탭과 같은 22%(소득세 20% + 지방세 2%) */
export const TAX_RATE_PCT = 22;

function finiteNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function entryDate(e: Record<string, unknown>): string {
  if (typeof e.date === 'string' && e.date) return e.date;
  if (typeof e.createdAt === 'string' && e.createdAt) return e.createdAt;
  return '';
}

function rows(entries: unknown): Record<string, unknown>[] {
  if (!Array.isArray(entries)) return [];
  return entries.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object');
}

export function taxYearSummary(
  entries: unknown, year: string, taxRatePct: number = TAX_RATE_PCT,
): TaxYearSummary {
  const y = String(year ?? '');
  const inYear = rows(entries).filter((e) => /^\d{4}$/.test(y) && entryDate(e).startsWith(y));

  const monthly: TaxMonth[] = Array.from({ length: 12 }, (_, i) => ({ m: `${i + 1}월`, pnl: 0, trades: 0 }));
  const history: TaxHistoryRow[] = [];
  let realized = 0, win = 0, loss = 0, unknown = 0;

  for (const e of inYear) {
    const date = entryDate(e);
    const pnl = finiteNumber(e.pnl);
    const entry = finiteNumber(e.entryPrice);
    const size = finiteNumber(e.size);
    const amount = entry != null && size != null && entry > 0 && size > 0 ? entry * size : null;

    if (pnl == null) unknown++;
    else {
      realized += pnl;
      if (pnl > 0) win++;
      else if (pnl < 0) loss++;
    }

    const mi = Number(date.slice(5, 7)) - 1;
    if (Number.isInteger(mi) && mi >= 0 && mi < 12) {
      monthly[mi].trades++;
      if (pnl != null) monthly[mi].pnl += pnl;
    }

    history.push({
      date: date ? date.slice(0, 10) : '—',
      asset: typeof e.sym === 'string' && e.sym ? e.sym : '—',
      side: e.side === '매수' ? 'buy' : e.side === '매도' ? 'sell' : null,
      amount, pnl, fee: null, type: '일지',
    });
  }

  return {
    year: y,
    hasData: inYear.length > 0,
    trades: inYear.length,
    winTrades: win,
    lossTrades: loss,
    unknownPnl: unknown,
    realized,
    fee: null,
    net: realized,
    taxRate: taxRatePct,
    taxEst: Math.max(0, Math.round(realized * taxRatePct / 100)),
    monthly,
    history,
  };
}

/** 연도 버튼: 올해와 앞의 두 해 + 일지에 있는 해. 오름차순 */
export function taxYearOptions(entries: unknown, nowYear: number): string[] {
  const set = new Set<string>();
  if (Number.isInteger(nowYear)) for (let i = 2; i >= 0; i--) set.add(String(nowYear - i));
  for (const e of rows(entries)) {
    const m = /^(\d{4})/.exec(entryDate(e));
    if (m) set.add(m[1]);
  }
  return [...set].sort();
}
