// src/lib/engine/paperExecution.ts
// 가상 체결(Paper) 엔진 — 실주문 없이 체결·손익을 계산한다.
// 손익 계산은 순수 함수로 분리해 검증 가능하게 유지한다.
import { paperFeeRate } from './paperPlan';
import { exitOnBar, exitSide } from './exitRules';
import type { PositionPlan } from './riskManager';

export type ExitReason = 'TP' | 'SL' | 'LIQUIDATION' | 'MANUAL' | 'REVERSE';

export interface PaperFill {
  side: 'LONG' | 'SHORT';
  entryPrice: number;      // 신호가 제시한 가격
  fillPrice: number;       // 슬리피지 반영 실제 체결가
  quantity: number;
  notional: number;
  leverage: number;
  margin: number;
  entryFee: number;
  stopLoss?: number;
  takeProfit?: number;
  liquidationPrice: number;
}

export interface PaperClose {
  exitPrice: number;
  exitReason: ExitReason;
  exitFee: number;
  grossPnl: number;        // 수수료 전
  realizedPnl: number;     // 수수료 후 (진입 수수료까지 차감)
  pnlPct: number;          // 증거금 대비 ROE %
  holdMs: number;
}

// 시장가 진입 시 슬리피지는 불리한 방향으로 적용한다 (낙관 편향 방지).
export function applySlippage(price: number, side: 'LONG' | 'SHORT', slippagePct: number): number {
  const s = slippagePct / 100;
  // **방향 표기를 정본으로 읽는다**(`exitRules.exitSide`).
  //
  // 예전에는 `side === 'LONG'` 글자 비교였다. `paper_positions.side` 는
  // `TEXT NOT NULL` 이고 CHECK 가 없어서(`010_paper_trading.sql:14`)
  // `'long'` 처럼 **표기만 다른 롱**이 숏으로 읽혔고, 그러면 슬리피지가
  // **유리한 쪽**으로 붙는다 — 이 함수 머리말이 막으려는 낙관 편향 그대로다.
  // 기준 SHA `b1032e91` 에서 실행: `'long'` · 100원 · 1% -> 99 (옳으면 101).
  return exitSide(side) === 'LONG' ? price * (1 + s) : price * (1 - s);
}

// 승인된 계획 → 가상 체결
export function simulateFill(
  plan: PositionPlan,
  signalEntryPrice: number,
  opts: { feeRatePct?: number; slippagePct?: number; stopLoss?: number; takeProfit?: number } = {}
): PaperFill {
  const feeRate = paperFeeRate(opts.feeRatePct);   // 편도 수수료 — 정본은 paperPlan
  const slippagePct = opts.slippagePct ?? 0.05;

  const fillPrice = applySlippage(signalEntryPrice, plan.side, slippagePct);
  // 명목가치는 계획대로 유지하고, 체결가 기준으로 수량을 다시 계산한다.
  const notional = plan.positionSize;
  const quantity = notional / fillPrice;
  const entryFee = notional * feeRate;

  return {
    side: plan.side,
    entryPrice: signalEntryPrice,
    fillPrice,
    quantity,
    notional,
    leverage: plan.leverage,
    margin: plan.requiredMargin,
    entryFee,
    stopLoss: opts.stopLoss,
    takeProfit: opts.takeProfit,
    liquidationPrice: plan.liquidationPrice,
  };
}

