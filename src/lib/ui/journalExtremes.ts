// src/lib/ui/journalExtremes.ts
//
// 매매 복기의 「최고 수익」·「최대 손실」 카드에 넣을 거래를 고른다 — 순수 함수.
//
// 예전에는 전체 거래에서 손익이 가장 큰 줄 / 가장 작은 줄을 골랐다. 그러면
// 전부 손실인 일지에서 「최고 수익」 칸에 손실 거래가 초록색 "+-₩5,000"으로,
// 전부 수익인 일지에서 「최대 손실」 칸에 수익 거래가 빨간색으로 그려졌다.
//
// **수익 거래가 없으면 최고 수익은 없는 것이다.** 손실 쪽도 같다.
// 본전(0)은 어느 쪽도 아니다 — 승률이 쓰는 기준(`> 0` · `< 0`)과 같다.

export interface JournalExtremes<T> {
  /** 손익이 가장 큰 **수익** 거래. 수익 거래가 없으면 undefined */
  best: T | undefined;
  /** 손익이 가장 작은 **손실** 거래. 손실 거래가 없으면 undefined */
  worst: T | undefined;
}

export function pickJournalExtremes<T extends { netPnL: unknown }>(
  trades: readonly (T | null | undefined)[] | null | undefined,
): JournalExtremes<T> {
  let best: T | undefined;
  let worst: T | undefined;
  for (const t of Array.isArray(trades) ? trades : []) {
    const pnl = t?.netPnL;
    if (typeof pnl !== 'number' || !Number.isFinite(pnl)) continue;
    if (pnl > 0 && (best === undefined || pnl > (best.netPnL as number))) best = t as T;
    if (pnl < 0 && (worst === undefined || pnl < (worst.netPnL as number))) worst = t as T;
  }
  return { best, worst };
}
