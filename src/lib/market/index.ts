// ─────────────────────────────────────────────────────────────
// TRAIGO Market Analysis Engine
// Trend, volatility, momentum, sentiment scoring
// ─────────────────────────────────────────────────────────────

export type MarketCondition =
  | 'STRONG_BULLISH'
  | 'WEAK_BULLISH'
  | 'SIDEWAYS'
  | 'WEAK_BEARISH'
  | 'STRONG_BEARISH';

export type VolatilityLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';
export type TrendStrength   = 'STRONG' | 'MODERATE' | 'WEAK' | 'NONE';

export interface MarketScore {
  overall:       number;          // -100 to +100
  condition:     MarketCondition;
  trend:         TrendStrength;
  volatility:    VolatilityLevel;
  momentum:      number;          // -100 to +100
  fundingBias:   number;          // -100 (short bias) to +100 (long bias)
  volumeQuality: number;          // 0 to 100
  liquidationPressure: number;    // 0 (low) to 100 (extreme)
  components: {
    ema:        number;
    ichimoku:   number;
    volume:     number;
    funding:    number;
    volatility: number;
  };
  updatedAt: string;
}

export interface OHLCV {
  t: number; o: number; h: number; l: number; c: number; v: number;
}

// ── EMA calculation ────────────────────────────────────────────
export function calcEMA(data: number[], period: number): number[] {
  if (data.length < period) return [];
  const k   = 2 / (period + 1);
  const out: number[] = [data.slice(0, period).reduce((a, b) => a + b) / period];
  for (let i = period; i < data.length; i++) {
    out.push(data[i] * k + out[out.length - 1] * (1 - k));
  }
  return out;
}

