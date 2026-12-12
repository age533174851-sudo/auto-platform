// src/lib/risk/barMarket.test.ts
//
// 이 시험이 막는 것: **코인 봇의 봉이 조용히 다른 곳에서 오는 것**, 그리고
// **주식 봇이 요청한 주기와 다른 봉으로 판단하는 것.**
//
// 둘 다 오류가 나지 않는다. 숫자만 조금 달라진 채로 계속 돈다.

import { test, eq, assert } from '../../test/harness';
import {
  barMarketOf, barMarketRegistrySize, stockIntervalPlan, STOCK_BAR_INTERVALS,
  barsFromOhlcv, minPositiveStepMs, spacingFitsInterval,
} from './barMarket';
import { BAR_INTERVALS } from './bars';
import { fetchUsEquityBars } from './regimeCheck';

const bar = (openTime: number, close = 100) =>
  ({ t: openTime, o: close, h: close, l: close, c: close, v: 1 });

export function runBarMarketTests() {
  console.log('[봉 공급자 가르기 — 전략을 더해도 코인만 돌던 이유]');

  test('등록부를 실제로 읽는다', () => {
    assert(barMarketRegistrySize() > 20, `등록부가 비었다: ${barMarketRegistrySize()}`);
  });

  test('코인은 id와 sym 둘 다로 찾는다', () => {
    eq(barMarketOf('BTC'), 'CRYPTO');        // 등록부 id
    eq(barMarketOf('BTC/USDT'), 'CRYPTO');   // 등록부 sym
    eq(barMarketOf('btcusdt'), 'CRYPTO');    // 봇 설정에 들어오는 형태
    eq(barMarketOf('ETH'), 'CRYPTO');
  });

  test('등록부에 없는 완성 쌍도 코인이다', () => {
    eq(barMarketOf('PEPEUSDT'), 'CRYPTO');
    eq(barMarketOf('ETHBTC'), 'CRYPTO');
  });

  test('미국 주식·ETF는 등록부가 증언할 때만이다', () => {
    eq(barMarketOf('AAPL'), 'US_EQUITY');
    eq(barMarketOf('NVDA'), 'US_EQUITY');
    eq(barMarketOf('SPY'), 'US_EQUITY');
    eq(barMarketOf('QQQ'), 'US_EQUITY');
  });

  test('★ 세 글자 코인을 모양만 보고 주식으로 넘기지 않는다', () => {
    // `BTC`는 완성 쌍이 아니지만 /^[A-Z]{1,5}$/에는 걸린다. 모양으로
    // 판단하면 지금 돌고 있는 코인 봇의 봉이 폴리곤으로 가 버린다.
    eq(barMarketOf('BTC'), 'CRYPTO');
    eq(barMarketOf('SOL'), 'CRYPTO');
    eq(barMarketOf('TON'), 'CRYPTO');
  });

  test('★ 모르는 심볼은 UNKNOWN이다 — 주식이라고 적지 않는다', () => {
    eq(barMarketOf('ZZZQ'), 'UNKNOWN');
    eq(barMarketOf('무언가'), 'UNKNOWN');
    eq(barMarketOf(''), 'UNKNOWN');
    eq(barMarketOf(null), 'UNKNOWN');
    eq(barMarketOf(undefined), 'UNKNOWN');
    eq(barMarketOf(123), 'UNKNOWN');
  });

  test('한국·일본·지수는 이 공급자 경로가 아니다', () => {
    // 등록부에 krstock·index로 적혀 있어도 US_EQUITY로 보내지 않는다.
    // 폴리곤 미국 집계로는 받을 수 없는 티커다.
    for (const s of ['005930', '삼성전자', 'SPX', 'KOSPI']) {
      assert(barMarketOf(s) !== 'US_EQUITY', `${s}를 미국 주식으로 보냈다`);
    }
  });

  test('공급자가 서 주는 주기만 계획이 나온다', () => {
    eq(stockIntervalPlan('1d')?.timespan, 'day');
    eq(stockIntervalPlan('1d')?.multiplier, 1);
    eq(stockIntervalPlan('4h')?.timespan, 'hour');
    eq(stockIntervalPlan('4h')?.multiplier, 4);
    eq(stockIntervalPlan('15m')?.multiplier, 15);
  });

  test('★ 모르는 주기를 일봉으로 삼키지 않는다', () => {
    // `getStockCandles`의 `tsMap[interval] || 'day'`가 하던 일이다.
    // 3분봉 봇이 일봉으로 판단하게 된다 — 평가 쪽 TIMEFRAME_UNKNOWN 관문을
    // 지나가 버린다.
    for (const i of ['3m', '30m', '2h', '6h', '8h', '12h', '3d']) {
      eq(stockIntervalPlan(i), null, `${i}에 계획이 나왔다`);
    }
    eq(stockIntervalPlan(''), null);
    eq(stockIntervalPlan(null), null);
  });

  test('공급 가능한 주기는 봉 주기 목록의 부분집합이다', () => {
    for (const i of STOCK_BAR_INTERVALS) {
      assert((BAR_INTERVALS as readonly string[]).includes(i), `${i}는 봉 주기가 아니다`);
      assert(stockIntervalPlan(i) !== null, `${i}에 계획이 없다`);
    }
  });

  test('OHLCV를 봉으로 바꾼다', () => {
    const bars = barsFromOhlcv([{ t: 1000, o: 1, h: 3, l: 0.5, c: 2, v: 7 }]);
    assert(bars !== null, '멀쩡한 줄을 버렸다');
    eq(bars!.length, 1);
    eq(bars![0].openTime, 1000);
    eq(bars![0].high, 3);
    eq(bars![0].low, 0.5);
    eq(bars![0].volume, 7);
  });

  test('★ 빈 배열은 "데이터 없음"이 아니라 못 읽은 것이다', () => {
    // `getStockCandles`는 키가 없을 때도 `[]`를 준다. `[]`를 흘리면
    // 국면 판정이 "데이터 부족"을 내고, 그건 조회 실패와 구분되지 않는다.
    eq(barsFromOhlcv([]), null);
    eq(barsFromOhlcv(null), null);
    eq(barsFromOhlcv(undefined), null);
    eq(barsFromOhlcv('[]'), null);
  });

  test('★ 수치가 깨진 줄이 있으면 전체를 버린다', () => {
    const good = { t: 1000, o: 1, h: 3, l: 0.5, c: 2, v: 7 };
    eq(barsFromOhlcv([good, { ...good, t: null }]), null);
    eq(barsFromOhlcv([good, { ...good, c: '2' }]), null);   // Number('2')로 받지 않는다
    eq(barsFromOhlcv([good, { ...good, v: undefined }]), null);
    eq(barsFromOhlcv([good, { ...good, h: Infinity }]), null);
    eq(barsFromOhlcv([good, null]), null);
  });

  test('★ 고가·저가가 어긋난 봉은 버린다', () => {
    eq(barsFromOhlcv([{ t: 1, o: 2, h: 1, l: 3, c: 2, v: 1 }]), null);   // 고가 < 저가
    eq(barsFromOhlcv([{ t: 1, o: 9, h: 3, l: 1, c: 2, v: 1 }]), null);   // 시가 > 고가
    eq(barsFromOhlcv([{ t: 1, o: 2, h: 3, l: 1, c: 9, v: 1 }]), null);   // 종가 > 고가
    eq(barsFromOhlcv([{ t: 1, o: 2, h: 3, l: 1, c: 2, v: -1 }]), null);  // 음수 거래량
  });

  test('거래량 0은 버리지 않는다 — 0은 "안 거래됨"이다', () => {
    const bars = barsFromOhlcv([{ t: 1, o: 2, h: 3, l: 1, c: 2, v: 0 }]);
    assert(bars !== null, '거래량 0인 봉을 버렸다');
    eq(bars!.length, 1);
    eq(bars![0].volume, 0);
  });

  test('최소 간격은 구멍을 건너뛴다', () => {
    const H = 3_600_000, D = 86_400_000;
    // 한 장 안에서 1시간 간격, 그다음 밤 사이 구멍
    const bars = barsFromOhlcv([bar(0), bar(H), bar(2 * H), bar(2 * H + D)])!;
    eq(minPositiveStepMs(bars), H);
  });

  test('봉이 하나면 간격이 없다', () => {
    eq(minPositiveStepMs(barsFromOhlcv([bar(0)])!), null);
    eq(minPositiveStepMs([]), null);
  });

  test('★ 1시간봉을 요청했는데 일봉이 오면 거른다', () => {
    const H = 3_600_000, D = 86_400_000;
    const daily = barsFromOhlcv([bar(0), bar(D), bar(2 * D)])!;
    eq(spacingFitsInterval(daily, H), false);
    eq(spacingFitsInterval(daily, D), true);
  });

  test('★ 간격을 확인할 수 없으면 통과시키지 않는다', () => {
    eq(spacingFitsInterval(barsFromOhlcv([bar(0)])!, 3_600_000), false);
    eq(spacingFitsInterval([], 3_600_000), false);
    eq(spacingFitsInterval(barsFromOhlcv([bar(0), bar(3_600_000)])!, 0), false);
    eq(spacingFitsInterval(barsFromOhlcv([bar(0), bar(3_600_000)])!, -1), false);
  });

  test('더 촘촘한 봉이 오면 거른다', () => {
    const H = 3_600_000;
    const minutely = barsFromOhlcv([bar(0), bar(60_000), bar(120_000)])!;
    eq(spacingFitsInterval(minutely, H), false);
  });

  // ── 배선: 주식 경로가 실제로 이 관문들을 지난다 ──
  //
  // 전역 `fetch`는 **덮지 않는다.** 이 하네스는 async 시험을 동시에 돌려서
  // 전역 스텁이 다른 시험으로 샌다 (regimeCheck.test.ts 머리말의 실측).
  // 그래서 공급자 함수만 바꿔 끼운다.
  const H = 3_600_000, D = 86_400_000;
  const rowsAt = (step: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ t: i * step, o: 2, h: 3, l: 1, c: 2, v: 1 }));

  test('주식 경로가 멀쩡한 봉을 돌려준다', async () => {
    const bars = await fetchUsEquityBars('AAPL', '1d', 5, async () => rowsAt(D, 5));
    assert(bars !== null, '멀쩡한 응답을 버렸다');
    eq(bars!.length, 5);
  });

  test('★ 공급자가 서 주지 않는 주기면 호출조차 하지 않는다', async () => {
    let called = 0;
    const bars = await fetchUsEquityBars('AAPL', '3m', 5, async () => { called += 1; return rowsAt(D, 5); });
    eq(bars, null);
    eq(called, 0, '모르는 주기로 공급자를 불렀다');
  });

  test('★ 빈 응답은 null이다 — 키가 없을 때도 []가 온다', async () => {
    eq(await fetchUsEquityBars('AAPL', '1d', 5, async () => []), null);
  });

  test('★ 1시간봉을 요청했는데 일봉이 오면 쓰지 않는다', async () => {
    // Alpha Vantage 되돌림이 실제로 하는 일이다.
    eq(await fetchUsEquityBars('AAPL', '1h', 5, async () => rowsAt(D, 5)), null);
    const ok = await fetchUsEquityBars('AAPL', '1h', 5, async () => rowsAt(H, 5));
    assert(ok !== null, '맞는 주기를 거부했다');
  });

  test('공급자가 던져도 null이다 — 예외를 위로 흘리지 않는다', async () => {
    eq(await fetchUsEquityBars('AAPL', '1d', 5, async () => { throw new Error('공급자 장애'); }), null);
  });

  test('중복 시각이 섞인 주식 봉은 공급자 경로에서 거부한다', async () => {
    eq(await fetchUsEquityBars('AAPL', '1h', 4,
      async () => [bar(0), bar(H), bar(H), bar(2 * H)]), null);
  });

  test('양의 간격도 있는 역순 주식 봉은 공급자 경로에서 거부한다', async () => {
    eq(await fetchUsEquityBars('AAPL', '1h', 5,
      async () => [bar(0), bar(2 * H), bar(H), bar(3 * H), bar(4 * H)]), null);
  });

  test('시간순인 주식 봉의 장 마감 간격은 그대로 허용한다', async () => {
    const bars = await fetchUsEquityBars('AAPL', '1h', 3,
      async () => [bar(0), bar(H), bar(H + D)]);
    assert(bars !== null, '시간순인 장 마감 간격을 거부했다');
    eq(bars![2].openTime, H + D);
  });

  test('★ 수치가 깨진 응답을 그대로 쓰지 않는다', async () => {
    eq(await fetchUsEquityBars('AAPL', '1d', 5,
      async () => [...rowsAt(D, 4), { t: 5 * D, o: 2, h: 3, l: 1, c: null, v: 1 }]), null);
  });
}
