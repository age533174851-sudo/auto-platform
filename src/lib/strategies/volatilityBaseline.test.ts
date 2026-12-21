// src/lib/strategies/volatilityBaseline.test.ts
//
// **이 숫자가 Risk Veto의 VOLATILITY_SPIKE 판정을 결정한다.**
// 틀리면 "변동성이 평소와 같다"가 되어 심판이 풀린다. 테스트는 0개였다.
//
// 실제로 났던 고장 — 틀린 값을 자신 있게 돌려줬다
// ───────────────────────────────────────────────
// `sort((a, b) => a - b)`에서 비교가 `NaN`이면 자리바꿈이 일어나지 않는다.
// 그래서 정렬이 **입력 순서에 따라 멈춘 채로** 끝나고 가운데에 엉뚱한
// 원소가 남는다 (기준 SHA `e510e35a`에서 실측):
//
//     median([5, 4, 3, 2, NaN])  → 4      ← {2,3,4,5}의 중앙값은 3.5다
//     median([1, NaN, 2, 3, 4])  → 2      ← 우연히 맞아 보인다
//
// `NaN`이 나오는 것보다 나쁘다. **그럴듯한 틀린 숫자**라서 아무도 모른다.
import { test, eq, assert } from '../../test/harness';
import { median, atrPctSeries, computeAtrBaseline } from './volatilityBaseline';

/** 60일치 매끈한 봉. 한 칸만 깨뜨려 대조군으로 쓴다. */
function bars(len: number) {
  const highs: number[] = [], lows: number[] = [], closes: number[] = [];
  for (let i = 0; i < len; i++) {
    const p = 100 + Math.sin(i) * 2;
    highs.push(p + 1); lows.push(p - 1); closes.push(p);
  }
  return { highs, lows, closes };
}
const near = (a: number, b: number, tol = 0.01) => Math.abs(a - b) <= tol;