// 청산 손익 계산
export function computeClose(
  fill: PaperFill,
  exitPrice: number,
  exitReason: ExitReason,
  opts: { feeRatePct?: number; openedAt?: number; closedAt?: number } = {}
): PaperClose {
  const feeRate = paperFeeRate(opts.feeRatePct);

  // 방향별 손익: 롱은 오르면 이익, 숏은 내리면 이익
  //
  // **방향 표기를 정본으로 읽는다**(`exitRules.exitSide`). 예전에는
  // `fill.side === 'LONG'` 글자 비교였고, `'LONG'` 이 아닌 모든 것이 숏이었다.
  // 이 손익은 `paperStore.closePaperPosition` 이 **모의 장부와 계좌 잔고에
  // 그대로 적는다.** 그리고 그 호출부는 `side: pos.side` 로 DB 값을 날것으로
  // 넘긴다(`paperStore.ts:209`) — `paper_positions.side` 에는 CHECK 가 없다
  // (`010_paper_trading.sql:14`, 주석만 `-- LONG | SHORT`).
  //
  // 기준 SHA `b1032e91` 에서 실행 — 롱 진입 100 을 110 에 닫는다(실제 +10):
  //
  //     side 'LONG'                    -> realizedPnl  +10   ← 옳다
  //     side 'long' · 'Long' · ' LONG ' -> realizedPnl  -10   ← 부호가 반대다
  //
  // 이익이 손실로 장부에 남고 그 위에 모든 수치가 쌓인다.
  //
  // ⚠ 아직 남은 절반: `'SELL'` · `''` · `null` 처럼 **방향을 아예 모르는**
  // 값은 여기서 거부할 수 없다 — 이 함수는 `PaperClose` 를 반드시 돌려주고,
  // 거부는 호출부가 해야 한다(`paperStore` 가 `entryFee` 를 그렇게 막는다).
  // 그 파일은 열린 PR #379 · #380 이 잡고 있어 이 변경에서 건드리지 않았다.
  const priceDiff = exitSide(fill.side) === 'LONG'
    ? exitPrice - fill.fillPrice
    : fill.fillPrice - exitPrice;
  const grossPnl = priceDiff * fill.quantity;

  const exitNotional = exitPrice * fill.quantity;
  const exitFee = exitNotional * feeRate;

  // 순손익 = 총손익 - 진입수수료 - 청산수수료
  const realizedPnl = grossPnl - fill.entryFee - exitFee;
  const pnlPct = fill.margin > 0 ? (realizedPnl / fill.margin) * 100 : 0;

  const openedAt = opts.openedAt ?? Date.now();
  const closedAt = opts.closedAt ?? Date.now();

  return { exitPrice, exitReason, exitFee, grossPnl, realizedPnl, pnlPct, holdMs: Math.max(0, closedAt - openedAt) };
}

// 현재 호출부가 없는 호환 helper다. 실제 PAPER 실행 경로를 새로 배선하지 않는다.
// 가격과 우선순위는 실제 실행기가 쓰는 exitOnBar에 맡긴다. 설정 가격은
// 숫자 문자열도 허용하지만, 봉 가격은 숫자 타입만 받는 기존 계약을 보존한다.
// 이 helper는 청산·손절·익절 사유만 반환하고 시간 청산은 지원하지 않는다.
export function checkExitTrigger(
  fill: PaperFill,
  price: { high: number; low: number; last: number }
): ExitReason | null {
  const hit = exitOnBar({
    side: fill.side,
    entry: fill.fillPrice,
    stop: fill.stopLoss,
    takeProfit: fill.takeProfit,
    liquidation: fill.liquidationPrice,
    openedAt: 0,
  }, {
    t: 0,
    o: price?.last,
    h: price?.high,
    l: price?.low,
    c: price?.last,
  }, { maxHoldHours: 0 });

  if (hit?.reason === 'LIQUIDATION' || hit?.reason === 'SL' || hit?.reason === 'TP') {
    return hit.reason;
  }
  return null;
}

// 미실현 손익 (열린 포지션 평가)
export function unrealizedPnl(fill: PaperFill, currentPrice: number): { pnl: number; pnlPct: number } {
  // 방향은 정본으로 읽는다 — `computeClose` 와 같은 이유다(아래 주석).
  const priceDiff = exitSide(fill.side) === 'LONG'
    ? currentPrice - fill.fillPrice
    : fill.fillPrice - currentPrice;
  const pnl = priceDiff * fill.quantity - fill.entryFee;
  return { pnl, pnlPct: fill.margin > 0 ? (pnl / fill.margin) * 100 : 0 };
}
