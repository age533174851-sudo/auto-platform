// src/lib/risk/barMarket.ts
//
// **이 심볼의 봉을 누구에게 물어야 하는가.**
//
// ★ 왜 이 파일이 생겼나 — 전략을 더해도 코인만 돌았다
// ──────────────────────────────────────────────────
// 모의 자동매매가 쓰는 봉 조회 경로는 하나다(`regimeCheck.fetchBars`).
// 그 하나가 주소에 `api.binance.com`을 글자로 박아 두고 있었다. 그래서
// `AAPL`·`SPY`로 봇을 켜면 HTTP 400이 나고 `null`이 되어, 봇은 **영원히
// 평가만 하고 진입하지 않았다.** 오류 화면도 없다 — 조용히 코인 전용이다.
//
// 전략 모듈을 몇 개 더 만들어도 이 줄 때문에 전부 코인에서만 돈다.
// 그래서 전략을 더하기 전에 **실패 지점부터 없앤다.**
//
// 모르면 길을 바꾸지 않는다
// ────────────────────────
// 분류를 틀리면 지금 돌고 있는 코인 봇의 봉이 다른 곳에서 오게 된다.
// 그건 조용히 틀리는 쪽이다. 그래서 **등록부가 증언하는 것만** 미국
// 주식·ETF로 보내고, 나머지는 `UNKNOWN`으로 두어 **지금까지와 같은 길**
// 로 보낸다. 모양만 보고 `BTC`를 세 글자 티커라며 주식으로 넘기지 않는다.

import { ASSETS, type AssetType } from '../../data/assets';
import { isCompletePair } from '../markets/instrumentRoute';
import type { Bar, BarInterval } from './bars';

export type BarMarket = 'CRYPTO' | 'US_EQUITY';
/** 증언이 없으면 `UNKNOWN`이다. **`UNKNOWN`을 미국 주식으로 적지 않는다.** */
export type BarMarketEvidence = BarMarket | 'UNKNOWN';

/**
 * 폴리곤 집계로 받을 수 있는 종류만. `index`는 **일부러 뺐다** —
 * 지수는 `I:SPX`처럼 다른 접두사를 쓰므로 티커를 그대로 보내면 빈 응답이
 * 온다. 한국·일본·중국·유럽 주식도 이 공급자 경로가 아니다.
 */
const US_EQUITY_TYPES: ReadonlySet<AssetType> = new Set<AssetType>(['stock', 'etf']);

const marketOfType = (t: AssetType | undefined): BarMarket | null =>
  t === 'coin' ? 'CRYPTO' : t && US_EQUITY_TYPES.has(t) ? 'US_EQUITY' : null;

const normalize = (raw: unknown): string =>
  String(raw ?? '').trim().toUpperCase().replace(/[/\-_]/g, '');

/**
 * 등록부에서 모은 심볼 → 시장. `id`와 `sym` 둘 다 키로 넣는다 —
 * 코인은 `id:'BTC'` · `sym:'BTC/USDT'`로 적혀 있고, 봇 설정에는 둘 중
 * 어느 쪽이든 들어올 수 있다.
 *
 * **두 줄이 서로 다른 시장을 말하면 그 키는 버린다.** 하나를 골라 두면
 * 그 순간부터 그 심볼은 틀린 공급자에게 간다.
 */
const REGISTRY: ReadonlyMap<string, BarMarket> = (() => {
  const seen = new Map<string, BarMarket | 'CONFLICT'>();
  for (const a of ASSETS) {
    const market = marketOfType(a?.t);
    if (!market) continue;
    for (const key of [normalize(a?.id), normalize(a?.sym)]) {
      if (!key) continue;
      const prev = seen.get(key);
      if (prev === undefined) seen.set(key, market);
      else if (prev !== market) seen.set(key, 'CONFLICT');
    }
  }
  const out = new Map<string, BarMarket>();
  for (const [k, v] of seen) if (v !== 'CONFLICT') out.set(k, v);
  return out;
})();

/** 등록부가 증언하는 심볼 수. 시험이 "등록부를 실제로 읽었는지" 본다. */
export const barMarketRegistrySize = (): number => REGISTRY.size;

export function barMarketOf(symbol: unknown): BarMarketEvidence {
  const key = normalize(symbol);
  if (!key) return 'UNKNOWN';
  const known = REGISTRY.get(key);
  if (known) return known;
  // 등록부에 없어도 **완성된 코인 쌍**은 바이낸스가 실제로 받는 형태다.
  // (`BTCUSDT` · `ETHBTC`. `BTC` 하나는 완성이 아니다 — 거기서 멈춘다.)
  if (isCompletePair(key)) return 'CRYPTO';
  return 'UNKNOWN';
}