// ── RSI ─────────────────────────────────────────────────────
export function calcRSI(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// ── ATR (Average True Range) ──────────────────────────────────
export function calcATR(candles: OHLCV[], period = 14): number {
  if (candles.length < period) return 0;
  const trs = candles.slice(-period - 1).map((c, i, arr) => {
    if (i === 0) return c.h - c.l;
    const prev = arr[i - 1].c;
    return Math.max(c.h - c.l, Math.abs(c.h - prev), Math.abs(c.l - prev));
  });
  return trs.reduce((a, b) => a + b) / trs.length;
}

// ── Volatility score ──────────────────────────────────────────
export function calcVolatilityLevel(candles: OHLCV[]): VolatilityLevel {
  if (candles.length < 14) return 'MEDIUM';
  const atr    = calcATR(candles);
  const price  = candles[candles.length - 1].c;
  const atrPct = price > 0 ? atr / price : 0;
  if (atrPct > 0.05)  return 'EXTREME';
  if (atrPct > 0.025) return 'HIGH';
  if (atrPct > 0.01)  return 'MEDIUM';
  return 'LOW';
}

// ── EMA trend score (-100 to +100) ───────────────────────────
export function calcEMATrendScore(closes: number[]): number {
  if (closes.length < 200) return 0;
  const ema20  = calcEMA(closes, 20);
  const ema50  = calcEMA(closes, 50);
  const ema200 = calcEMA(closes, 200);
  const price  = closes[closes.length - 1];

  let score = 0;
  const last20  = ema20[ema20.length - 1];
  const last50  = ema50[ema50.length - 1];
  const last200 = ema200[ema200.length - 1];

  // Price vs EMA
  if (price > last20)  score += 20;  else score -= 20;
  if (price > last50)  score += 20;  else score -= 20;
  if (price > last200) score += 20;  else score -= 20;

  // EMA alignment
  if (last20 > last50)  score += 20;  else score -= 20;
  if (last50 > last200) score += 20;  else score -= 20;

  return Math.max(-100, Math.min(100, score));
}

// ── 일목균형표 (Ichimoku) — 선 계산은 여기 한 곳에만 있다 ─────
//
// **왜 선 계산을 떼어내는가.** 이 선들은 두 곳에서 필요하다 —
// 시장 점수(`calcIchimokuScore`)와 **사용자 전략 평가기**
// (`src/lib/autotrade/engine.ts`의 `Ichimoku` 조건)다. 전략 빌더는
// '일목구름'을 고르게 해 두고(`INDICATOR_LABEL`) 평가기에는 분기가
// 없어서, 일목으로 만든 전략은 조건이 맞아도 **영원히 진입하지
// 않았다**(실측: `userStrategySignal`이 "평가기가 모르는 조건:
// Ichimoku"로 거부). 계산은 이미 여기 있었으니 **없던 것은 계산이
// 아니라 배선이다**(`CLAUDE.md` "만들어 놓고 배선을 안 함").
//
// 그래서 평가기에 같은 식을 한 벌 더 쓰지 않는다. `CLAUDE.md`:
// "로직을 복제하지 말고 같은 파일을 컴파일해서 쓴다."

/** 전환선 기간 */
export const ICHIMOKU_TENKAN = 9;
/** 기준선 기간 — 선행스팬을 앞으로 미는 칸 수와 같다 */
export const ICHIMOKU_KIJUN = 26;
/** 선행스팬2 기간 */
export const ICHIMOKU_SENKOU_B = 52;
/** 네 선을 다 만들려면 필요한 최소 봉 수 */
export const ICHIMOKU_MIN_BARS = ICHIMOKU_SENKOU_B;
/**
 * **지금 봉 자리의 구름**까지 보려면 필요한 봉 수 (52 + 26).
 *
 * 선행스팬은 이름 그대로 26봉 **앞에** 그려진다. 그래서 "가격이 구름
 * 위"를 지금 봉에서 판정하려면 26봉 전에 계산된 스팬이 필요하고,
 * 그 스팬이 52봉을 보므로 52 + 26 봉이 있어야 한다. 밀지 않은 스팬과
 * 비교하면 차트에 그려진 구름과 **다른 것을 보고** 판정하게 된다.
 */
export const ICHIMOKU_CLOUD_MIN_BARS = ICHIMOKU_SENKOU_B + ICHIMOKU_KIJUN;

export interface IchimokuLines {
  /** 전환선 (9봉 중간값) */
  tenkan: number;
  /** 기준선 (26봉 중간값) */
  kijun: number;
  /** 선행스팬1 = (전환 + 기준) / 2 — 26봉 **앞에** 그려질 값 */
  spanA: number;
  /** 선행스팬2 = 52봉 중간값 — 26봉 **앞에** 그려질 값 */
  spanB: number;
  /**
   * 지금 봉 자리에 그려져 있는 구름. 26봉 전에 계산된 스팬이다.
   * 봉이 `ICHIMOKU_CLOUD_MIN_BARS` 미만이면 `null` — **밀지 않은
   * 스팬으로 대신하지 않는다.**
   */
  cloud: { top: number; bottom: number } | null;
}

/**
 * 구간 중간값 `(최고가 + 최저가) / 2`.
 *
 * 봉 하나라도 못 읽었으면(`NaN`·`null`·문자열) **`null`을 돌려준다.**
 * 예전 `calcIchimokuScore`는 `Math.max(...)`를 그대로 써서 못 읽은
 * 고가 하나가 섞이면 모든 비교가 거짓이 되어 **-50점(하락 쪽)**이
 * 나왔다(실측). 못 읽은 것은 하락이 아니다.
 */
function ichimokuMid(
  highs: readonly unknown[], lows: readonly unknown[], period: number, end: number,
): number | null {
  if (!Number.isInteger(end) || end < period || period <= 0) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = end - period; i < end; i++) {
    const h = Number(highs[i]);
    const l = Number(lows[i]);
    if (!Number.isFinite(h) || !Number.isFinite(l)) return null;
    if (h > hi) hi = h;
    if (l < lo) lo = l;
  }
  const mid = (hi + lo) / 2;
  return Number.isFinite(mid) ? mid : null;
}

/**
 * 일목균형표의 선들. 못 만들면 `null`이다 — **0으로 메우지 않는다.**
 *
 * 고가·저가만 쓴다(종가는 선 계산에 들어가지 않는다). 길이가 다른
 * 두 배열은 짝이 안 맞는 것이므로 맞춰 자르지 않고 거절한다.
 */
