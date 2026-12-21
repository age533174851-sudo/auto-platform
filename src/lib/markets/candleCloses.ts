// src/lib/markets/candleCloses.ts
//
// `/api/market/candles` 응답에서 **지표가 쓸 종가**를 읽는 한 곳.
//
// 왜 이 판정을 한 곳에 두나
// ─────────────────────────
// 봉을 받는 화면이 늘어날 때마다 "못 받았을 때 무엇을 그리나" 를 각자
// 정하면, 한쪽은 빈 배열로 지표를 돌리고 다른 쪽은 값을 지어낸다. 실제로
// `AdaptiveLeveragePanel` 은 **아예 받지도 않고** 종목 이름으로 만든
// 사인파를 "시장" 으로 썼다 (아래 실측).
//
// 규칙은 하나다 — **못 읽은 것을 빈 배열이나 0 으로 적지 않는다.**
// 빈 배열을 넘기면 `computeATR` 이 0 을 돌려주고, 0 은 "변동성 없음" 이라는
// 멀쩡한 숫자라서 화면이 "변동성 안정(ATR 0.0%)" 을 단정한다.
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

export interface CandleClosesRead {
  /** 지표를 계산할 종가, 오래된 것부터. **못 읽었으면 `null`**(빈 배열이 아니다) */
  closes: number[] | null;
  /** 못 읽은 이유. 읽었으면 `''` */
  reason: string;
}

const fail = (reason: string): CandleClosesRead => ({ closes: null, reason });

/**
 * `/api/market/candles` 의 응답 본문에서 종가를 읽는다.
 *
 * @param payload 라우트가 돌려준 JSON 그대로 (`ok` · `bars` · `message`)
 * @param opts.min 지표가 필요로 하는 최소 봉 수. 모자라면 **읽지 않은 것으로 둔다** —
 *   모자란 창으로 낸 지표는 "대충 맞는 값" 이 아니라 다른 값이다.
 */
export function closesFromCandles(payload: unknown, opts?: { min?: number }): CandleClosesRead {
  const min = opts?.min ?? 2;
  if (payload == null || typeof payload !== 'object') {
    return fail('봉 응답을 읽지 못했습니다 — 봉이 없다는 뜻이 아닙니다');
  }
  const p = payload as Record<string, unknown>;
  if (p.ok !== true) {
    // 라우트가 적어 준 이유를 그대로 옮긴다. 일반 문구로 덮으면 어느
    // 단계에서 막혔는지 화면에서 알 수 없다.
    const msg = typeof p.message === 'string' && p.message.trim() !== ''
      ? p.message.trim()
      : typeof p.error === 'string' && p.error.trim() !== ''
        ? p.error.trim()
        : '봉을 받지 못했습니다';
    return fail(msg);
  }
  const bars = p.bars;
  if (bars == null || typeof bars !== 'object') {
    return fail('봉을 받지 못했습니다 — 봉이 없다는 뜻이 아닙니다');
  }
  const raw = (bars as Record<string, unknown>).closes;
  if (!Array.isArray(raw)) {
    return fail('종가 목록을 읽지 못했습니다 — 봉이 없다는 뜻이 아닙니다');
  }

  // 한 칸이라도 수가 아니면 **그 창 전체를 쓰지 않는다.** 깨진 칸을 빼고
  // 계산하면 봉 간격이 달라진 창이 되고, 그 창의 ATR 은 다른 값이다.
  const closes: number[] = [];
  let unreadable = 0;
  for (const v of raw) {
    const n = positionAmountOrNull(v);
    if (n == null || n <= 0) { unreadable++; continue; }
    closes.push(n);
  }
  if (unreadable > 0) {
    return fail(`종가를 읽지 못한 봉이 ${unreadable}개 있어 지표를 내지 않았습니다`);
  }
  if (closes.length < min) {
    return fail(`봉이 ${closes.length}개뿐이라 지표를 내지 않았습니다 (최소 ${min}개)`);
  }
  return { closes, reason: '' };
}
