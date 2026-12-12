// src/lib/strategies/conditionValue.ts
//
// **조건의 기준값을 수로 읽는 자리 하나.**
//
// `StrategyCondition.value` 는 `number | string` 이다. 그런데 평가기
// (`src/lib/autotrade/engine.ts` 의 `evaluateCondition`) 는
// `typeof value === 'number'` 만 쓰고 그 밖은 **지표별 기본 임계값으로
// 갈아치운다.** 그래서 모델이 돌려준 `"70"` 은 경고 한 줄 없이 사라지고
// 사용자가 적은 조건이 다른 조건으로 돌았다 (main b1032e91 에서 실제로
// 평가기를 돌려 잰 값):
//
//   `{ indicator:'RSI', operator:'>=', value:'70' }` · RSI 35
//     → `expected ">= 30"` · **PASS** — 진입이 열린다
//   `{ indicator:'RSI', operator:'>=', value: 70 }`  · RSI 35
//     → `expected ">= 70"` · FAIL — 이것이 사용자가 적은 조건이다
//
// 수로 읽을 수 있으면 **그 수를** 돌려준다. 못 읽으면 `null` 이고,
// 부르는 쪽이 값을 비우고 **그것을 경고에 적는다.** 못 읽은 것을 0 으로도
// 기본값으로도 조용히 적지 않는다.
//
// 이 판단을 호출부마다 베끼지 않는다 — 기준값을 수로 읽어야 하는 자리는
// 모두 이 파일을 부른다.

/**
 * 조건 기준값을 수로 읽는다. 못 읽으면 `null`.
 *
 * `0` 과 음수도 값이다 — `PriceChange -3` 같은 조건이 있으므로 "양수만"
 * 으로 좁히지 않는다. 받아들이는 글자 꼴은 사람이 적는 만큼만이다:
 * 앞뒤 공백 · 자릿쉼표 · 뒤에 붙은 퍼센트 기호.
 *
 * **단위를 바꾸지 않는다** — `'70%'` 는 70 이다. 0.7 로 고쳐 적으면
 * 그것은 읽은 것이 아니라 지어낸 것이다.
 */
export function conditionThreshold(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.trim().replace(/,/g, '').replace(/[%％]$/, '').trim();
  if (t === '') return null;
  // `Number()` 는 `'0x1f'` · `'1e3'` · `' '` 까지 수로 돌려준다. 사용자가
  // 임계값으로 적을 꼴만 통과시킨다 — 나머지는 못 읽은 것이다.
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
