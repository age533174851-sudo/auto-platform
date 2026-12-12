// src/lib/autotrade/engine.ts
// 시그널 평가 엔진 — 가격 시계열에서 지표 계산 + 조건 매칭
//
// ★ 고친 고장 두 가지 — 둘 다 "사용자가 만든 전략이 안 돈다"로 보였다
// ═════════════════════════════════════════════════════════════════
//
// ① 화면이 고르게 해 주는 지표 12개 중 6개가 평가 분기가 없었다.
//
//    기준 SHA 308365d3 에서 직접 재서:
//      죽은 지표 6개: MACD, BB, FundingRate, Ichimoku, Stochastic, ATR
//
//    ATR 은 특히 — `buildSnapshot` 이 계산해서 스냅샷에 **넣어 놓고**
//    읽는 분기가 없어 버리고 있었다.
//
//    **일목구름도 같은 꼴이었다**(기준 SHA 163c3f33 에서 실측).
//    `src/lib/market/index.ts` 의 `calcIchimokuScore` 가 전환·기준·
//    선행스팬을 이미 계산하고 있었는데, 이 평가기는
//    "계산이 아직 없습니다" 로 UNSUPPORTED 를 돌려줬다. 그래서 일목으로
//    만든 사용자 전략은 조건이 맞아도 **영원히 진입하지 않았다** —
//    서버 모의 봇(#919)이 "평가기가 모르는 조건: Ichimoku" 로 거부했다.
//    없던 것은 계산이 아니라 **배선**이다.
//
// ② `checkComparison` 이 모르는 연산자를 **조용히 `<=` 로** 처리했다.
//
//    화면은 연산자 15개를 전부 고르게 한다(StrategyBuilderPage 926행).
//    `checkComparison` 이 아는 것은 5개(`<=` `<` `>=` `>` `==`)다.
//    나머지 10개는 `default:` 로 떨어져 `<=` 가 됐다. 측정값:
//
//      RSI = 100.0 일 때  "RSI 70 상향 돌파"  ->  pass=false
//
//    100 은 70 위다. 사용자가 고른 뜻으로는 **참**인데 거짓이 나왔다.
//    `100 <= 70` 을 계산했기 때문이다. 조용히 **정반대**로 돈 것이다.
//
//    `CLAUDE.md`: "사용자가 만든 전략의 진입조건을 자동으로 낮추지 않는다."
//    모르는 연산자를 아는 연산자로 바꿔 치는 것은 조건을 바꾸는 것이다.
//    이제 **모르면 모른다고 한다**(`UNSUPPORTED`).

import type { StrategyCondition } from '@/lib/strategies/types';
// **상대경로여야 한다.** 위의 `import type` 은 컴파일 때 지워져서 require 가
// 생기지 않지만, 값을 들이는 이 줄은 런타임 require 를 만든다.
// `scripts/test-paper-runtime.mjs` 는 자체 `.ts` 훅으로 이 파일을 컴파일하면서
// `@/` 별칭을 바꿔 주지 않는다 — 별칭으로 적으면 모의매매 런타임 시험이
// `Cannot find module '@/lib/strategies/types'` 로 죽는다(실측).
// 이 그래프(paperAutomation → … → engine)는 값 import 를 전부 상대경로로 한다.
import { chosenOperator } from '../strategies/types';
import { conditionThreshold } from '../strategies/conditionValue';
import type { IndicatorSnapshot, ConditionEvalResult } from './types';
// 일목균형표 선 계산은 `src/lib/market/index.ts`에 이미 있었다. 한 벌 더
// 쓰지 않고 그것을 부른다 — `CLAUDE.md`: "로직을 복제하지 말고 같은
// 파일을 컴파일해서 쓴다."
//
// **`index`까지 적는 이유 — 둘 다 실측했다.**
//
// 위의 `@/lib/strategies/types`는 `import type`이라 tsc가 지워 버린다.
// 이것은 값을 가져오므로 런타임에 `require`가 남고, 제 손으로 .ts를
// 컴파일하는 시험 두 개가 **서로 다른 이유로** 터졌다:
//
//   `@/lib/market`    -> test-paper-runtime.mjs:        별칭을 못 푼다
//                        (Cannot find module '@/lib/market', 52건)
//   `../market`       -> test-paper-automation-control.mjs:
//                        이름에 `.ts`만 붙이므로 폴더/index 해석이 없다
//                        (ENOENT src/lib/market.ts, 51건)
//
// `../market/index`는 파일을 그대로 가리켜서 두 로더와 tsc·Next 모두에서
// 풀린다. `CLAUDE.md` "경로가 둘인데 한쪽만 고침" — 한쪽만 보고 고치면
// 다른 쪽이 빨개진다.
import { calcIchimoku, ICHIMOKU_MIN_BARS, ICHIMOKU_CLOUD_MIN_BARS } from '../market/index';

// ─── 지표 계산 함수 ──────────────────────────────────────────

// RSI 14
export function calcRSI(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff; else losses -= diff;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

// EMA
export function calcEMA(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  // 첫 EMA는 SMA로 시작
  let ema = closes.slice(0, period).reduce((s, v) => s + v, 0) / period;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return ema;
}

// SMA
export function calcSMA(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  return slice.reduce((s, v) => s + v, 0) / period;
}

// 평균 거래량
export function calcVolumeAvg(volumes: number[], period = 20): number | null {
  if (volumes.length < period) return null;
  const slice = volumes.slice(-period);
  return slice.reduce((s, v) => s + v, 0) / period;
}

// ─── 스냅샷 생성 ──────────────────────────────────────────────

/**
 * EMA **수열**. MACD 는 마지막 값 하나로 만들 수 없다 — 시그널선이
 * "MACD 선의 EMA" 라서 MACD 선의 과거값이 필요하다.
 *
 * `calcEMA` 와 같은 식으로 시작한다(첫 값은 SMA). 두 곳이 다른 식을 쓰면
 * 같은 봉에서 다른 EMA 가 나온다.
 */
export function emaSeries(values: number[], period: number): number[] | null {
  if (!Number.isFinite(period) || period < 1) return null;
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((s, v) => s + v, 0) / period;
  const out: number[] = [ema];
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out.push(ema);
  }
  return out;
}

