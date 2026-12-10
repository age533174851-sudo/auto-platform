// src/lib/markets/bodyNumber.ts
//
// **요청 본문에서 수를 읽는 자리 하나.**
//
// 라우트들이 `Number(body.x)` 로 직접 읽고 있었다. `Number()` 는 수가
// 아닌 것도 수로 만든다 — 그래서 사용자가 보내지 않은 가격·수량이
// 계획에 들어갔다 (`/api/strategies/spot/plan` 에서 실제로 돌려 잰 값,
// main b1032e91):
//
//   { total:true, tranches:true, fromPrice:true, toPrice:true }
//     → `Number(true)` 가 1 이라 **1달러짜리 주문 1건을 가격 1 로** 계획했다
//   { fromPrice:'0x64', … }      → 가격 100 (16진수 글자가 수가 됐다)
//   { fromPrice:[100], … }       → 가격 100 (배열이 수가 됐다)
//   { takeProfit:true }          → "익절가(1)가 평균 매수가(100) 이하입니다"
//                                  — 거부는 됐지만 **사유가 거짓**이다.
//                                  수가 아니었던 것을 "낮은 값"으로 적었다
//
// 그래서 **수로 읽히는 것만** 수로 돌려준다. 못 읽으면 `null` 이고,
// 부르는 쪽이 400 으로 막고 어느 칸이었는지 적는다. 모르는 값을 0 이나
// 1 로 적지 않는다.
//
// 사람이 적는 꼴(자릿쉼표·퍼센트 기호)은 여기서 받지 않는다 — 그것은
// 화면이 받는 글이고, 이 함수가 보는 것은 **기계가 보낸 JSON** 이다.
// 전략 조건의 기준값은 다른 질문이라 다른 자리에서 읽는다.

/** 요청 본문 한 칸을 수로 읽는다. 못 읽으면 `null`. */
export function bodyNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;   // boolean · 배열 · 객체 · null · undefined
  const t = v.trim();
  // `Number()` 는 `'0x64'` · `'1e3'` · `''` · `' '` 까지 수로 돌려준다.
  // 본문 칸에 올 수 있는 꼴만 통과시킨다 — 나머지는 못 읽은 것이다.
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
