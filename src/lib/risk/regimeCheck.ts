// src/lib/risk/regimeCheck.ts
//
// 국면 판정에 넣을 **실제 봉**을 받아온다.
//
// 판정은 regimeGate.ts(순수)가 하고 여기서는 시세만 읽는다. 나눠 두는 이유는
// 판정에 테스트를 붙이기 위해서다 — 봉이 모자랄 때 '횡보 · 진입 허용'이
// 나오던 버그가 정확히 그 자리에서 났다.
//
// 실패는 빈 배열로 덮지 않는다
// ────────────────────────────
// 시세를 못 받으면 `null`이다. `[]`로 돌려주면 `detectRegime`이 '판정 불가'를
// 내주기는 하지만, '조회 실패'와 '데이터 없음'을 구분할 수 없어진다.

import { judgeRegime, readRegimeFilter, type RegimeGateVerdict, type RegimeFilterMode } from './regimeGate';
import { parseKlines, closesOf, DEFAULT_BAR_INTERVAL, type Bar, type BarInterval } from './bars';
import { barMarketOf, stockIntervalPlan, barsFromOhlcv, spacingFitsInterval } from './barMarket';
import { intervalMs } from '../markets/venueBars';
import { getStockCandles } from '../marketData';

/**
 * 공개 엔드포인트라 키가 없어도 읽는다. 못 받으면 null.
 *
 * **봉을 통째로 돌려준다.** 예전에는 같은 응답에서 종가 하나만 꺼내고
 * 고가·저가·거래량을 버렸다 — 같은 요청, 같은 바이트인데 버린 것이다.
 * 그래서 오더블록·FVG·유동성 사냥·거래량 확인 돌파를 쓸 수가 없었다.
 */
export async function fetchBars(
  symbol: string, interval: BarInterval = DEFAULT_BAR_INTERVAL, limit = 120,
): Promise<Bar[] | null> {
  // **미국 주식·ETF는 바이낸스에 없다.** 예전에는 이 함수가 주소에
  // `api.binance.com`을 글자로 박아 두고 있어서 `AAPL`·`SPY`로 봇을 켜면
  // HTTP 400 → `null`이 되었고, 봇은 영원히 평가만 하고 진입하지 않았다.
  // 전략 모듈을 몇 개 더 만들어도 이 줄 때문에 전부 코인에서만 돈다.
  //
  // **등록부가 증언하는 심볼만** 주식 공급자로 보낸다. 모르는 심볼
  // (`UNKNOWN`)은 지금까지와 **같은 길**로 보낸다 — 분류를 틀려서 돌고 있는
  // 코인 봇의 봉이 조용히 다른 곳에서 오게 만들지 않는다.
  if (barMarketOf(symbol) === 'US_EQUITY') return fetchUsEquityBars(symbol, interval, limit);
  return fetchBinanceBars(symbol, interval, limit);
}