/** MACD — 빠른 EMA − 느린 EMA, 시그널선은 그 EMA, 히스토그램은 둘의 차 */
export function calcMACD(
  closes: number[], fast = 12, slow = 26, signalPeriod = 9,
): { macd: number; signal: number; hist: number } | null {
  const fastSeries = emaSeries(closes, fast);
  const slowSeries = emaSeries(closes, slow);
  if (!fastSeries || !slowSeries) return null;
  // 두 수열의 시작 봉이 다르다. 짧은 쪽(느린 EMA)에 맞춰 꼬리를 자른다.
  const n = Math.min(fastSeries.length, slowSeries.length);
  if (n < 1) return null;
  const macdLine: number[] = [];
  for (let i = 0; i < n; i++) {
    macdLine.push(fastSeries[fastSeries.length - n + i] - slowSeries[slowSeries.length - n + i]);
  }
  const sigSeries = emaSeries(macdLine, signalPeriod);
  if (!sigSeries) return null;   // 시그널선을 만들 만큼 길지 않다
  const macd = macdLine[macdLine.length - 1];
  const signal = sigSeries[sigSeries.length - 1];
  if (!Number.isFinite(macd) || !Number.isFinite(signal)) return null;
  return { macd, signal, hist: macd - signal };
}

/** 볼린저밴드 — SMA ± (표준편차 × 배수) */
export function calcBollinger(
  closes: number[], period = 20, mult = 2,
): { upper: number; mid: number; lower: number } | null {
  if (closes.length < period || period < 2) return null;
  const slice = closes.slice(-period);
  const mid = slice.reduce((s, v) => s + v, 0) / period;
  const variance = slice.reduce((s, v) => s + (v - mid) ** 2, 0) / period;
  const sd = Math.sqrt(variance);
  if (!Number.isFinite(mid) || !Number.isFinite(sd)) return null;
  return { upper: mid + sd * mult, mid, lower: mid - sd * mult };
}

/**
 * 스토캐스틱 %K·%D.
 *
 * **고가·저가가 없으면 돌려주지 않는다.** 종가로 고·저를 대신하면
 * 숫자는 나오지만 그것은 스토캐스틱이 아니다. 없는 값을 지어내는 것보다
 * "못 쟀다"가 낫다 — 지어낸 값으로는 왜 틀렸는지도 알 수 없다.
 */
export function calcStochastic(
  highs: number[] | undefined, lows: number[] | undefined, closes: number[],
  period = 14, smooth = 3,
): { k: number; d: number } | null {
  if (!Array.isArray(highs) || !Array.isArray(lows)) return null;
  const n = Math.min(highs.length, lows.length, closes.length);
  if (n < period + smooth - 1) return null;
  const kSeries: number[] = [];
  for (let end = n - (smooth - 1); end <= n; end++) {
    const hi = Math.max(...highs.slice(end - period, end));
    const lo = Math.min(...lows.slice(end - period, end));
    const c = closes[end - 1];
    if (!Number.isFinite(hi) || !Number.isFinite(lo) || !Number.isFinite(c)) return null;
    const range = hi - lo;
    // 봉 전체가 한 값이면 %K 는 정의되지 않는다. 50 으로 적지 않는다.
    if (!(range > 0)) return null;
    kSeries.push(((c - lo) / range) * 100);
  }
  const k = kSeries[kSeries.length - 1];
  const d = kSeries.reduce((s, v) => s + v, 0) / kSeries.length;
  if (!Number.isFinite(k) || !Number.isFinite(d)) return null;
  return { k, d };
}

/**
 * ATR. 고가·저가가 있으면 **진짜 True Range**, 없으면 종가 변동폭 근사.
 *
 * 어느 쪽으로 쟀는지 `basis` 로 같이 돌려준다. 근사는 갭을 못 보므로
 * 변동성을 **낮게** 센다 — 그걸 모르고 손절 폭을 잡으면 좁게 잡힌다.
 *
 * ★ 왜 `export` 가 아닌가 — 저장소에 ATR 이 이미 둘 더 있다
 * ──────────────────────────────────────────────────────────
 * 처음에 이것을 export 했더니 `check-wiring` 이 막았다. 옳은 지적이다:
 *
 *   src/lib/autobot/index.ts  calcATR({highs,lows,closes,period=20})  모자라면 **0**
 *   src/lib/market/index.ts   calcATR(OHLCV[], period=14)             모자라면 **0**
 *   여기                      closes + 선택 고저, period=14            모자라면 **null**
 *
 * 셋은 입력도 기본 주기도 다르고, 무엇보다 **모르는 상황의 답이 다르다.**
 * 앞의 둘은 `0` 을 돌려주는데 그건 "변동성 없음"으로 읽힌다 —
 * `CLAUDE.md` 의 "UNKNOWN 을 0 으로 적지 않는다" 에 걸리는 자리다.
 * 고치려면 그 둘을 쓰는 곳의 동작이 바뀌므로 이 변경에 섞지 않았다.
 *
 * 그래서 넷째 **공용** 판정을 만들지 않고 이 파일 안에만 둔다. 시험은
 * 실제로 쓰이는 길(`buildSnapshot` 의 `atr`·`atrBasis`)로 확인한다.
 */
function calcATR(
  closes: number[], highs?: number[], lows?: number[], period = 14,
): { value: number; basis: 'true_range' | 'close_only' } | null {
  const hasHL = Array.isArray(highs) && Array.isArray(lows)
    && highs.length >= period + 1 && lows.length >= period + 1;
  if (hasHL) {
    const n = Math.min(highs!.length, lows!.length, closes.length);
    if (n < period + 1) return null;
    let sum = 0;
    for (let i = n - period; i < n; i++) {
      const prevClose = closes[i - 1];
      const tr = Math.max(
        highs![i] - lows![i],
        Math.abs(highs![i] - prevClose),
        Math.abs(lows![i] - prevClose),
      );
      if (!Number.isFinite(tr)) return null;
      sum += tr;
    }
    return { value: sum / period, basis: 'true_range' };
  }
  if (closes.length < period + 1) return null;
  let sum = 0;
  const start = closes.length - period;
  for (let i = start; i < closes.length; i++) {
    const d = Math.abs(closes[i] - closes[i - 1]);
    if (!Number.isFinite(d)) return null;
    sum += d;
  }
  return { value: sum / period, basis: 'close_only' };
}