export function calcIchimoku(
  highs: readonly unknown[] | null | undefined,
  lows: readonly unknown[] | null | undefined,
): IchimokuLines | null {
  if (!Array.isArray(highs) || !Array.isArray(lows)) return null;
  if (highs.length !== lows.length) return null;
  const n = highs.length;
  if (n < ICHIMOKU_MIN_BARS) return null;

  const tenkan = ichimokuMid(highs, lows, ICHIMOKU_TENKAN, n);
  const kijun  = ichimokuMid(highs, lows, ICHIMOKU_KIJUN, n);
  const spanB  = ichimokuMid(highs, lows, ICHIMOKU_SENKOU_B, n);
  if (tenkan == null || kijun == null || spanB == null) return null;
  const spanA = (tenkan + kijun) / 2;

  let cloud: { top: number; bottom: number } | null = null;
  if (n >= ICHIMOKU_CLOUD_MIN_BARS) {
    const past = n - ICHIMOKU_KIJUN;
    const pastTenkan = ichimokuMid(highs, lows, ICHIMOKU_TENKAN, past);
    const pastKijun  = ichimokuMid(highs, lows, ICHIMOKU_KIJUN, past);
    const pastSpanB  = ichimokuMid(highs, lows, ICHIMOKU_SENKOU_B, past);
    if (pastTenkan != null && pastKijun != null && pastSpanB != null) {
      const pastSpanA = (pastTenkan + pastKijun) / 2;
      cloud = {
        top:    Math.max(pastSpanA, pastSpanB),
        bottom: Math.min(pastSpanA, pastSpanB),
      };
    }
  }

  return { tenkan, kijun, spanA, spanB, cloud };
}

// ── Ichimoku cloud score (-100 to +100) ───────────────────────
export function calcIchimokuScore(candles: OHLCV[]): number {
  if (!Array.isArray(candles)) return 0;
  const lines = calcIchimoku(candles.map(c => c?.h), candles.map(c => c?.l));
  // 봉이 모자라거나 못 읽은 봉이 섞였다. 0은 이 함수에서 **중립**이고,
  // 봉 부족일 때 예전에도 0을 돌려줬다 — 하락 쪽으로 기울이지 않는다.
  if (!lines) return 0;
  const price = Number(candles[candles.length - 1]?.c);
  if (!Number.isFinite(price)) return 0;
  const { tenkan, kijun, spanA, spanB } = lines;

  let score = 0;
  if (price > spanA && price > spanB) score += 50;
  else if (price < spanA && price < spanB) score -= 50;

  if (spanA > spanB) score += 30; else score -= 30;
  if (tenkan > kijun) score += 20; else score -= 20;

  return Math.max(-100, Math.min(100, score));
}

// ── Volume quality score (0-100) ──────────────────────────────
export function calcVolumeScore(candles: OHLCV[]): number {
  if (candles.length < 20) return 50;
  const recent = candles.slice(-5).map(c => c.v);
  const avg20  = candles.slice(-20).map(c => c.v).reduce((a, b) => a + b) / 20;
  const avgRecent = recent.reduce((a, b) => a + b) / recent.length;
  const ratio = avg20 > 0 ? avgRecent / avg20 : 1;

  // Higher volume than average = better quality
  return Math.max(0, Math.min(100, 50 + (ratio - 1) * 30));
}

// ── Funding rate bias (-100 to +100) ─────────────────────────
export function calcFundingBias(fundingRate: number): number {
  // Positive rate = longs pay shorts → market is long-heavy → bearish signal
  // Negative rate = shorts pay longs → market is short-heavy → bullish signal
  return Math.max(-100, Math.min(100, -fundingRate * 10000));
}

