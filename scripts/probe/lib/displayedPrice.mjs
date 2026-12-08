// scripts/probe/lib/displayedPrice.mjs
//
// **화면에 보이는 가격을 수로 읽는다.**
//
// 왜 필요한가
// ───────────
// 확인 창은 가격을 `fmtStatPrice`로 적는다. 1000 이상이면 천단위 구분자가
// 붙어 `3,000.00`이 된다. 그런데 **`Number('3,000.00')`은 NaN**이다.
//
// 그래서 `position-close.mjs`는 이렇게 적고 있었다:
//
//   } else if (Number(opened.values.ENTRY_PRICE) !== TARGET.fillPrice) {
//     bad(`진입가가 장부와 다릅니다 (${...} vs ${TARGET.fillPrice})`);
//
// 실제 CI 로그(run 46935870253 / job 143657307541):
//
//   ✗ 360x660: 진입가가 장부와 다릅니다 (3,000.00 vs 3000)
//   ✗ 390x844: 진입가가 장부와 다릅니다 (3,000.00 vs 3000)
//   ✗ 430x932: 진입가가 장부와 다릅니다 (3,000.00 vs 3000)
//
// `3,000.00`은 3000이다. **읽지 못한 것을 "장부와 다르다"로 적고 있었다** —
// 이 저장소가 반복해서 고쳐 온 그 모양이고, 이번에는 검사기 쪽이었다.
// 1000 미만(`150.0000`)은 구분자가 없어 우연히 통과했으므로, 깨지는 자리는
// 세 포지션 중 1000 이상인 것뿐이다(실측: 3000·60000 → NaN, 150 → 150).
//
// 무엇을 고치고 무엇을 안 고쳤나
// ──────────────────────────────
// 비교 자체(장부와 같은 수인가)는 그대로 둔다. **구분자만 떼고 수로 읽는다.**
// 그 밖의 글자가 섞이면 **못 읽은 것**이다 — 0으로도, "다르다"로도 적지
// 않는다. `fmtStatPrice`는 값이 없으면 `—`를 적는데, 그것도 못 읽은 것이다.
//
// 자릿수 묶음을 느슨하게 보지 않는다: `1,23,456`처럼 묶음이 틀린 글자는
// 거부한다. 화면이 그렇게 적었다면 그건 확인할 일이지 통과시킬 일이 아니다.

/** `en-US` 묶음 표기. 묶음은 정확히 3자리여야 한다 */
export const DISPLAYED_PRICE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

/**
 * 표시된 가격 → 수. 못 읽으면 `null`.
 *
 * @param {unknown} text 화면에서 읽은 글자
 * @returns {number | null}
 */
export function readDisplayedPrice(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!DISPLAYED_PRICE.test(s)) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}