/**
 * 끝에서 연속으로 오른/내린 봉 수.
 *
 * 전략 빌더는 '연속 상승'·'연속 하락'(`streak_up`·`streak_down`)을 고르게
 * 해 주는데 평가기에 분기가 없었다 — 기준 SHA `dfaa917e` 에서 지표 12개
 * 전부에 걸어 본 결과 **쓸 수 있는 지표가 0개**였다(실측).
 *
 * **못 읽은 종가에서 멈춘 것을 "끝났다"고 하지 않는다.** `capped` 가
 * 참이면 돌려준 수는 "적어도 이만큼"이고, 부르는 쪽은 그것을 FAIL 이
 * 아니라 DATA_MISSING 으로 적어야 한다.
 */
export function calcStreak(closes: readonly unknown[] | null | undefined):
  { up: number; down: number; capped: boolean } | null {
  if (!Array.isArray(closes) || closes.length < 2) return null;
  const last = Number(closes[closes.length - 1]);
  const prev = Number(closes[closes.length - 2]);
  // 마지막 두 봉을 못 읽으면 방향 자체를 모른다. 0 으로 적지 않는다.
  if (!Number.isFinite(last) || !Number.isFinite(prev)) return null;

  let up = 0;
  let down = 0;
  let capped = false;
  for (let i = closes.length - 1; i >= 1; i--) {
    const a = Number(closes[i]);
    const b = Number(closes[i - 1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) { capped = true; break; }
    if (a > b) { if (down > 0) break; up++; continue; }
    if (a < b) { if (up > 0) break; down++; continue; }
    break;   // 같으면 연속이 끊긴다
  }
  return { up, down, capped };
}

/**
 * 마지막 봉의 True Range ÷ ATR — "변동성이 평소의 몇 배인가".
 *
 * 전략 빌더의 '변동성 확대'(`volatility_spike`)가 쓸 데가 없던 이유가
 * 이 값이 없었기 때문이다. **고가·저가가 없으면 `null`** 이다: 종가 근사
 * ATR 로 나누면 갭을 못 본 분모가 되어 배수가 부풀어 오른다.
 */
export function calcTrRatio(
  highs: readonly number[] | undefined, lows: readonly number[] | undefined,
  closes: readonly number[] | undefined, atr: number | undefined,
): number | null {
  if (!Array.isArray(highs) || !Array.isArray(lows) || !Array.isArray(closes)) return null;
  const n = closes.length;
  if (n < 2 || highs.length !== n || lows.length !== n) return null;
  if (!Number.isFinite(Number(atr)) || Number(atr) <= 0) return null;
  const h = Number(highs[n - 1]);
  const l = Number(lows[n - 1]);
  const pc = Number(closes[n - 2]);
  if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(pc)) return null;
  const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  if (!Number.isFinite(tr) || tr < 0) return null;
  const ratio = tr / Number(atr);
  return Number.isFinite(ratio) ? ratio : null;
}

/**
 * 스냅샷.
 *
 * `highs`·`lows` 는 **선택**이다 — 안 넘기던 예전 호출이 그대로 돌아야
 * 한다. 넘기면 ATR 이 진짜 True Range 가 되고 스토캐스틱이 생긴다.
 * `fetchCandles` 는 이미 둘을 돌려주는데 여기서 버리고 있었다.
 */
export function buildSnapshot(
  closes: number[], volumes: number[], highs?: number[], lows?: number[],
): IndicatorSnapshot {
  const current = closes[closes.length - 1];
  const prev    = closes[closes.length - 2];
  const atr   = calcATR(closes, highs, lows, 14);
  const macd  = calcMACD(closes);
  const bb    = calcBollinger(closes);
  const stoch = calcStochastic(highs, lows, closes);
  // 고가·저가가 없으면 `null`이다 — 종가로 지어내지 않는다.
  const ich   = calcIchimoku(highs, lows);
  const strk  = calcStreak(closes);
  // ATR 이 고저 기준일 때만 배수를 낸다 (종가 근사는 분모로 쓰지 않는다).
  const trR   = atr?.basis === 'true_range'
    ? calcTrRatio(highs, lows, closes, atr?.value) : null;
  return {
    rsi:          calcRSI(closes, 14) ?? undefined,
    ema20:        calcEMA(closes, 20) ?? undefined,
    ema60:        calcEMA(closes, 60) ?? undefined,
    ema120:       calcEMA(closes, 120) ?? undefined,
    volume:       volumes[volumes.length - 1],
    volumeAvg:    calcVolumeAvg(volumes, 20) ?? undefined,
    priceChange:  prev > 0 ? ((current - prev) / prev) * 100 : 0,
    currentPrice: current,
    atr:          atr?.value,
    atrBasis:     atr?.basis,
    macd:         macd?.macd,
    macdSignal:   macd?.signal,
    macdHist:     macd?.hist,
    bbUpper:      bb?.upper,
    bbMid:        bb?.mid,
    bbLower:      bb?.lower,
    stochK:       stoch?.k,
    stochD:       stoch?.d,
    ichTenkan:      ich?.tenkan,
    ichKijun:       ich?.kijun,
    ichCloudTop:    ich?.cloud?.top,
    ichCloudBottom: ich?.cloud?.bottom,
    upStreak:       strk?.up,
    downStreak:     strk?.down,
    streakCapped:   strk?.capped,
    trRatio:        trR ?? undefined,
  };
}

