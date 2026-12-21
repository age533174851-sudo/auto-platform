// src/lib/market/index.test.ts
//
// **`src/lib/market/index.ts` 에는 시험이 하나도 없었다.** 이 파일 전까지
// `calcIchimokuScore` 를 부르는 코드는 있었지만 그 값이 맞는지 본 적은
// 없었다. 그래서 아래 고장이 그대로 있었다 (기준 SHA `163c3f33` 실측):
//
//   못 읽은 고가 한 개(NaN)가 섞인 120봉을 넣으면  ->  **-50점**
//
// -50 은 "하락 쪽" 이다. `Math.max(...highs)` 가 NaN 이 되어 비교가 전부
// 거짓이 되고, `spanA > spanB`·`tenkan > kijun` 두 줄이 각각 else 로
// 떨어져 -30, -20 을 더한 값이다. **못 읽은 것을 하락으로 적은 것**이고
// `CLAUDE.md` 의 "UNKNOWN 을 0으로 적지 않는다" 와 같은 꼴의 고장이다
// (이쪽은 0 이 아니라 음수로 적었다).
//
// 봉이 모자랄 때 이 함수는 예전에도 0 을 돌려줬다. 0 은 이 점수계에서
// **중립**이므로, 못 읽은 봉도 같은 자리로 보낸다.
import { test, eq, assert } from '../../test/harness';
import {
  calcIchimoku, calcIchimokuScore,
  ICHIMOKU_MIN_BARS, ICHIMOKU_CLOUD_MIN_BARS,
  type OHLCV,
} from './index';

/** 난수를 안 쓴다 — 빨간 줄을 재현할 수 없으면 시험이 아니다 */
function risingCandles(n: number): OHLCV[] {
  const out: OHLCV[] = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + i * 0.5;
    out.push({ t: 1700000000000 + i * 60000, o: c - 0.2, h: c + 1, l: c - 1, c, v: 1000 + i });
  }
  return out;
}

export function runMarketIchimokuTests() {
  console.log('[일목균형표 — 선 계산 한 곳 · 못 읽은 봉]');

  test('★ 봉이 52개 미만이면 선을 지어내지 않는다 (null)', () => {
    const c = risingCandles(ICHIMOKU_MIN_BARS - 1);
    eq(calcIchimoku(c.map(x => x.h), c.map(x => x.l)), null);
  });

  test('★ 52봉이면 선은 나오지만 구름은 아직 없다', () => {
    const c = risingCandles(ICHIMOKU_MIN_BARS);
    const lines = calcIchimoku(c.map(x => x.h), c.map(x => x.l));
    assert(lines != null, '52봉인데 선이 없다');
    eq(lines!.cloud, null);
  });

  test('★ 전환·기준·선행스팬2 가 손계산과 같다', () => {
    const c = risingCandles(120);
    const his = c.map(x => x.h), los = c.map(x => x.l);
    const mid = (p: number) => (Math.max(...his.slice(-p)) + Math.min(...los.slice(-p))) / 2;
    const l = calcIchimoku(his, los)!;
    assert(Math.abs(l.tenkan - mid(9))  < 1e-9, `전환선 ${l.tenkan}`);
    assert(Math.abs(l.kijun  - mid(26)) < 1e-9, `기준선 ${l.kijun}`);
    assert(Math.abs(l.spanB  - mid(52)) < 1e-9, `선행스팬2 ${l.spanB}`);
    assert(Math.abs(l.spanA - (l.tenkan + l.kijun) / 2) < 1e-9, `선행스팬1 ${l.spanA}`);
  });

  test('★ 구름은 26봉 전 값이다 — 지금 스팬으로 대신하지 않는다', () => {
    // 이 시험이 "전행 26" 을 잠근다. 상승 시계열에서 26봉 전 스팬은
    // 지금 스팬보다 **낮다**. 둘이 같으면 밀지 않은 것이다.
    const c = risingCandles(ICHIMOKU_CLOUD_MIN_BARS);
    const his = c.map(x => x.h), los = c.map(x => x.l);
    const l = calcIchimoku(his, los)!;
    assert(l.cloud != null, '78봉인데 구름이 없다');
    assert(l.cloud!.top < l.spanA,
      `구름 상단 ${l.cloud!.top} 이 지금 선행스팬1 ${l.spanA} 과 같다 — 26봉을 밀지 않았다`);

    // 26봉 전 자리에서 직접 계산한 값과 같아야 한다.
    const past = his.length - 26;
    const pMid = (p: number) => {
      const h = his.slice(past - p, past), lo = los.slice(past - p, past);
      return (Math.max(...h) + Math.min(...lo)) / 2;
    };
    const pastSpanA = (pMid(9) + pMid(26)) / 2;
    const pastSpanB = pMid(52);
    assert(Math.abs(l.cloud!.top    - Math.max(pastSpanA, pastSpanB)) < 1e-9, '구름 상단이 다르다');
    assert(Math.abs(l.cloud!.bottom - Math.min(pastSpanA, pastSpanB)) < 1e-9, '구름 하단이 다르다');
  });

  test('★ 못 읽은 고가가 섞이면 선을 내지 않는다 (null)', () => {
    const c = risingCandles(120);
    const his = c.map(x => x.h);
    his[119] = Number.NaN;
    eq(calcIchimoku(his, c.map(x => x.l)), null);
  });

  test('★ 고가·저가 개수가 다르면 맞춰 자르지 않고 거절한다', () => {
    const c = risingCandles(120);
    eq(calcIchimoku(c.map(x => x.h), c.map(x => x.l).slice(0, 119)), null);
    eq(calcIchimoku(null, null), null);
  });

  test('★ 상승 120봉의 점수는 +100 이다 (기존 동작 유지)', () => {
    eq(calcIchimokuScore(risingCandles(120)), 100);
  });

  test('★ 봉이 모자라면 0 (기존 동작 유지)', () => {
    eq(calcIchimokuScore(risingCandles(51)), 0);
  });

  test('★ 못 읽은 고가 한 개를 하락(-50)으로 적지 않는다', () => {
    // 기준 SHA 163c3f33 에서 이 값은 -50 이었다. 측정해서 넣은 숫자다.
    const c = risingCandles(120);
    const dirty = c.map((x, i) => (i === 119 ? { ...x, h: Number.NaN } : x));
    eq(calcIchimokuScore(dirty), 0);
  });

  test('★ 못 읽은 종가도 하락으로 적지 않는다', () => {
    const c = risingCandles(120);
    const dirty = c.map((x, i) => (i === 119 ? { ...x, c: Number.NaN } : x));
    eq(calcIchimokuScore(dirty), 0);
  });
}
