// src/lib/markets/futuresNetQty.ts
//
// 현물·선물 비교 화면의 「선물 포지션」 한 칸 — 이 종목의 선물 **순수량**.
// LONG +, SHORT −. 모르면 null 이다 (`MarketCompare` 가 "확인 불가"로 그린다).
//
// 예전에는 `BottomDock` 안에 이 한 줄이 있었다:
//
//   positions.filter(p => p.symbol === id).reduce((s, p) => s + (Number(p.amount) || 0), 0)
//
// 두 가지가 틀렸다.
//
// 1. **Binance 는 `amount` 를 절댓값으로 보낸다** (`getFuturesPositions` 의
//    `amount: Math.abs(amt)` — 방향은 `side` 에만 있다). 그래서 숏 0.10 이
//    `LONG 0.10` 으로 적히고, 현물 0.15 + 숏 0.10 의 순노출이 +0.05 가 아니라
//    **+0.25** 로 나왔다. 헤지한 사람에게 "노출이 늘었다"고 말하는 화면이다.
// 2. **못 읽은 것이 「없음」이 됐다.** 수량을 못 읽은 줄(`NaN`·`null`)은 0 으로
//    더해졌고, Gate 가 `positionsReadable: false` 와 빈 목록을 보내도 0 —
//    화면은 「선물 포지션 없음」을 적었다. 확인한 적 없는 사실이다.
//
// 판단은 새로 적지 않는다. 방향은 포지션 카드가 쓰는 `derivePosition`
// (필드 → 부호 → 청산가 교차검증), 수량은 수 읽기 정본 `positionAmountOrNull`.
import { positionAmountOrNull } from '../engine/closeEvidence';
import { derivePosition } from './positionView';

/**
 * `/api/binance/futures/account` 응답에서 `symbol` 의 선물 순수량을 읽는다.
 *
 * - 응답이 없거나, 포지션을 못 읽었다고 했거나, 목록이 배열이 아니면 null.
 * - 종목을 못 읽은 줄이 하나라도 있으면 null — 그 줄이 찾는 종목일 수 있다.
 * - 찾는 종목 줄의 수량을 못 읽었거나, 수량이 0 이 아닌데 방향을 확정하지
 *   못했으면 null. 일부만 더한 합계는 어떤 포지션의 수량도 아니다.
 * - 찾는 종목 줄이 없으면 0 (조회는 성공했고 포지션이 없다).
 */
export function futuresNetQtyOf(acct: unknown, symbol: string): number | null {
  if (acct == null || typeof acct !== 'object') return null;
  const a = acct as any;
  // Gate 는 조회 실패 때 빈 목록과 함께 이 표시를 보낸다. 빈 목록만 보면 0건이다.
  if (a.positionsReadable === false) return null;
  if (!Array.isArray(a.positions)) return null;
  if (typeof symbol !== 'string' || symbol.trim() === '') return null;
  const want = symbol.trim().toUpperCase();

  let net = 0;
  for (const p of a.positions) {
    if (p == null || typeof p !== 'object') return null;
    const sym = (p as any).symbol;
    if (typeof sym !== 'string' || sym.trim() === '') return null;
    if (sym.trim().toUpperCase() !== want) continue;

    const amt = positionAmountOrNull((p as any).amount);
    if (amt == null) return null;
    if (amt === 0) continue;
    const v = derivePosition(p as any);
    if (!v.sideKnown) return null;
    net += v.side === 'SHORT' ? -Math.abs(amt) : Math.abs(amt);
  }
  return net;
}