export function runVolatilityBaselineTests() {
  console.log('[변동성 기준선 — 지어낸 기준선으로 움직이지 않는다]');

  test('중앙값은 홀수·짝수 둘 다 맞는다', () => {
    eq(median([1, 2, 3]), 2);
    eq(median([3, 1, 2]), 2);
    eq(median([2, 3, 4, 5]), 3.5);
    eq(median([5, 4, 3, 2]), 3.5);
  });

  // ★ 이것이 실제로 났던 고장이다. NaN 이 **순서를 무너뜨려** 틀린 원소가 남았다.
  test('★ 숫자가 아닌 값이 섞이면 틀린 원소를 돌려주지 않는다', () => {
    assert(Number.isNaN(median([5, 4, 3, 2, NaN])),
      'NaN 이 섞였는데 그럴듯한 숫자를 돌려줬다 — 기준 SHA에서는 4가 나왔다');
    assert(Number.isNaN(median([1, NaN, 2, 3, 4])), '같은 입력의 다른 순서');
    assert(Number.isNaN(median([NaN])), '');
    assert(Number.isNaN(median([1, 2, Infinity])), 'Infinity 도 기준선이 될 수 없다');
    assert(Number.isNaN(median([1, 2, -Infinity])), '');
  });

  // 숫자 칸에 문자열·null 이 들어오는 길은 실제로 있다 — 저장된 설정·JSON 본문.
  test('★ 숫자 칸의 문자열·null·undefined 도 숫자가 아니다', () => {
    for (const bad of ['3', '', null, undefined, true, {}] as unknown[]) {
      assert(Number.isNaN(median([1, 2, bad as number, 4, 5])), `${String(bad)} 를 숫자로 읽었다`);
    }
  });

  // 틀린 값을 막는 것이 **맞는 값을 막는 것**이 되지 않았는지 본다.
  test('★ 정상 표본은 그대로 계산한다 (대조군 — 못 쓰게 되지 않았다)', () => {
    eq(median([1.5, 1.6, 1.4, 1.5]), 1.5);
    const b = bars(60);
    const r = computeAtrBaseline(b.highs, b.lows, b.closes, { lookbackDays: 40 });
    eq(r.method, 'median');
    eq(r.sampleSize, 40);
    assert(near(r.baselineAtrPct, 2.388), `기준선이 바뀌었다: ${r.baselineAtrPct}`);
    assert(near(r.currentAtrPct, 2.307), `현재값이 바뀌었다: ${r.currentAtrPct}`);
    assert(near(r.ratio, 0.966), `비율이 바뀌었다: ${r.ratio}`);
  });

  test('빈 배열은 0이다 — 부르는 쪽이 `baseline > 0`으로 걸러낸다', () => {
    eq(median([]), 0);
  });

  test('표본이 모자라면 insufficient 라고 말한다 — 기준선을 지어내지 않는다', () => {
    const b = bars(20);
    const r = computeAtrBaseline(b.highs, b.lows, b.closes, { lookbackDays: 40 });
    eq(r.method, 'insufficient');
    assert(r.note.includes('최소'), r.note);
  });

  test('봉이 period+1 보다 적으면 시계열이 비어 있다', () => {
    const b = bars(10);
    eq(atrPctSeries(b.highs, b.lows, b.closes, 14).length, 0);
    const r = computeAtrBaseline(b.highs, b.lows, b.closes);
    eq(r.method, 'insufficient');
    eq(r.sampleSize, 0);
  });

  // ══════════════════════════════════════════════════════════════════
  // ⚠ 아래 셋은 **올바른 동작이 아니다.** 지금 동작을 기록해 둔 것이다.
  //
  // 고치면 `volAvailable`(= `method === 'median'`)이 바뀌고, 그것이
  // `tradingPipeline.ts:375`를 거쳐 Risk Veto 의 `VOLATILITY_DATA_MISSING`
  // fail-closed 경로를 켜므로 **고배율에서 차단 여부가 바뀐다.** 차단
  // 여부는 매매 정책이고 승인 사항이라 이 회차에서는 고치지 않았다.
  //
  // 고칠 때 이 시험들이 빨개진다 — 그때 **의도적으로** 고치는 것이 된다.
  // ══════════════════════════════════════════════════════════════════

  test('⚠ 현재 동작 기록: 봉 한 칸이 NaN 이면 method=median 인데 기준선이 NaN 이다', () => {
    const b = bars(60); b.highs[30] = NaN;
    const r = computeAtrBaseline(b.highs, b.lows, b.closes, { lookbackDays: 40 });
    // ⚠ 'insufficient' 여야 옳다. 그러면 Veto 가 fail-closed 로 막는다.
    eq(r.method, 'median');
    assert(Number.isNaN(r.baselineAtrPct), '기준선이 NaN 이어야 이 기록이 유효하다');
    // ⚠ 그리고 "평소와 같다"(1.0배)라고 말한다.
    eq(r.ratio, 1);
    assert(r.note.includes('NaN'), `note 에 NaN 이 그대로 나온다: ${r.note}`);
  });

  test('⚠ 현재 동작 기록: 종가가 0 이면 가격을 1 로 보아 ATR% 가 터진다', () => {
    const b = bars(60); b.closes[59] = 0;
    const r = computeAtrBaseline(b.highs, b.lows, b.closes, { lookbackDays: 40 });
    // `closes[i+1] || closes[last] || 1` 이 0 을 거짓으로 읽어 1 까지 떨어진다.
    eq(r.method, 'median');
    assert(r.currentAtrPct > 100, `현재 ATR% 가 ${r.currentAtrPct} — 100% 를 넘는다`);
    assert(r.ratio > 50, `비율이 ${r.ratio}배`);
  });

  test('⚠ 현재 동작 기록: lookbackDays 가 NaN 이면 clamp(20,60) 이 무력해진다', () => {
    const b = bars(60);
    const ok = computeAtrBaseline(b.highs, b.lows, b.closes, { lookbackDays: 40 });
    const broken = computeAtrBaseline(b.highs, b.lows, b.closes, { lookbackDays: NaN });
    eq(ok.sampleSize, 40);
    // ⚠ 40 이어야 옳다. NaN 이 clamp 를 통과해 **구간 전체**를 쓴다.
    assert(broken.sampleSize > ok.sampleSize,
      `NaN lookback 이 40 으로 떨어졌다면 이 기록을 지워야 한다: ${broken.sampleSize}`);
    eq(broken.sampleSize, 45);
  });
}
