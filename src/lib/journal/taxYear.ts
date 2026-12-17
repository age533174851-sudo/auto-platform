// src/lib/journal/taxYear.ts
//
// **세금 화면은 사용자가 적은 매매일지에서 따라 나온 수만 적는다.**
//
// 무엇이 있었나
// ─────────────
// `TaxPage.tsx` 안에 `YEAR_DATA`라는 고정 표가 있었다. 2023·2024·2025년마다
// 실현손익(1,240,000 · 5,480,000 · 2,870,000원), 수수료, 세율 22%, 거래
// 18·34·47건, 월별 손익, 거래내역 다섯 줄(BTC·NVDA·SPY …)이 **글자로 박혀**
// 있었고, 화면은 그 위에 사용자의 일지 손익을 **더해서**
//
//     2025년 순 실현손익 (모의)   +2,746,000원
//     예상세금                    604,120원
//     총 거래 47건 · 승률 68%
//
// 처럼 적었다. 일지를 한 줄도 쓰지 않은 사람도 같은 수를 봤다. 내보내기
// CSV에도 그 다섯 줄이 사용자의 거래처럼 실렸다. 안내문은 "이 데이터는
// 모의투자 기록입니다"였지만, 그것은 사용자의 모의투자 기록도 아니었다.
//
// 일지 쪽도 지어냈다: 거래 금액은 `|손익| × 10`, 수수료는 `|손익| × 0.1%`
// 였다 — 일지에 그런 칸은 없다. 손익을 못 읽은 줄은 `Number(e.pnl) || 0`
// 으로 **본전 0원**이 되어 합계와 승률에 섞였다.
//
// 이 파일이 지키는 것
// ───────────────────
// 1. **일지에 있는 것만 센다.** 고정 표·견본 거래는 없다.
// 2. **못 읽은 손익은 0이 아니다.** 한 줄이라도 못 읽었으면 그 해(그 달)의
//    합계는 `null`이다 — 일부만 더한 값을 "합계"로 적지 않는다. 승패는
//    읽힌 줄로만 센다.
// 3. **세금을 지어내지 않는다.** 일지에는 자산 종류·수수료·공제 칸이 없어서
//    세율을 고를 근거가 없다. 세금은 사용자가 값을 넣는 계산기가 한다.

import { numOrNull } from '../ui/display';

export interface TaxYearRow {
  date: string;
  asset: string;
  side: 'buy' | 'sell' | null;
  /** 못 읽었으면 null — 0으로 적지 않는다 */
  pnl: number | null;
}

export interface TaxMonth {
  /** '1월' … '12월' */
  m: string;
  /** 그 달에 손익을 못 읽은 줄이 하나라도 있으면 null */
  pnl: number | null;
  trades: number;
}

export interface TaxYearSummary {
  year: string;
  /** 그 해에 적힌 일지 줄 수 */
  trades: number;
  /** 손익을 읽은 줄 수 */
  known: number;
  /** 손익을 읽지 못한 줄 수 */
  unknownPnl: number;
  /**
   * 실현손익 합계. 줄이 없으면 0(기록 없음이 확인됨), 못 읽은 줄이
   * 하나라도 있으면 null.
   */
  realized: number | null;
  /** 손익을 읽은 줄 중 이익 */
  wins: number;
  /** 손익을 읽은 줄 중 손실 */
  losses: number;
  /** 승률(%) — 손익을 읽은 줄이 없으면 null */
  winRatePct: number | null;
  monthly: TaxMonth[];
  rows: TaxYearRow[];
}

function dateOf(e: any): string {
  const d = typeof e?.date === 'string' && e.date ? e.date
    : typeof e?.createdAt === 'string' ? e.createdAt : '';
  return d;
}

function entriesOf(entries: unknown): any[] {
  return Array.isArray(entries) ? entries.filter(e => e && typeof e === 'object') : [];
}

/** 일지에 나오는 해와 올해. 오래된 해가 앞이다. */
export function journalYears(entries: unknown, nowYear: string): string[] {
  const set = new Set<string>([nowYear]);
  for (const e of entriesOf(entries)) {
    const y = dateOf(e).slice(0, 4);
    if (/^\d{4}$/.test(y)) set.add(y);
  }
  return Array.from(set).sort();
}

export function journalTaxYear(entries: unknown, year: string): TaxYearSummary {
  const inYear = entriesOf(entries).filter(e => /^\d{4}$/.test(year) && dateOf(e).startsWith(year));

  const rows: TaxYearRow[] = inYear.map(e => ({
    date: dateOf(e) || '—',
    asset: typeof e.sym === 'string' && e.sym ? e.sym : '—',
    side: e.side === '매수' ? 'buy' : e.side === '매도' ? 'sell' : null,
    pnl: numOrNull(e.pnl),
  }));

  const knownRows = rows.filter(r => r.pnl != null);
  const unknownPnl = rows.length - knownRows.length;
  const sum = knownRows.reduce((s, r) => s + (r.pnl as number), 0);
  const wins = knownRows.filter(r => (r.pnl as number) > 0).length;
  const losses = knownRows.filter(r => (r.pnl as number) < 0).length;

  const monthly: TaxMonth[] = Array.from({ length: 12 }, (_, i) => {
    const mm = String(i + 1).padStart(2, '0');
    const inMonth = rows.filter(r => r.date.slice(5, 7) === mm);
    const unknown = inMonth.some(r => r.pnl == null);
    return {
      m: `${i + 1}월`,
      pnl: unknown ? null : inMonth.reduce((s, r) => s + (r.pnl as number), 0),
      trades: inMonth.length,
    };
  });

  return {
    year,
    trades: rows.length,
    known: knownRows.length,
    unknownPnl,
    realized: unknownPnl > 0 ? null : sum,
    wins,
    losses,
    winRatePct: knownRows.length > 0 ? Math.round((wins / knownRows.length) * 100) : null,
    monthly,
    rows,
  };
}