async function fetchBinanceBars(
  symbol: string, interval: BarInterval, limit: number,
): Promise<Bar[] | null> {
  try {
    const r = await fetch(
      `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}`
      + `&interval=${encodeURIComponent(interval)}&limit=${limit}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!r.ok) return null;
    return parseKlines(await r.json());
  } catch { return null; }
}

/**
 * 미국 주식·ETF 봉. 공급자 사슬(폴리곤 → Alpha Vantage)은
 * `marketData.getStockCandles` **한 곳**에 있다 — 여기서 주소를 다시 적지
 * 않는다.
 *
 * 그 함수가 하지 않는 두 가지를 여기서 막는다:
 *
 * 1. **모르는 주기를 일봉으로 삼킨다** (`tsMap[interval] || 'day'`).
 *    3분봉 봇이 일봉으로 판단하게 된다 — 평가 쪽의 `TIMEFRAME_UNKNOWN`
 *    관문을 조용히 지나가 버린다. 서 주는 주기가 아니면 **null이다.**
 * 2. **실패를 `[]`로 덮는다.** 키가 없을 때도, 조회가 실패했을 때도 `[]`다.
 *    이 파일 머리말이 말하는 바로 그 버그다 — `[]`를 흘리면 '조회 실패'와
 *    '데이터 없음'을 구분할 수 없다.
 *
 * 받은 뒤에도 **간격을 재서** 요청한 주기의 봉인지 확인한다. Alpha Vantage
 * 되돌림은 `1h` 요청에 일봉을 보낸다 — 그대로 쓰면 화면엔 1시간봉인데
 * 일봉으로 판단하는 봇이 된다.
 */
export async function fetchUsEquityBars(
  symbol: string, interval: BarInterval, limit: number,
  /**
   * 봉 공급자. 기본은 정본 사슬이고, **시험만 바꿔 끼운다.**
   *
   * 전역 `fetch`를 덮지 않는 이유는 이 파일 시험의 머리말에 적혀 있다 —
   * 하네스가 async 시험을 동시에 돌려서 스텁이 다른 시험으로 샜고, 실제로
   * 기존 시험 두 건을 깨뜨렸다.
   */
  candles: (t: string, i: string, l: number) => Promise<unknown> = getStockCandles,
): Promise<Bar[] | null> {
  if (!stockIntervalPlan(interval)) return null;
  const stepMs = intervalMs(interval);
  if (stepMs === null) return null;
  try {
    const rows = await candles(String(symbol ?? '').trim().toUpperCase(), interval, limit);
    const bars = barsFromOhlcv(rows);
    if (!bars) return null;
    return spacingFitsInterval(bars, stepMs) ? bars : null;
  } catch { return null; }
}

/**
 * 일봉만 쓰는 호출자를 위한 얇은 겉면.
 *
 * **주기는 호출자가 고른다.** 전에는 주소에 `interval=1d`가 글자로 박혀
 * 있어서 전략 일곱 개가 전부 일봉 하나에 묶였다. 스캘핑과 스윙은 같은
 * 전략을 다른 주기로 보는 것인데, 주기를 고를 수 없으면 둘이 같은 기계다.
 */
export async function fetchDailyBars(
  symbol: string, limit = 120,
): Promise<Bar[] | null> {
  return fetchBars(symbol, '1d', limit);
}

/**
 * 종가만 필요한 호출자를 위한 얇은 겉면.
 *
 * **받아오는 길은 하나다.** 두 함수가 각자 fetch하면 같은 회차에서 서로
 * 다른 봉을 보게 되고, 그러면 국면과 전략이 다른 시세로 판단한다.
 */
export async function fetchDailyCloses(
  symbol: string, limit = 120,
): Promise<number[] | null> {
  return closesOf(await fetchDailyBars(symbol, limit));
}

export interface RegimeFacts {
  verdict: RegimeGateVerdict;
  mode: RegimeFilterMode;
  /** 설정 오타 등 알려야 할 것 */
  note: string;
  /** 필터가 켜져 있는가 — 체크리스트에 항목을 넣을지 정한다 */
  enabled: boolean;
  /**
   * 이 판정에 쓴 봉 전체. **못 받았으면 null** — 빈 배열이 아니다.
   *
   * 호출자가 `closes`만 넘긴 경우에도 null이다. 종가만 가지고 고가·저가를
   * 지어낼 수는 없고, 지어내면 봉이 필요한 전략이 거짓 신호를 낸다.
   */
  bars: Bar[] | null;
}

/**
 * 지금 국면과 그 판정.
 *
 * `closes`를 넘기면 그것을 쓴다 (호출자가 이미 일봉을 받아 둔 경우 —
 * daily-ladder가 그렇다). 없으면 여기서 받아온다.
 */
export async function collectRegime(args: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  closes?: number[] | null;
  /**
   * 어느 주기의 봉으로 볼 것인가. **기본은 일봉** — 지금까지 돌던 그것이다.
   *
   * 국면 판정(EMA 20/60 · ATR · 박스)은 주기와 무관한 식이지만, 그 뜻은
   * 주기에 달려 있다. 1분봉의 "상승 추세"와 일봉의 "상승 추세"는 다른
   * 사실이다 — 그래서 봇 이름에 주기를 넣어 기록을 섞지 않는다.
   */
  interval?: BarInterval;
  env?: (k: string) => string | undefined;
}): Promise<RegimeFacts> {
  const { mode, note } = readRegimeFilter(args.env ?? ((k) => process.env[k]));

  // 호출자가 종가를 이미 들고 있으면 그것을 쓴다(daily-ladder가 그렇다).
  // 그때는 봉이 없으므로 `bars`는 null이다 — 종가로 고가·저가를 지어내지 않는다.
  const bars = args.closes !== undefined
    ? null
    : await fetchBars(args.symbol, args.interval ?? DEFAULT_BAR_INTERVAL);
  const closes = args.closes !== undefined ? args.closes : closesOf(bars);

  return {
    verdict: judgeRegime(closes, args.side, mode),
    mode, note,
    enabled: mode !== 'off',
    bars,
  };
}