/**
 * 봉 묶음 하나로 스냅샷을 만든다.
 *
 * **왜 `buildSnapshot` 을 그냥 부르지 않는가.** 부르는 쪽이 네 배열을
 * 손으로 꺼내 넘기면 하나를 빠뜨릴 수 있고, 실제로 그랬다 — 라우트가
 * `fetchCandles` 가 준 `highs`·`lows` 를 받아 놓고 안 넘겨서 ATR 이
 * 종가 근사였고 스토캐스틱은 아예 안 돌았다.
 *
 * 묶어서 통째로 받으면 **뺄 것이 없다.** `CLAUDE.md`: "체크리스트를
 * 자동으로 눌러 주는 것보다 체크리스트 자체를 없애는 것이 낫다."
 *
 * **`highs`·`lows` 가 선택이 아니라 필수인 이유.** 선택으로 뒀더니
 * 즉석 변이에서 라우트를 `snapshotFromCandles({ closes, volumes })` 로
 * 되돌려도 아무 시험도 빨개지지 않았다(실측: M9 GREEN). 필수로 두면
 * 그 변이가 **컴파일되지 않는다** — 시험으로 지키는 것보다 낫다.
 *
 * 고가·저가가 정말 없는 호출은 `buildSnapshot` 을 직접 쓴다. 그 자리는
 * ATR 이 종가 근사가 되고 스토캐스틱이 안 나온다는 것을 아는 자리다.
 */
export function snapshotFromCandles(c: {
  closes: number[]; volumes: number[]; highs: number[]; lows: number[];
}): IndicatorSnapshot {
  return buildSnapshot(c.closes, c.volumes, c.highs, c.lows);
}

// ─── 판정 조립 ────────────────────────────────────────────────

const fail = (indicator: string, current: string, expected: string): ConditionEvalResult =>
  ({ indicator, pass: false, current, expected, verdict: 'FAIL' });

const ok = (indicator: string, pass: boolean, current: string, expected: string): ConditionEvalResult =>
  ({ indicator, pass, current, expected, verdict: pass ? 'PASS' : 'FAIL' });

/** 봉이 모자라거나 값이 없다 — **봉이 쌓이면 맞을 수 있다** */
const missing = (indicator: string, note: string): ConditionEvalResult =>
  ({ indicator, pass: false, current: '데이터 없음', expected: '', verdict: 'DATA_MISSING', note });

/** 엔진이 모른다 — **영원히 안 맞는다.** 기다려도 소용없다고 적어 준다 */
const unsupported = (indicator: string, note: string): ConditionEvalResult =>
  ({ indicator, pass: false, current: '지원 안 됨', expected: '', verdict: 'UNSUPPORTED', note });

/**
 * 연산자를 **안 고른** 상태인가.
 *
 * 타입상 `Operator` 에 `''` 는 없지만, 이 값은 `user_strategies.conditions`
 * jsonb 에서 온다 — 표에는 타입이 없다. 빈 문자열이 실제로 올 수 있고,
 * 그걸 "모르는 연산자"로 처리하면 멀쩡한 기본값 전략이 UNSUPPORTED 가 된다.
 */
function noOp(op: unknown): boolean { return op == null || op === ''; }

/** `checkComparison` 이 실제로 아는 연산자. 이 목록 밖은 UNSUPPORTED 다 */
export const COMPARISON_OPS = ['<=', '<', '>=', '>', '=='] as const;

/**
 * 숫자 비교. **모르는 연산자에는 `null`을 돌려준다.**
 *
 * 예전에는 `default: return actual <= expected` 였다. 그래서
 * `breakout_above`(돌파)가 `<=`(이하)로 계산됐다 — 사용자가 고른 것과
 * 정반대다. 모르면 모른다고 해야 부르는 쪽이 UNSUPPORTED 로 적는다.
 */
export function checkComparison(actual: number, op: string | undefined, expected: number): boolean | null {
  switch (op) {
    case '<=': return actual <= expected;
    case '<':  return actual <  expected;
    case '>=': return actual >= expected;
    case '>':  return actual >  expected;
    case '==': return Math.abs(actual - expected) < 0.001;
    // 연산자를 안 고른 경우에만 예전 기본값(이하)을 쓴다 — 기존 동작 유지.
    case undefined: case '': return actual <= expected;
    default:   return null;
  }
}

/** 비교 한 줄을 판정으로. 모르는 연산자는 UNSUPPORTED 로 샌다 */
function compared(
  indicator: string, actual: number, op: string | undefined, expected: number,
  currentText: string, opText?: string,
): ConditionEvalResult {
  const r = checkComparison(actual, op, expected);
  if (r === null) {
    return unsupported(indicator,
      `연산자 '${op}' 는 ${indicator} 에 쓸 수 없습니다 — 쓸 수 있는 것: ${COMPARISON_OPS.join(' ')}`);
  }
  return ok(indicator, r, currentText, `${opText ?? op ?? '≤'} ${expected}`);
}

