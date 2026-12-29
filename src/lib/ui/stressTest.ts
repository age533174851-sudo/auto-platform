// 스트레스 테스트(리스크 탭)의 판정 정본.
//
// **방향을 지우지 않는다.** 예전에 TradingPage는 연습 장부의 포지션을
// 넘길 때 `side: 'long'`을 글자로 박아 넣었다. 연습 장부는 숏을 들고
// 있을 수 있고(`PaperPosition.side`), 바로 옆 연습 포지션 카드는 그 칸을
// 읽어 숏 손익을 뒤집는다. 같은 포지션을 두 화면이 반대 방향으로 그렸다 —
// 숏을 들고 「크래시 -60%」를 누르면 이익이 나야 하는데 손실이 적혔다.
//
// 방향 칸이 없으면 롱으로 읽는다. 연습 장부 자신이 그렇게 읽는다
// (`store.ts`: `pos.side === 'short' ? 'short' : 'long'`) — 여기서 다른
// 규칙을 쓰면 장부와 화면이 또 갈린다.

export type StressSide = 'long' | 'short';

export interface StressPosition {
  assetId: string;
  nameKr: string;
  entryPrice: number;
  qty: number;
  leverage: number;
  side: StressSide;
  invested?: number;
  type?: string;
}

/** 연습 장부 포지션 → 스트레스 테스트 입력. 방향은 장부의 규칙 그대로. */
export function practiceStressPositions(
  positions: ReadonlyArray<{ asset: string; qty: number; avgPrice: number; side?: string }>,
): StressPosition[] {
  return positions.map((p) => ({
    assetId: p.asset,
    nameKr: p.asset,
    entryPrice: p.avgPrice,
    qty: p.qty,
    leverage: 1,
    side: p.side === 'short' ? 'short' : 'long',
  }));
}

export function isShortStress(p: { side?: unknown; type?: unknown }): boolean {
  return p.type === 'short' || p.side === 'short';
}

/** 투자금액 (invested가 없으면 entryPrice×qty로 역산). */
export function stressInvested(p: { invested?: unknown; entryPrice?: unknown; qty?: unknown }): number {
  if (typeof p.invested === 'number' && isFinite(p.invested)) return p.invested;
  const ep = Number(p.entryPrice) || 0;
  const q = Number(p.qty) || 0;
  const v = ep * q;
  return isFinite(v) ? v : 0;
}

/** 가격이 `pricePct`% 움직였을 때의 손익 합. 숏은 부호가 반대다. */
export function stressedPnl(
  positions: ReadonlyArray<{ invested?: unknown; entryPrice?: unknown; qty?: unknown; side?: unknown; type?: unknown }>,
  pricePct: number,
): number {
  const move = pricePct / 100;
  return positions.reduce((s, p) => {
    const pnl = stressInvested(p) * move * (isShortStress(p) ? -1 : 1);
    return s + (isFinite(pnl) ? pnl : 0);
  }, 0);
}
