// src/lib/markets/stockOrderInput.ts
//
// **화면이 POST 전에 수로 바꾸면 서버 관문이 볼 원문이 남지 않는다.**
//
// `/api/stock/order` 는 수량을 `positionAmountOrNull` 정본으로 읽는다
// (그 라우트 주석이 "주문을 내는 쪽이 아니라 그리는 쪽에 관문이 있는
// 것이다"라고 적어 둔 그 수정이다). 그런데 `StockOrderPanel` 은
// `Number(qty)` 로 먼저 바꿔서 본문에 넣었다. main 9568d19a 에서 화면의
// 관문 순서를 그대로 돌려 확인한 것:
//
//   입력 '0x10'   → 화면 통과 → 본문 {"quantity":16}  → ORD_QTY "16" (16주)
//   입력 '0b1010' → 화면 통과 → 본문 {"quantity":10}  → ORD_QTY "10"
//   입력 '0o12'   → 화면 통과 → 본문 {"quantity":10}
//   가격 '0x10'   → 화면 통과 → 본문 {"price":16}
//
// 서버 정본은 그 글자들을 `null` 로 막는다. 막지 못한 이유는 **본문에
// 이미 평범한 숫자가 들어 있었기 때문**이다. 관문이 둘인데 앞의 것이
// 뒤의 것이 볼 증거를 지웠다 — 이 저장소가 "경로가 둘인데 한쪽만
// 고침"이라고 적어 둔 고장이다.
//
// 그래서 화면도 **같은 정본**으로 읽는다. 읽는 규칙을 여기서 다시 쓰지
// 않고 `positionAmountOrNull` 을 부른다.
//
// 상대 경로다 — 이 파일이 worker 빌드에 들어가도 깨지지 않아야 한다.
// worker 의 tsconfig 는 `@/` 별칭을 모른다.
import { positionAmountOrNull } from '../engine/closeEvidence';

/** 수량을 읽은 결과. **모름과 0 을 같은 칸에 넣지 않는다** */
export type StockQtyRead =
  | { kind: 'OK'; shares: number }
  /** 수로 읽지 못했다 — 0주로 대신 내지 않는다 */
  | { kind: 'UNREADABLE' }
  | { kind: 'NOT_POSITIVE'; value: number }
  /** 주식에 0.5주는 없다. 반올림해서 보내면 의도와 다른 수량이 나간다 */
  | { kind: 'NOT_WHOLE'; value: number };

export function stockOrderQty(raw: unknown): StockQtyRead {
  const n = positionAmountOrNull(raw);
  if (n == null) return { kind: 'UNREADABLE' };
  if (!(n > 0)) return { kind: 'NOT_POSITIVE', value: n };
  if (!Number.isInteger(n)) return { kind: 'NOT_WHOLE', value: n };
  return { kind: 'OK', shares: n };
}

export type StockPriceRead =
  | { kind: 'OK'; price: number }
  | { kind: 'UNREADABLE' }
  | { kind: 'NOT_POSITIVE'; value: number };

export function stockOrderPrice(raw: unknown): StockPriceRead {
  const n = positionAmountOrNull(raw);
  if (n == null) return { kind: 'UNREADABLE' };
  if (!(n > 0)) return { kind: 'NOT_POSITIVE', value: n };
  return { kind: 'OK', price: n };
}

/** 화면에 적을 한 줄. **무엇을 못 읽었는지 말한다** */
export function stockQtyMessage(r: StockQtyRead): string {
  switch (r.kind) {
    case 'OK': return '';
    case 'UNREADABLE':
      return '수량을 수로 읽지 못했습니다 — 0주로 대신 내지 않습니다. 10 처럼 십진수로 적어 주세요';
    case 'NOT_POSITIVE':
      return `주문 수량은 0보다 커야 합니다 (받은 값: ${r.value})`;
    case 'NOT_WHOLE':
      return `수량은 정수여야 합니다 (1주 단위) — 받은 값: ${r.value}`;
  }
}

export function stockPriceMessage(r: StockPriceRead): string {
  switch (r.kind) {
    case 'OK': return '';
    case 'UNREADABLE':
      return '지정가를 수로 읽지 못했습니다 — 시장가로 대신 내지 않습니다';
    case 'NOT_POSITIVE':
      return `지정가는 0보다 커야 합니다 (받은 값: ${r.value})`;
  }
}
