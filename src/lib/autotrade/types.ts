// src/lib/autotrade/types.ts
// 자동매매 엔진 데이터 타입

export type ExecutionStatus = 'triggered' | 'skipped' | 'error' | 'blocked';

export interface IndicatorSnapshot {
  rsi?:         number;
  ema20?:       number;
  ema60?:       number;
  ema120?:      number;
  volume?:      number;
  volumeAvg?:   number;
  priceChange?: number;
  currentPrice?: number;
  atr?: number;
  /**
   * `atr`을 무엇으로 쟀는지. 고가·저가가 있으면 진짜 True Range,
   * 종가만 있으면 종가 변동폭 근사다. **근사를 진짜라고 적지 않는다** —
   * 근사는 갭을 못 보므로 변동성을 낮게 센다.
   */
  atrBasis?: 'true_range' | 'close_only';
  macd?:        number;
  macdSignal?:  number;
  macdHist?:    number;
  bbUpper?:     number;
  bbMid?:       number;
  bbLower?:     number;
  stochK?:      number;
  stochD?:      number;
  /** 일목 전환선(9봉 중간값). 고가·저가가 없거나 52봉 미만이면 없다 */
  ichTenkan?:   number;
  /** 일목 기준선(26봉 중간값) */
  ichKijun?:    number;
  /**
   * **지금 봉 자리의 구름** 상·하단. 선행스팬을 26봉 앞으로 민 값이라
   * 78봉(52+26) 이상 있어야 생긴다 — 밀지 않은 스팬으로 대신하지
   * 않는다. 차트에 그려진 구름과 다른 것을 보고 판정하지 않기 위해서다.
   */
  ichCloudTop?:    number;
  ichCloudBottom?: number;
  /**
   * 끝에서 **연속 상승**한 봉 수 (종가 기준). 마지막 봉까지 이어진 것만 센다.
   * 직전 봉과 같거나 낮으면 0 이다.
   */
  upStreak?:   number;
  /** 끝에서 **연속 하락**한 봉 수 */
  downStreak?: number;
  /**
   * 못 읽은 종가에서 세기를 멈췄나.
   *
   * `true` 면 위의 두 수는 **"적어도 이만큼"** 이고 실제로는 더 길 수
   * 있다. "N봉 연속" 이 거짓으로 나왔을 때 그것이 **FAIL 인지
   * DATA_MISSING 인지**를 가르는 데 쓴다 — 못 읽은 봉 때문에 모르는 것을
   * "안 맞았다"로 적지 않는다.
   */
  streakCapped?: boolean;
  /**
   * 마지막 봉의 True Range ÷ ATR. "변동성이 평소의 몇 배인가" 다.
   *
   * **고가·저가가 있을 때만 있다.** 종가 근사 ATR(`atrBasis:
   * 'close_only'`)로 나누면 갭을 못 본 분모가 되어 배수가 부풀어 오른다.
   */
  trRatio?: number;
}

/**
 * 조건 하나의 판정.
 *
 * **`pass: false` 하나로 뭉뚱그리지 않는다.** 예전에는 셋이 전부
 * `pass: false`였다:
 *
 *   FAIL          조건을 봤고, 안 맞았다          — 나중에 맞을 수 있다
 *   DATA_MISSING  지표를 계산할 봉이 모자랐다      — 봉이 쌓이면 맞을 수 있다
 *   UNSUPPORTED   엔진이 이 지표·연산자를 모른다   — **영원히 안 맞는다**
 *
 * 화면에서 셋이 똑같이 "조건 불충족"으로 보이면, 사용자는 영원히 안 걸릴
 * 전략을 켜 두고 기다린다. 실제로 그렇게 돼 있었다.
 */
export type ConditionVerdict = 'PASS' | 'FAIL' | 'DATA_MISSING' | 'UNSUPPORTED';

export interface ConditionEvalResult {
  indicator: string;
  pass:      boolean;
  current:   string;    // 현재값 표시용
  expected:  string;    // 기대값
  verdict:   ConditionVerdict;
  /** 사람이 읽을 사유. UNSUPPORTED·DATA_MISSING일 때 무엇이 없는지 적는다 */
  note?:     string;
}

export interface ExecutionLog {
  id:           string;
  strategyId:   string;
  strategyName: string;
  asset:        string;
  timeframe:    string;
  action:       'buy' | 'sell';
  status:       ExecutionStatus;
  at:           number;
  mode:         'paper' | 'live';
  // 평가 결과
  conditionsAll: number;
  conditionsPass: number;
  conditionDetails: ConditionEvalResult[];
  indicators:    IndicatorSnapshot;
  // 체결 결과 (paper)
  filledPrice?: number;
  filledAmount?: number;
  filledQuantity?: number;
  // 거부 사유
  reason?:      string;
  // 귀속(attribution) — 성적표/프로필 분리용
  aiSource?:    string;    // 'claude' | 'gpt' | 'gemini' | 'grok' | 'rule'
  profileId?:   string;    // 'SCALP_HIGH_LEV' | 'SWING_LOW_LEV'
}
