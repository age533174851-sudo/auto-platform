// src/lib/engine/paperExecution.ts
// 가상 체결(Paper) 엔진 — 실주문 없이 체결·손익을 계산한다.
// 손익 계산은 순수 함수로 분리해 검증 가능하게 유지한다.
import { paperFeeRate } from './paperPlan';
import { barPrice } from './exitRules';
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
  return side === 'LONG' ? price * (1 + s) : price * (1 - s);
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
  const priceDiff = fill.side === 'LONG'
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

// 현재가로 청산 조건 판정 (TP/SL/청산 중 무엇이 먼저 걸리는지)
// 보수적 판정: 같은 봉에서 SL과 TP가 동시에 걸리면 SL을 우선한다.
//
// **가격 칸은 `exitRules.barPrice` 하나로 읽는다 — 그것이 정본이다.**
//
// 같은 판단이 두 곳에 있었고 이미 갈려 있었다. `exitRules.exitOnBar`(모의
// 실행기가 실제로 부르는 쪽)는 세 칸을 전부 걸러 읽는데, 여기서는 날것으로
// 비교했다. `0` · `-1` · `null` 은 **값이 아니라 「구하지 못했다」는 표식**인데
// 비교 연산자가 그것을 0 으로 바꿔 준다. 2026-12-09 실측 (봉 high 101 / low 99,
// 나머지 두 칸은 이 봉에 안 걸리는 값으로 고정):
//
//     liquidationPrice 0 · -1 · null  → SHORT 가 LIQUIDATION    (정본: 안 걸림)
//     stopLoss         0 · -1         → SHORT 가 SL             (정본: 안 걸림)
//     takeProfit       0 · -1         → LONG  이 TP             (정본: 안 걸림)
//
// 즉 **청산가를 구하지 못한 숏은 첫 봉에서 전부 청산됐다고 적힌다.**
// `buildPaperPlan` 은 교차에서 잔고를 모르면 청산가를 `null` 로 내고,
// `PositionPlan.liquidationPrice` 가 `number` 라 장부에 `liq ?? 0` 으로
// 들어간다(`ledgerLiquidation.ts` 가 같은 경로를 적어 두었다).
//
// 지금 이 함수를 부르는 곳은 없다(저장소 전체 참조 1건 = 이 정의뿐).
// 그래서 **고장이 아니라 다음에 배선할 사람이 물려받을 함정**이고,
// 사본을 지우는 대신 정본을 쓰게 한다 — 판단이 두 벌이면 언젠가 또 갈린다.
export function checkExitTrigger(
  fill: PaperFill,
  price: { high: number; low: number; last: number }
): ExitReason | null {
  const isLong = fill.side === 'LONG';

  // 봉을 못 읽으면 **아무것도 판정하지 않는다.** 모르는 봉으로 청산을
  // 적으면 일어나지 않은 청산이 장부에 남는다.
  const high = barPrice(price?.high);
  const low = barPrice(price?.low);
  if (high == null || low == null) return null;

  const liq = barPrice(fill.liquidationPrice);
  const stop = barPrice(fill.stopLoss);
  const tp = barPrice(fill.takeProfit);

  // 1) 청산 먼저 확인 (가장 치명적)
  if (liq != null && (isLong ? low <= liq : high >= liq)) return 'LIQUIDATION';

  // 2) 손절 (같은 봉에서 익절과 겹치면 손절 우선 — 보수적)
  if (stop != null && (isLong ? low <= stop : high >= stop)) return 'SL';

  // 3) 익절
  if (tp != null && (isLong ? high >= tp : low <= tp)) return 'TP';

  return null;
}

// 미실현 손익 (열린 포지션 평가)
export function unrealizedPnl(fill: PaperFill, currentPrice: number): { pnl: number; pnlPct: number } {
  const priceDiff = fill.side === 'LONG'
    ? currentPrice - fill.fillPrice
    : fill.fillPrice - currentPrice;
  const pnl = priceDiff * fill.quantity - fill.entryFee;
  return { pnl, pnlPct: fill.margin > 0 ? (pnl / fill.margin) * 100 : 0 };
}