// ─── 단일 조건 평가 ──────────────────────────────────────────
export function evaluateCondition(
  cond: StrategyCondition,
  snap: IndicatorSnapshot,
): ConditionEvalResult {
  const { indicator, value } = cond;
  // 화면은 '골든크로스'를 연산자 칸에도, signal 칸에도 넣을 수 있다.
  // 한쪽만 보면 같은 전략이 고른 자리에 따라 다르게 돈다.
  //
  // 그 합치는 판단을 여기서 짓지 않는다 — `chosenOperator` 가 정본이다.
  //
  // **그 정본을 아래 분기들이 절반만 쓰고 있었다.** 정본은 있었는데
  // `picked` 를 보는 분기가 5곳이고 나머지 33곳은 `cond.operator` 를
  // 직접 읽었다. 그래서 같은 전략이 고른 자리에 따라 반대로 판정됐다
  // (실행으로 재 본 값):
  //
  //   · `{ signal: 'golden_cross' }` + EMA·SMA·Volume·PriceChange
  //       → **pass=true**. 사용자가 적지 않은 근거로 진입이 열린다
  //   · 같은 값을 `operator` 칸에 넣으면 → UNSUPPORTED (옳다)
  //   · `{ signal: '>=' , value: 50 }` + RSI
  //       → 고른 `>=` 가 버려지고 기본값 `<=` 로 계산돼 FAIL
  //
  // 그래서 분기를 하나씩 고치지 않고 **이름을 하나로 줄였다.** 이 함수
  // 안에는 `picked` 밖에 없다 — `cond.operator` 를 다시 읽을 자리가 없으면
  // 다음에 분기를 더해도 한쪽만 고쳐질 수 없다. 두 이름이 이 고장을
  // 만들었다.
  const picked = chosenOperator(cond);
  // 기준값은 **정본 하나로 읽는다** (`conditionThreshold`).
  //
  // 예전 이 자리는 `typeof value === 'number'` 만 보고 그 밖을 **지표별
  // 기본 임계값으로 갈아치웠다.** 그래서 모델이나 화면이 글자로 돌려준
  // `'70'` 이 경고 한 줄 없이 사라지고, 사용자가 적은 조건이 다른 조건으로
  // 돌았다. 이 HEAD 에서 평가기를 직접 돌려 잰 값(RSI 52.6 · 거래량 4.17배):
  //
  //   `{ RSI,    '>=', 70   }` → `expected ">= 70"`   · FAIL   ← 사용자가 적은 조건
  //   `{ RSI,    '>=', '70' }` → `expected ">= 30"`   · **PASS**  ← 진입이 열린다
  //   `{ Volume, '>=', 9    }` → `평균 대비 >= 9`      · FAIL
  //   `{ Volume, '>=', '9'  }` → `평균 대비 >= 2`      · **PASS**
  //   `{ ATR,    '>=', '99' }` → `expected ">= 0"`    · **PASS** (항상 통과한다)
  //
  // 정본은 `src/lib/strategies/conditionValue.ts` 다 — 같은 커밋이 만든
  // 그 파일을 `promptParse` 만 쓰고 **평가기는 쓰지 않고 있었다.** 판단을
  // 베끼지 않고, 만들어 놓고 안 한 배선을 잇는다.
  //
  // **안 적은 것과 못 읽은 것을 가른다.** 비우면 지표 기본값으로 도는
  // 것이 정상이다(기존 동작 그대로). 적었는데 수가 아니면 `null` 이고,
  // 부르는 분기가 `unreadable()` 로 멈춘다 — 봉이 쌓여도 안 맞으므로
  // `DATA_MISSING` 이 아니라 `UNSUPPORTED` 다. 사용자가 값을 고쳐야 한다.
  //
  // **값을 안 쓰는 분기는 막지 않는다.** 교차·일목처럼 기준값이 필요 없는
  // 조건은 `num()` 을 부르지 않으므로 그대로 판정된다 — 쓰지 않는 칸으로
  // 멀쩡한 전략을 세우지 않는다.
  const given = value != null && value !== '';
  const num = (fallback: number): number | null =>
    given ? conditionThreshold(value) : fallback;
  /** 적은 기준값을 수로 못 읽었다. **지표 기본값으로 갈아치우지 않는다** */
  const unreadable = (ind: string): ConditionEvalResult =>
    unsupported(ind,
      `기준값 ${JSON.stringify(value)} 을 수로 읽지 못했습니다`
      + ' — 지표 기본값으로 바꾸지 않았습니다. 조건의 값을 숫자로 고쳐 주세요');

  // RSI
  if (indicator === 'RSI') {
    const v = snap.rsi;
    if (v == null) return missing('RSI', 'RSI 14 를 만들 봉이 모자랍니다');
    const rsiAt = num(30);
    if (rsiAt == null) return unreadable('RSI');
    return compared('RSI', v, picked, rsiAt, v.toFixed(1));
  }

  // EMA / SMA — 가격이 EMA 위/아래
  if (indicator === 'EMA' || indicator === 'SMA') {
    const period = cond.period ?? 20;
    const emaVal = period === 20 ? snap.ema20 : period === 60 ? snap.ema60 : snap.ema120;
    if (emaVal == null || snap.currentPrice == null) {
      return missing(indicator, `${indicator}${period} 를 만들 봉이 모자랍니다`);
    }
    const label = `${indicator}${period}`;
    // `>=`·`<=` 도 받는다. 가격이 선 '위/아래'냐는 반평면 판정이라
    // 등호 유무가 뜻을 바꾸지 않고, **예전 기본 분기가 사실상 `>` 였다.**
    // 여기서 막으면 지금 돌던 전략이 멈춘다.
    const ABOVE = ['cross_above', 'breakout_above', '>', '>='];
    const BELOW = ['cross_below', 'break_below', '<', '<='];
    let pass: boolean;
    if (ABOVE.includes(String(picked)))      pass = snap.currentPrice > emaVal;
    else if (BELOW.includes(String(picked))) pass = snap.currentPrice < emaVal;
    else if (noOp(picked))                   pass = snap.currentPrice > emaVal;   // 기존 기본값
    else {
      return unsupported(label,
        `연산자 '${picked}' 는 ${indicator} 에 쓸 수 없습니다`
        + ` — 쓸 수 있는 것: ${[...ABOVE, ...BELOW].join(' ')}`);
    }
    return ok(label, pass, `가격 ${snap.currentPrice.toFixed(2)}`,
      `${picked || '>'} ${label} ${emaVal.toFixed(2)}`);
  }

  // MA_Cross — EMA20 vs EMA60
  if (indicator === 'MA_Cross') {
    if (snap.ema20 == null || snap.ema60 == null) {
      return missing('MA_Cross', 'EMA20·EMA60 을 만들 봉이 모자랍니다');
    }
    const isGolden = snap.ema20 > snap.ema60;
    const current = `EMA20 ${snap.ema20.toFixed(2)} vs EMA60 ${snap.ema60.toFixed(2)}`;
    // **교차에는 이 저장소가 쓰는 어휘가 둘이다.** 빌더 드롭다운이 연산자
    // 15개를 지표 12개에 전부 열어 주므로 둘 다 실제로 저장된다:
    //
    //   `golden_cross` / `dead_cross`    교차 전용 어휘
    //   `cross_above`  / `cross_below`   일반 교차 어휘
    //
    // 아래 MACD·Stochastic·Ichimoku 분기는 **이미 둘을 같은 뜻으로** 읽는다.
    // 그런데 이름 자체가 교차인 이 분기만 일반 어휘를 미지원으로 돌려줬다 —
    // 기준 SHA `ccd1ea37` 에서 180쌍을 전수 돌려 확인한 값이다:
    //
    //   MA_Cross × cross_above  -> UNSUPPORTED   (MACD·Stochastic·Ichimoku 는 PASS)
    //   MA_Cross × cross_below  -> UNSUPPORTED
    //
    // 미지원은 "안 맞았다"가 아니라 **영원히 안 걸린다**는 뜻이다. 즉
    // 사용자가 빌더에서 「이동평균 교차 + 상향 교차」를 고르면 그 전략은
    // 아무리 기다려도 진입하지 않았다.
    //
    // 어휘를 새로 만드는 것이 아니라, 같은 파일의 다른 분기가 이미 쓰는
    // 동의어를 빠진 한 곳에 같게 적용한다 — `CLAUDE.md` 의 "경로가 둘인데
    // 한쪽만 고침"이 여기서는 넷 중 하나였다.
    if (picked === 'golden_cross' || picked === 'cross_above') {
      return ok('MA Cross', isGolden, current, '골든크로스');
    }
    if (picked === 'dead_cross' || picked === 'cross_below') {
      return ok('MA Cross', !isGolden, current, '데드크로스');
    }
    // 예전에는 여기서 조용히 false 였다 — "안 맞았다"로 보였지만 사실은
    // **무엇을 보라고 했는지 안 고른 것**이다.
    //
    // **이 관문은 그대로 둔다.** 동의어를 더했어도 "아무것도 안 고름"은
    // 여전히 미지원이다 — 여기에 기본값을 지어 넣으면 사용자가 고르지
    // 않은 방향으로 진입이 열린다.
    return unsupported('MA Cross',
      '골든크로스 / 데드크로스 중 하나를 골라야 합니다'
      + (picked ? ` (받은 값: '${picked}')` : ''));
  }

  // MACD
  if (indicator === 'MACD') {
    if (snap.macd == null || snap.macdSignal == null || snap.macdHist == null) {
      return missing('MACD', 'MACD(12·26·9) 를 만들 봉이 모자랍니다 — 약 35봉 이상 필요합니다');
    }
    const current = `MACD ${snap.macd.toFixed(4)} vs 시그널 ${snap.macdSignal.toFixed(4)}`;
    if (picked === 'golden_cross' || picked === 'cross_above') {
      return ok('MACD', snap.macd > snap.macdSignal, current, '골든크로스 (MACD > 시그널)');
    }
    if (picked === 'dead_cross' || picked === 'cross_below') {
      return ok('MACD', snap.macd < snap.macdSignal, current, '데드크로스 (MACD < 시그널)');
    }
    // 숫자 비교는 **히스토그램**에 건다 — MACD 선 자체는 가격 단위라
    // 종목마다 자릿수가 달라 사용자가 값을 정하기 어렵다.
    if (picked && (COMPARISON_OPS as readonly string[]).includes(picked)) {
      const macdAt = num(0);
      if (macdAt == null) return unreadable('MACD');
      return compared('MACD', snap.macdHist, picked, macdAt,
        `히스토그램 ${snap.macdHist.toFixed(4)}`, `히스토그램 ${picked}`);
    }
    if (noOp(picked)) {
      return ok('MACD', snap.macd > snap.macdSignal, current, '골든크로스 (MACD > 시그널)');
    }
    return unsupported('MACD',
      `연산자 '${picked}' 는 MACD 에 쓸 수 없습니다 — 쓸 수 있는 것: golden_cross dead_cross ${COMPARISON_OPS.join(' ')}`);
  }

  // 볼린저밴드
  if (indicator === 'BB') {
    if (snap.bbUpper == null || snap.bbLower == null || snap.bbMid == null || snap.currentPrice == null) {
      return missing('BB', '볼린저밴드(20·2σ) 를 만들 봉이 모자랍니다');
    }
    const current = `가격 ${snap.currentPrice.toFixed(2)} (하단 ${snap.bbLower.toFixed(2)}`
      + ` · 중심 ${snap.bbMid.toFixed(2)} · 상단 ${snap.bbUpper.toFixed(2)})`;
    const BB_ABOVE = ['cross_above', 'breakout_above', '>', '>='];
    const BB_BELOW = ['cross_below', 'break_below', '<', '<='];
    if (BB_ABOVE.includes(String(picked))) {
      return ok('BB', snap.currentPrice > snap.bbUpper, current, '상단 돌파');
    }
    if (BB_BELOW.includes(String(picked))) {
      return ok('BB', snap.currentPrice < snap.bbLower, current, '하단 이탈');
    }
    if (noOp(picked)) {
      return ok('BB', snap.currentPrice < snap.bbLower, current, '하단 이탈');
    }
    return unsupported('BB',
      `연산자 '${picked}' 는 볼린저밴드에 쓸 수 없습니다`
      + ` — 쓸 수 있는 것: ${[...BB_ABOVE, ...BB_BELOW].join(' ')}`);
  }

  // 스토캐스틱
  if (indicator === 'Stochastic') {
    if (snap.stochK == null || snap.stochD == null) {
      // **고가·저가 없이 종가로 지어내지 않는다.** 왜 없는지 적는다.
      return missing('Stochastic',
        '스토캐스틱은 고가·저가가 있어야 합니다 — 이 시세 경로가 고가·저가를 주지 않았거나 봉이 모자랍니다');
    }
    const current = `%K ${snap.stochK.toFixed(1)} · %D ${snap.stochD.toFixed(1)}`;
    if (picked === 'golden_cross' || picked === 'cross_above') {
      return ok('Stochastic', snap.stochK > snap.stochD, current, '%K 가 %D 위 (골든크로스)');
    }
    if (picked === 'dead_cross' || picked === 'cross_below') {
      return ok('Stochastic', snap.stochK < snap.stochD, current, '%K 가 %D 아래 (데드크로스)');
    }
    if (picked && (COMPARISON_OPS as readonly string[]).includes(picked)) {
      const stochAt = num(20);
      if (stochAt == null) return unreadable('Stochastic');
      return compared('Stochastic', snap.stochK, picked, stochAt, current, `%K ${picked}`);
    }
    if (noOp(picked)) {
      return ok('Stochastic', snap.stochK <= 20, current, '%K ≤ 20 (과매도)');
    }
    return unsupported('Stochastic',
      `연산자 '${picked}' 는 스토캐스틱에 쓸 수 없습니다 — 쓸 수 있는 것: golden_cross dead_cross ${COMPARISON_OPS.join(' ')}`);
  }

  // 일목균형표 — 계산은 `market/index.ts`에 있었고 읽는 분기만 없었다
  //
  // **두 가지 다른 질문을 구분한다.** 전환·기준선 교차는 "흐름이 돌았나"
  // 이고, 구름 위/아래는 "지금 추세 쪽에 서 있나"다. 둘을 한 연산자로
  // 뭉개면 사용자가 고른 것과 다른 것을 보고 판정하게 된다.
  if (indicator === 'Ichimoku') {
    const tenkan = snap.ichTenkan;
    const kijun  = snap.ichKijun;
    if (tenkan == null || kijun == null) {
      // 고가·저가가 없으면 선을 만들 수 없다. **종가로 지어내지 않는다.**
      // UNSUPPORTED가 아니라 DATA_MISSING이다 — 봉이 쌓이거나 고가·저가를
      // 주는 시세 경로로 바뀌면 맞을 수 있다.
      return missing('Ichimoku',
        `일목균형표는 고가·저가가 있어야 하고 ${ICHIMOKU_MIN_BARS}봉 이상 필요합니다`
        + ' — 이 시세 경로가 고가·저가를 주지 않았거나 봉이 모자랍니다');
    }
    const crossText = `전환선 ${tenkan.toFixed(2)} vs 기준선 ${kijun.toFixed(2)}`;
    if (picked === 'golden_cross' || picked === 'cross_above') {
      return ok('Ichimoku', tenkan > kijun, crossText, '전환선이 기준선 위 (골든크로스)');
    }
    if (picked === 'dead_cross' || picked === 'cross_below') {
      return ok('Ichimoku', tenkan < kijun, crossText, '전환선이 기준선 아래 (데드크로스)');
    }
    const ICH_ABOVE = ['breakout_above', '>', '>='];
    const ICH_BELOW = ['break_below', '<', '<='];
    const wantAbove = ICH_ABOVE.includes(String(picked));
    const wantBelow = ICH_BELOW.includes(String(picked));
    if (wantAbove || wantBelow) {
      const top    = snap.ichCloudTop;
      const bottom = snap.ichCloudBottom;
      if (top == null || bottom == null) {
        return missing('Ichimoku',
          `구름 위/아래 판정은 선행스팬을 26봉 앞으로 밀어야 해서 ${ICHIMOKU_CLOUD_MIN_BARS}봉 이상 필요합니다`
          + ' — 밀지 않은 스팬으로 대신하지 않습니다');
      }
      if (snap.currentPrice == null) {
        return missing('Ichimoku', '시세를 확인하지 못했습니다 — 지어낸 가격으로 판정하지 않습니다');
      }
      const current = `가격 ${snap.currentPrice.toFixed(2)}`
        + ` (구름 ${bottom.toFixed(2)} ~ ${top.toFixed(2)})`;
      return wantAbove
        ? ok('Ichimoku', snap.currentPrice > top, current, '구름 위')
        : ok('Ichimoku', snap.currentPrice < bottom, current, '구름 아래');
    }
    // 무엇을 보라고 했는지 안 고른 것이다. **기본값을 짐작해 통과시키지
    // 않는다** — 교차와 구름은 뜻이 전혀 다르다.
    return unsupported('Ichimoku',
      '일목구름은 교차(golden_cross · dead_cross)와 구름 위/아래'
      + ` (breakout_above · break_below · ${COMPARISON_OPS.filter(o => o !== '==').join(' ')})`
      + ' 중 무엇을 볼지 골라야 합니다'
      + (picked ? ` (받은 값: '${picked}')` : ''));
  }

  // ATR — 계산은 예전에도 했고 읽는 분기만 없었다
  if (indicator === 'ATR') {
    if (snap.atr == null) return missing('ATR', 'ATR 14 를 만들 봉이 모자랍니다');
    const basisText = snap.atrBasis === 'true_range' ? '고저 기준' : '종가 근사';
    const current = `${snap.atr.toFixed(4)} (${basisText})`;
    // 변동성 확대 — "지금 봉의 폭이 평소의 몇 배인가".
    //
    // ATR 자체와 비교하게 하지 않는다. ATR 은 종목마다 자릿수가 달라서
    // 사용자가 값을 정할 수 없다(아래 `noOp` 주석과 같은 이유다). 배수는
    // 종목이 달라도 뜻이 같다 — `Volume` 의 `volume_surge` 와 같은 꼴이다.
    if (picked === 'volatility_spike') {
      if (snap.trRatio == null) {
        return missing('ATR',
          '변동성 배수는 고가·저가가 있어야 합니다 — 종가 근사 ATR 을 분모로 쓰면 갭을 못 본 분모가 되어 배수가 부풀어 오릅니다');
      }
      const mult = num(2);
      if (mult == null) return unreadable('ATR');
      return ok('ATR', snap.trRatio >= mult,
        `지금 봉 폭이 ATR 의 ${snap.trRatio.toFixed(2)}배 (${basisText})`,
        `ATR 대비 ≥ ${mult}배`);
    }
    if (noOp(picked)) {
      // ATR 은 종목마다 자릿수가 다르다. 기본 비교값을 정할 근거가 없으므로
      // **짐작해서 통과시키지 않는다.**
      return unsupported('ATR',
        'ATR 은 비교 연산자와 값을 지정해야 합니다 (예: ≥ 1.5)'
        + ' — 배수로 보려면 변동성 확대(volatility_spike)를 고르세요');
    }
    if (!(COMPARISON_OPS as readonly string[]).includes(String(picked))) {
      return unsupported('ATR',
        `연산자 '${picked}' 는 ATR 에 쓸 수 없습니다`
        + ` — 쓸 수 있는 것: ${COMPARISON_OPS.join(' ')} volatility_spike`);
    }
    const atrAt = num(0);
    if (atrAt == null) return unreadable('ATR');
    return compared('ATR', snap.atr, picked, atrAt, current);
  }

  // Volume — 거래량 급증
  if (indicator === 'Volume') {
    if (snap.volume == null || snap.volumeAvg == null) {
      return missing('Volume', '평균 거래량(20) 을 만들 봉이 모자랍니다');
    }
    if (!(snap.volumeAvg > 0)) {
      return missing('Volume', '평균 거래량이 0 입니다 — 배수를 낼 수 없습니다');
    }
    const ratio = snap.volume / snap.volumeAvg;
    const current = `${ratio.toFixed(2)}배`;
    if (picked === 'volume_surge') return ok('Volume', ratio >= 2, current, '평균 대비 ≥ 2배');
    if (noOp(picked)) return ok('Volume', ratio >= 1.5, current, '평균 대비 ≥ 1.5배');
    const volAt = num(2);
    if (volAt == null) return unreadable('Volume');
    return compared('Volume', ratio, picked, volAt, current, `평균 대비 ${picked}`);
  }

  // PriceChange — 가격 변동률 % · 연속 상승/하락
  if (indicator === 'PriceChange') {
    // 연속 상승·하락. 전략 빌더가 고르게 해 주는데 분기가 없어서
    // 어느 지표에 걸어도 UNSUPPORTED 였다(기준 SHA dfaa917e 실측).
    const wantUp   = picked === 'streak_up';
    const wantDown = picked === 'streak_down';
    if (wantUp || wantDown) {
      const streak = wantUp ? snap.upStreak : snap.downStreak;
      if (streak == null) {
        return missing('PriceChange',
          '연속 상승·하락을 세려면 종가가 두 개 이상 읽혀야 합니다');
      }
      // 기본 3봉. 1 미만·정수 아님은 사용자가 고른 값이 아니라고 본다.
      const raw = num(3);
      if (raw == null) return unreadable('PriceChange');
      const need = Math.max(1, Math.floor(raw));
      const label = wantUp ? '연속 상승' : '연속 하락';
      const current = `${streak}봉 ${label}`;
      if (streak >= need) return ok('PriceChange', true, current, `${need}봉 이상 ${label}`);
      // **못 읽은 종가에서 세기를 멈췄으면 "안 맞았다"가 아니다.**
      // 실제로는 더 길 수 있다 — 모르는 것을 FAIL 로 적지 않는다.
      if (snap.streakCapped === true) {
        return missing('PriceChange',
          `못 읽은 종가에서 세기를 멈췄습니다 — ${label} 이 ${streak}봉까지는 확인됐지만`
          + ` ${need}봉인지는 모릅니다`);
      }
      return ok('PriceChange', false, current, `${need}봉 이상 ${label}`);
    }
    if (snap.priceChange == null) return missing('PriceChange', '직전 봉이 없어 변동률을 낼 수 없습니다');
    if (!noOp(picked) && !(COMPARISON_OPS as readonly string[]).includes(String(picked))) {
      return unsupported('PriceChange',
        `연산자 '${picked}' 는 PriceChange 에 쓸 수 없습니다`
        + ` — 쓸 수 있는 것: ${COMPARISON_OPS.join(' ')} streak_up streak_down`);
    }
    const pcAt = num(5);
    if (pcAt == null) return unreadable('PriceChange');
    return compared('PriceChange', snap.priceChange, picked, pcAt,
      `${snap.priceChange.toFixed(2)}%`, picked ?? '≥');
  }

  // 아직 **데이터 경로가** 없는 지표 — **곧 지원이라고 적지 않는다.**
  // 그 문구 때문에 "기다리면 되는 줄" 알고 전략을 켜 둔다.
  //
  // 일목구름은 이 목록에 있었지만 빠졌다 — 계산이 없던 것이 아니라
  // 배선이 없던 것이어서 위에 분기를 붙였다. 펀딩비는 봉에 없는 값이라
  // 여전히 여기 남는다. **못 하는 것과 안 배선한 것을 섞지 않는다.**
  if (indicator === 'FundingRate') {
    return unsupported('FundingRate',
      '펀딩비는 선물 시세 경로가 있어야 합니다 — 이 평가기는 봉(종가·거래량)만 받습니다');
  }

  return unsupported(String(indicator), '이 평가기가 모르는 지표입니다');
}

