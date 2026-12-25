// src/lib/risk/binanceIncomeWindow.ts
//
// 일일·주간 손실 한도와 연패 잠금이 읽는 **바이낸스 손익 원장 한 구간.**
//
// 왜 따로 두나
// ────────────
// 한도 판정 두 곳(`dailyLossCheck.collectDailyLoss` ·
// `lossStreakCheck.collectStreakLimits`)이 같은 `/fapi/v1/income`을
// `startTime + limit=1000` 한 번으로 읽고, 받은 배열을 그대로 합산했다.
// 그 배열이 **구간 전부라는 증거가 없었다.**
//
//   ① **꽉 찬 한 쪽.** 1,000건을 받았으면 1,001번째가 있을 수 있다.
//      `startTime`만 주면 오래된 쪽부터 오므로 빠지는 것은 **가장 최근
//      줄**이다 — 방금 낸 손실이 한도와 연패에서 사라진다.
//   ② **못 읽은 줄.** `income`이나 `time`을 못 읽은 줄은 합산 함수가
//      조용히 건너뛴다. 건너뛴 그 줄이 큰 손실이었을 수 있다.
//
// 둘 다 **모자란 배열**이고, 모자란 배열은 null보다 나쁘다 — null은
// 막지만(unknown → 신규 진입 차단) 모자란 배열은 "덜 잃었다"로 통과한다.
//
// Gate 쪽(`gateFutures.getGateAccountBook`)은 이미 같은 두 가지를 null로
// 돌려준다. 바이낸스 쪽만 남아 있었다 — 경로가 둘인데 한쪽만 고친 것이다.
//
// 페이지를 넘겨 끝까지 읽는 일은 여기서 하지 않는다. 정렬·경계 중복을
// 응답으로 증명해야 하고(`ledger/incomePaging.ts` 참조) 그것은 거래소
// 실측이 필요한 변경이다. 지금은 **다 못 읽었다고 말하는 것**까지만 한다.

import { incomeTimeMsOf } from '../ledger/incomePaging';
import { positionAmountOrNull } from '../engine/closeEvidence';

/** 바이낸스 `/fapi/v1/income`의 `limit` 상한 */
export const BINANCE_INCOME_LIMIT = 1000;

/**
 * 받은 원장이 **그 구간 전부**일 때만 배열을 돌려준다. 아니면 null.
 *
 *   · 배열이 아니다                → null (못 읽음)
 *   · `limit`만큼 꽉 찼다          → null (뒤가 더 있을 수 있다)
 *   · 금액·시각을 못 읽은 줄이 있다 → null (그 줄이 손실이었을 수 있다)
 *
 * **정상적인 0은 허용한다.** 막아야 하는 것은 못 읽은 것이다.
 */
export function completeBinanceIncome(rows: unknown, limit: number): any[] | null {
  if (!Array.isArray(rows)) return null;
  if (!(Number.isFinite(limit) && limit > 0)) return null;
  if (rows.length >= limit) return null;
  for (const r of rows) {
    if (positionAmountOrNull((r as any)?.income) == null) return null;
    if (incomeTimeMsOf((r as any)?.time) == null) return null;
  }
  return rows;
}

/** 한도 판정용 원장 읽기. 구간 전부를 확인하지 못하면 null */
export async function readBinanceIncomeWindow(args: {
  apiKey: string; apiSecret: string; testnet: boolean; startTime: number;
}): Promise<any[] | null> {
  const { getFuturesIncome } = await import('@/lib/exchanges/binanceFutures');
  const rows = await getFuturesIncome(args.apiKey, args.apiSecret, args.testnet, {
    startTime: args.startTime, limit: BINANCE_INCOME_LIMIT,
  });
  return completeBinanceIncome(rows, BINANCE_INCOME_LIMIT);
}
