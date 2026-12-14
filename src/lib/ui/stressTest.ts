// src/lib/ui/stressTest.ts
//
// 스트레스 테스트(「위험」 탭) 계산. **표시용이다 — 주문·위험 판정에 쓰지 않는다.**
//
// 예전에는 `RiskDashboard` 안에 계산이 있었고, 거래 화면은 연습 포지션을
// 넘기면서 방향을 `side:'long'`으로 박았다. 연습 장부에는 숏이 있으므로
// (`reversePaperPosition`) 폭락 시나리오에서 숏이 손실로 적혔다.
// 또 투자금을 못 읽은 포지션을 0원으로 세어, 예상 손실이 조용히 줄거나
// 「보유 포지션이 없습니다」가 떴다. 둘 다 여기서 한 번에 정한다.

import { numOrNull } from './display';

export interface StressRow {
  invested?: unknown;
  entryPrice?: unknown;
  qty?: unknown;
  side?: unknown;
  type?: unknown;
}

export interface StressView {
  /** 읽은 포지션만의 예상 손익 */
  pnl: number;
  /** 읽은 포지션만의 투자금 합 */
  invested: number;
  /** 투자금을 읽지 못한 포지션 수 — 0원으로 세지 않는다 */
  unreadable: number;
  /** 넘어온 포지션 수 (읽었든 못 읽었든) */
  count: number;
}

/**
 * 연습 장부(`lib/autotrade/store`) 포지션을 스트레스 행으로.
 *
 * 방향 규칙은 장부와 같다: `'short'`만 숏이고, 적히지 않은 예전 포지션은
 * 롱이다 (`reversePaperPosition`의 `pos.side === 'short' ? 'short' : 'long'`).
 */
export function practiceStressRows(
  positions: Array<{ asset?: string; qty?: unknown; avgPrice?: unknown; side?: unknown }>,
): StressRow[] {
  return (Array.isArray(positions) ? positions : []).map(p => ({
    entryPrice: p?.avgPrice,
    qty: p?.qty,
    side: p?.side === 'short' ? 'short' : 'long',
  }));
}

/** 투자금. 못 읽으면 `null` — 0이 아니다 */
function investedOrNull(p: StressRow): number | null {
  if (typeof p?.invested === 'number' && Number.isFinite(p.invested)) return p.invested;
  const ep = numOrNull(p?.entryPrice);
  const q = numOrNull(p?.qty);
  if (ep == null || q == null) return null;
  const v = ep * q;
  return Number.isFinite(v) ? v : null;
}

const isShort = (p: StressRow) => p?.side === 'short' || p?.type === 'short';

export function stressView(positions: StressRow[], dropPct: number): StressView {
  const list = Array.isArray(positions) ? positions : [];
  const drop = Number.isFinite(dropPct) ? dropPct / 100 : 0;
  let pnl = 0;
  let invested = 0;
  let unreadable = 0;
  for (const p of list) {
    const inv = investedOrNull(p);
    if (inv == null) { unreadable++; continue; }
    invested += inv;
    pnl += inv * drop * (isShort(p) ? -1 : 1);
  }
  return { pnl, invested, unreadable, count: list.length };
}