// ─── 전체 평가 (AND 결합) ──────────────────────────────────
export interface EvaluateAllResult {
  allPass: boolean;
  details: ConditionEvalResult[];
  passCount: number;
  /** 엔진이 모르는 조건 — 이게 하나라도 있으면 이 전략은 **영원히 안 걸린다** */
  unsupported: string[];
  /** 봉·시세가 모자라 못 본 조건 — 쌓이면 맞을 수 있다 */
  dataMissing: string[];
  /**
   * 기다려도 소용없는 상태.
   *
   * 화면은 이걸 "조건 불충족"과 **다르게** 그려야 한다. 예전에는 둘이
   * 똑같이 보였고, 그래서 사용자가 영원히 안 걸릴 전략을 켜 두고
   * 기다렸다.
   */
  neverPasses: boolean;
}

export function evaluateAll(
  conditions: StrategyCondition[],
  snap: IndicatorSnapshot,
): EvaluateAllResult {
  const details = conditions.map(c => evaluateCondition(c, snap));
  const passCount = details.filter(d => d.pass).length;
  const unsupported = details.filter(d => d.verdict === 'UNSUPPORTED').map(d => d.indicator);
  const dataMissing = details.filter(d => d.verdict === 'DATA_MISSING').map(d => d.indicator);
  return {
    // **판정 자체는 바꾸지 않는다.** 미지원은 통과가 아니다 (fail-closed 유지).
    allPass: passCount === conditions.length && conditions.length > 0,
    details,
    passCount,
    unsupported,
    dataMissing,
    neverPasses: unsupported.length > 0 || conditions.length === 0,
  };
}
