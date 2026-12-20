// src/lib/journal/taxYear.ts
//
// **손익·세금 화면의 숫자는 매매일지(`tg_journal_v1`)에서 따라 나온 것만 적는다.**
//
// 무엇이 있었나
// ─────────────
// `TaxPage.tsx`에는 2023·2024·2025년마다 고정된 가짜 장부가 들어 있었다
// (2025년: 실현손익 2,870,000원 · 수수료 124,000원 · 거래 47건 · NVDA/SPY
// 거래내역 …). 화면은 사용자의 일지를 그 위에 **더해서** 「순 실현손익」·
// 「예상세금」·월별 막대로 보여 줬다. 일지가 비어 있어도 수백만 원의 손익과
// 세금이 떴고, 「거래 기록이 없습니다」는 영원히 나오지 않았다. CSV
// 내보내기에도 그 가짜 거래가 사용자의 손익 파일로 들어갔다.
// 거래내역 줄은 일지에 없는 값을 지어냈다 — 거래금액은 |손익|×10,
// 수수료는 |손익|×0.1%였다. 연도 버튼은 2023~2025뿐이라 올해 일지는
// 고를 수조차 없었다.
//
// 이 파일이 지키는 것
// ───────────────────
// 1. **일지에 있는 것만 센다.** 고정 장부·예시 거래를 섞지 않는다.
// 2. **일지에 없는 칸은 모른다(null).** 일지에는 수수료 칸이 없다 — 0도,
//    손익의 몇 %도 아니다. 거래금액은 진입가×수량이 있을 때만 적는다.
// 3. **손익을 읽지 못한 줄은 0원 거래로 세지 않는다.** 뺐다는 사실은
//    `skipped`로 남긴다.
// 4. **손실인 해의 세금은 0이다.** 음수 세금(환급)으로 적지 않는다.

/** 참고용 세율(%). 화면의 「세율」 칸과 같은 값이다. */
export const TAX_RATE_PCT = 22;

export interface TaxMonth { m: string; pnl: number; trades: number }

export interface TaxHistoryRow {
  date: string;
  asset: string;
  side: 'buy' | 'sell';
  /** 진입가×수량. 둘 중 하나라도 없으면 **모름** */
  amount: number | null;
  pnl: number;
  /** 일지에는 수수료 칸이 없다 — 언제나 모름 */
  fee: null;
  type: string;
}

export interface TaxYearSummary {
  year: string;
  realized: number;
  /** 일지에 수수료 칸이 없으므로 모른다 */
  fee: null;
  net: number;
  taxRate: number;
  taxEst: number;
  trades: number;
  winTrades: number;
  lossTrades: number;
  /** 그 해 줄 중 손익을 읽지 못해 뺀 줄 수 */
  skipped: number;
  monthly: TaxMonth[];
  history: TaxHistoryRow[];
  hasData: boolean;
}

function dateOf(e: any): string {
  const d = e?.date ?? e?.createdAt ?? '';
  return typeof d === 'string' ? d : '';
}

function finiteOf(v: unknown): number | null {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function taxYearSummary(entries: readonly any[], year: string): TaxYearSummary {
  const list = Array.isArray(entries) ? entries : [];
  const monthly: TaxMonth[] = Array.from({ length: 12 }, (_, i) => ({ m: `${i + 1}월`, pnl: 0, trades: 0 }));
  const history: TaxHistoryRow[] = [];
  let realized = 0, wins = 0, losses = 0, skipped = 0;

  for (const e of list) {
    const d = dateOf(e);
    if (!d.startsWith(year)) continue;
    const pnl = finiteOf(e?.pnl);
    if (pnl == null) { skipped++; continue; }
    realized += pnl;
    if (pnl > 0) wins++;
    else if (pnl < 0) losses++;
    const month = Number(d.slice(5, 7));
    if (Number.isInteger(month) && month >= 1 && month <= 12) {
      monthly[month - 1].pnl += pnl;
      monthly[month - 1].trades++;
    }
    const entry = finiteOf(e?.entryPrice), size = finiteOf(e?.size);
    history.push({
      date: d || '—',
      asset: typeof e?.sym === 'string' && e.sym ? e.sym : '—',
      side: e?.side === '매수' ? 'buy' : 'sell',
      amount: entry != null && size != null && entry > 0 && size > 0 ? entry * size : null,
      pnl,
      fee: null,
      type: '일지',
    });
  }

  const net = realized;
  return {
    year,
    realized, fee: null, net,
    taxRate: TAX_RATE_PCT,
    taxEst: Math.round(Math.max(0, net) * TAX_RATE_PCT / 100),
    trades: history.length,
    winTrades: wins, lossTrades: losses,
    skipped,
    monthly, history,
    hasData: history.length > 0,
  };
}

/** 고를 수 있는 연도 — 올해와 일지에 있는 해. 오름차순. */
export function taxYearsOf(entries: readonly any[], nowYear: number): string[] {
  const set = new Set<string>([String(nowYear)]);
  for (const e of Array.isArray(entries) ? entries : []) {
    const m = /^(\d{4})-/.exec(dateOf(e));
    if (m) set.add(m[1]);
  }
  return [...set].sort();
}
