// src/lib/portfolio/allocationTrades.ts
//
// **잘린 거래 기록으로 배분하지 않는다.**
//
// `/api/portfolio/allocation`은 180일 청산 기록을 `.limit(5000)`으로,
// **오래된 것부터**(`closed_at` 오름차순) 읽는다. 상한에 닿으면 빠지는 것은
// **가장 최근 거래**다. 그런데 라우트는 잘렸다는 사실을 보지 않고 그 줄로
// 전략 통계·점수·배분을 만들었다 — 지금 성적이 아니라 반년 전 성적으로
// "활성 가능 / 기준 미달"을 적는 것이다. 최근에 무너진 전략이 자리를 받고,
// 최근에 살아난 전략이 표본 부족으로 밀린다.
//
// 그리고 같은 라우트는 응답이 목록이 아닐 때 `[]`로 바꿔 "거래 없음"으로
// 셌다. 못 읽은 것과 없는 것은 다르다.
//
// 판정은 여기 한 곳이다. **조회 상한과 판정이 같은 수를 쓴다** — 두 자리에
// 숫자를 따로 적으면 한쪽만 바뀌는 날 잘린 창이 전체로 둔갑한다
// (`paperClosedWindow.ts`와 같은 이유).
import { paperRowToTrade, type ClosedTrade } from './stats';

/** 배분용 청산 기록 조회 상한. 라우트의 `.limit()`이 이 값을 쓴다 */
export const ALLOCATION_TRADE_LIMIT = 5000;

export interface AllocationTradesOk { ok: true; trades: ClosedTrade[]; skipped: number }
export interface AllocationTradesFailed { ok: false; code: 'NOT_A_LIST' | 'TRUNCATED'; reason: string }
export type AllocationTradesRead = AllocationTradesOk | AllocationTradesFailed;

/**
 * 실패인가. `ok`만으로는 좁혀지지 않는 설정이라(strictNullChecks 꺼짐)
 * 다른 판정들(`paperScopeFailed` 등)과 같은 모양의 가드를 둔다.
 */
export function allocationTradesFailed(r: AllocationTradesRead): r is AllocationTradesFailed {
  return r?.ok !== true;
}

/**
 * 조회 결과를 배분에 쓸 수 있는 거래 목록으로 읽는다.
 *
 * 받은 줄 수가 상한에 **닿았으면** 더 있을 수 있으므로 쓰지 않는다 —
 * 오름차순 조회라 빠진 쪽이 최근 거래다. 상한을 못 읽어도 전체라고
 * 단정하지 않는다.
 */
export function readAllocationTrades(
  data: unknown,
  limit: number = ALLOCATION_TRADE_LIMIT,
): AllocationTradesRead {
  if (!Array.isArray(data)) {
    return { ok: false, code: 'NOT_A_LIST',
      reason: '거래 기록 응답이 목록이 아닙니다 — 거래가 없다는 뜻이 아닙니다' };
  }
  const cap = typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    ? Math.floor(limit) : null;
  if (cap == null || data.length >= cap) {
    return { ok: false, code: 'TRUNCATED',
      reason: cap == null
        ? '거래 기록 조회 상한을 알 수 없어 전체를 읽었는지 확인하지 못했습니다'
        : `거래 기록이 조회 상한(${cap}건)에 닿았습니다 — 가장 최근 거래가 빠졌을 수 있어 `
          + '지금 성적으로 배분하지 않습니다' };
  }
  const trades = data.map(paperRowToTrade).filter(Boolean) as ClosedTrade[];
  return { ok: true, trades, skipped: data.length - trades.length };
}
