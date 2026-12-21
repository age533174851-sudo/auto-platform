import type { Bar } from '../risk/bars';

export const PAPER_SWING_RECLAIM = 'swing-reclaim';
export const SWING_DAY_MS = 86_400_000;
export const SWING_MAX_HOLD_HOURS = 14 * 24;
const STOP_BUFFER = 0.002;
const MAX_STOP_DISTANCE = 0.05;
const REWARD_TO_RISK = 2;

export function planSwingReclaim(bars: readonly Bar[] | null | undefined, mark: number | null | undefined, nowMs: number) {
  if (mark == null || !Number.isFinite(mark) || mark <= 0) return { reason: '현재가를 확인하지 못했습니다' };
  if (!Number.isFinite(nowMs)) return { reason: '평가 시각을 확인하지 못했습니다' };
  const dayStart = Math.floor(nowMs / SWING_DAY_MS) * SWING_DAY_MS;
  const completed = (bars ?? []).filter(bar => bar.openTime < dayStart).slice(-21);
  if (completed.length !== 21 || completed.some((bar, index) =>
    bar.openTime !== dayStart - (21 - index) * SWING_DAY_MS)) {
    return { reason: '최근 21개 확정 일봉을 연속으로 확인하지 못했습니다' };
  }

  const signal = completed[20];
  const baseline = completed.slice(0, 20);
  const mean = baseline.reduce((sum, bar) => sum + bar.close, 0) / baseline.length;
  const floor = Math.min(...baseline.slice(-5).map(bar => bar.low));
  if (signal.close <= mean || signal.low >= floor || signal.close <= floor) {
    return { reason: '20일 평균 위에서 최근 5일 저점을 회복할 때까지 현금 대기' };
  }
  if (mark < floor) return { reason: '현재가가 회복한 저점 아래로 내려가 현금 대기' };
  const stopPrice = signal.low * (1 - STOP_BUFFER);
  const risk = mark - stopPrice;
  if (risk <= 0 || risk / mark > MAX_STOP_DISTANCE) return { reason: '손절 거리 5% 이내에서만 진입' };

  return {
    side: 'LONG' as const, reason: '확정 일봉이 최근 5일 저점을 회복했습니다',
    stopPrice, takeProfit: mark + risk * REWARD_TO_RISK, signalDay: dayStart,
  };
}