// ── Overall market score ──────────────────────────────────────
export function calcMarketScore(
  candles: OHLCV[],
  fundingRate = 0.0001,
  btcDominance = 50,
): MarketScore {
  const closes = candles.map(c => c.c);

  const ema        = calcEMATrendScore(closes);
  const ichimoku   = calcIchimokuScore(candles);
  const volume     = calcVolumeScore(candles);
  const funding    = calcFundingBias(fundingRate);
  const rsi        = calcRSI(closes);
  const volLevel   = calcVolatilityLevel(candles);

  const volatilityScore = volLevel === 'HIGH' || volLevel === 'EXTREME' ? -20 : 0;

  // Momentum from RSI
  const momentum = (rsi - 50) * 2; // -100 to +100

  // Weighted overall score
  const overall = Math.round(
    ema * 0.35 +
    ichimoku * 0.25 +
    momentum * 0.15 +
    funding * 0.10 +
    (volume - 50) * 0.10 +
    volatilityScore * 0.05
  );

  // Classify condition
  let condition: MarketCondition;
  if (overall >= 50)       condition = 'STRONG_BULLISH';
  else if (overall >= 20)  condition = 'WEAK_BULLISH';
  else if (overall <= -50) condition = 'STRONG_BEARISH';
  else if (overall <= -20) condition = 'WEAK_BEARISH';
  else                     condition = 'SIDEWAYS';

  // Trend strength
  const absOverall = Math.abs(overall);
  const trend: TrendStrength =
    absOverall >= 60 ? 'STRONG' :
    absOverall >= 35 ? 'MODERATE' :
    absOverall >= 15 ? 'WEAK' : 'NONE';

  return {
    overall: Math.max(-100, Math.min(100, overall)),
    condition, trend,
    volatility:  volLevel,
    momentum:    Math.round(momentum),
    fundingBias: Math.round(funding),
    volumeQuality: Math.round(volume),
    liquidationPressure: 0, // populated from external data
    components: {
      ema:        Math.round(ema),
      ichimoku:   Math.round(ichimoku),
      volume:     Math.round(volume),
      funding:    Math.round(funding),
      volatility: volatilityScore,
    },
    updatedAt: new Date().toISOString(),
  };
}

// ── Fetch & analyze live BTC data from Binance ────────────────
//
// **읽지 못한 시장을 「횡보장 · 점수 0」으로 적지 않는다.**
//
// 예전에는 거래소에 닿지 못하면 중립 점수를 지어내 돌려줬다:
//   { overall: 0, condition: 'SIDEWAYS', volumeQuality: 50, updatedAt: <지금> }
// 이건 "모른다"가 아니라 **"재 보니 횡보장이더라"** 라는 말이다. 게다가
// `updatedAt`에 방금 시각이 붙어서 화면은 그것을 **방금 측정한 값**으로
// 그린다. 거래량 품질 50도 "평균"이라는 측정값이지 "모름"이 아니다.
//
// 그래서 못 읽으면 점수를 만들지 않고 **못 읽었다는 사실과 이유**만
// 돌려준다. 그려야 할지 말지는 화면이 정한다.
export type MarketScoreRead =
  | { ok: true;  score: MarketScore }
  | { ok: false; reason: string };

export async function fetchMarketScore(symbol = 'BTCUSDT'): Promise<MarketScoreRead> {
  let candles: OHLCV[];
  try {
    const r = await fetch(
      `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=4h&limit=210`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!r.ok) {
      return { ok: false, reason: `거래소가 봉 데이터를 주지 않았습니다 (HTTP ${r.status})` };
    }
    const raw: any[][] = await r.json();
    if (!Array.isArray(raw) || raw.length === 0) {
      return { ok: false, reason: '거래소가 돌려준 봉 목록을 읽지 못했습니다' };
    }
    candles = raw.map(k => ({
      t: k[0], o: parseFloat(k[1]), h: parseFloat(k[2]),
      l: parseFloat(k[3]), c: parseFloat(k[4]), v: parseFloat(k[5]),
    }));
  } catch (e: any) {
    return { ok: false, reason: `거래소에 닿지 못했습니다 (${e?.name === 'TimeoutError' ? '응답 시간 초과' : '연결 실패'})` };
  }

  // 펀딩비는 못 읽어도 봉 점수는 낼 수 있다 — **다만 기본값을 쓴다는 것을
  // 숨기지 않기 위해** 여기서만 기본값을 쓰고, 봉은 위에서 이미 fail-closed다.
  let fundingRate = 0.0001;
  try {
    const fr = await fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`, { signal: AbortSignal.timeout(3000) });
    if (fr.ok) {
      const fd = await fr.json();
      const n = parseFloat(fd?.lastFundingRate ?? '');
      if (Number.isFinite(n)) fundingRate = n;
    }
  } catch {}

  return { ok: true, score: calcMarketScore(candles, fundingRate) };
}