export interface StockIntervalPlan {
  timespan: 'minute' | 'hour' | 'day' | 'week';
  multiplier: number;
}

/**
 * 미국 주식 공급자가 **실제로 서 주는** 주기만.
 *
 * `marketData.getStockCandles`는 모르는 주기를 `|| 'day'`로 삼켜서
 * **3분봉 봇에게 일봉을 준다.** 평가 쪽은 모르는 주기면 멈추는데
 * (`TIMEFRAME_UNKNOWN`), 여기서 조용히 일봉으로 바꿔 버리면 그 관문을
 * 지나가 버린다. 그래서 목록에 없는 주기는 **null이다.**
 */
const STOCK_INTERVAL_PLAN: Readonly<Partial<Record<BarInterval, StockIntervalPlan>>> = {
  '1m': { timespan: 'minute', multiplier: 1 },
  '5m': { timespan: 'minute', multiplier: 5 },
  '15m': { timespan: 'minute', multiplier: 15 },
  '1h': { timespan: 'hour', multiplier: 1 },
  '4h': { timespan: 'hour', multiplier: 4 },
  '1d': { timespan: 'day', multiplier: 1 },
  '1w': { timespan: 'week', multiplier: 1 },
};

export function stockIntervalPlan(interval: unknown): StockIntervalPlan | null {
  const key = String(interval ?? '') as BarInterval;
  return STOCK_INTERVAL_PLAN[key] ?? null;
}

/** 공급자가 서 주는 주기 목록. 화면·오류 문구가 같은 목록을 읽게 둔다. */
export const STOCK_BAR_INTERVALS: readonly BarInterval[] =
  Object.keys(STOCK_INTERVAL_PLAN) as BarInterval[];

/** 숫자만 숫자로 받는다. **`Number(null)`은 0이다** — 0을 값으로 적지 않는다. */
const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;

/**
 * 공급자의 OHLCV를 봉으로 바꾼다.
 *
 * **빈 배열은 `null`이다.** `getStockCandles`는 키가 없을 때도, 조회가
 * 실패했을 때도 `[]`를 돌려준다 — `[]`를 그대로 흘리면 "데이터 없음"과
 * "못 읽음"이 구분되지 않는다. 이 파일 상류(`regimeCheck`)가 고친 바로
 * 그 버그다.
 *
 * 한 줄이라도 수치가 깨졌거나 고가 < 저가면 **전체를 버린다.** 깨진 줄만
 * 빼면 지표가 한 칸씩 밀리고, 그건 조용히 틀린 신호가 된다.
 */
export function barsFromOhlcv(rows: unknown): Bar[] | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const out: Bar[] = [];
  for (const r of rows as Array<Record<string, unknown>>) {
    if (!r || typeof r !== 'object') return null;
    const bar: Bar = {
      openTime: num(r.t), open: num(r.o), high: num(r.h),
      low: num(r.l), close: num(r.c), volume: num(r.v),
    };
    const nums = [bar.openTime, bar.open, bar.high, bar.low, bar.close, bar.volume];
    if (!nums.every(Number.isFinite)) return null;
    if (bar.high < bar.low) return null;
    if (bar.open > bar.high || bar.open < bar.low) return null;
    if (bar.close > bar.high || bar.close < bar.low) return null;
    if (bar.volume < 0) return null;
    out.push(bar);
  }
  return out;
}

/**
 * 시간순인 봉 사이 **가장 짧은 양의 간격.** 중복·역순이면 null.
 *
 * 주식은 주말·장 마감으로 구멍이 난다. 그래서 "모든 간격이 같다"로는
 * 볼 수 없고, **한 장 안에서 이어진 간격**인 최소값으로 본다.
 */
export function minPositiveStepMs(bars: readonly Bar[]): number | null {
  let min: number | null = null;
  for (let i = 1; i < bars.length; i += 1) {
    const d = bars[i].openTime - bars[i - 1].openTime;
    if (!(d > 0)) return null;
    if (min === null || d < min) min = d;
  }
  return min;
}

/**
 * 받은 봉이 **요청한 주기의 봉인가.**
 *
 * 공급자가 1시간봉 요청에 일봉을 주는 일이 실제로 있다(Alpha Vantage
 * 되돌림은 `1h`를 `TIME_SERIES_DAILY`로 보낸다). 그걸 그대로 쓰면 화면엔
 * 1시간봉인데 일봉으로 판단하는 봇이 된다.
 *
 * **확인할 수 없으면 통과시키지 않는다** — 봉이 하나뿐이면 간격이 없다.
 */
export function spacingFitsInterval(bars: readonly Bar[], stepMs: number): boolean {
  if (!(stepMs > 0)) return false;
  const min = minPositiveStepMs(bars);
  if (min === null) return false;
  return min >= stepMs && min < stepMs * 2;
}
