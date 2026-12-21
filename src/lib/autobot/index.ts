/**
 * src/lib/autobot/index.ts
 * 핵심 자동매매 로직 모듈 (참고용 — 실제 거래는 별도 인프라 필요)
 *
 * 기반: 유튜브 "아빠가 삼남매에게" 채널의 매매 시스템 사양
 *  - 다단계 종목 필터링
 *  - 20/30일 눌림목 + 이격도 진입
 *  - ATR 기반 동적 손익절
 *  - 연속 확인 횟수(휩쏘 방어)
 *  - 매수 마진 컨트롤 (±0.5%)
 *  - 3분할 매수
 *  - 시간대 제어
 */

// ─────────────────────────────────────────────────────────────
// 1. 다단계 종목 필터링
// ─────────────────────────────────────────────────────────────
export interface FilterCriteria {
  market?:        'KOSPI' | 'KOSDAQ' | 'ALL';
  minMarketCap?:  number;     // 최소 시가총액 (원)
  maxMarketCap?:  number;     // 최대 시가총액 (원)
  minVolume?:     number;     // 최소 거래대금 (원)
  minPrice?:      number;
  maxPrice?:      number;
  // 재무건전성
  minRoe?:        number;     // 최소 ROE %
  minOpMargin?:   number;     // 최소 영업이익률 %
  maxDebtRatio?:  number;     // 최대 부채비율 %
  // 추세 (AND)
  ma5OverMa20?:   boolean;
  ma20OverMa60?:  boolean;
  rsiMin?:        number;
  rsiMax?:        number;
}

export interface CandidateAsset {
  symbol:       string;
  name:         string;
  market:       'KOSPI' | 'KOSDAQ';
  price:        number;
  marketCap:    number;
  volume:       number;
  roe?:         number;
  opMargin?:    number;
  debtRatio?:   number;
  ma5?:         number;
  ma20?:        number;
  ma60?:        number;
  rsi?:         number;
}

/**
 * 비교할 수 있는 수인가. 못 읽은 것은 `null` 이다.
 *
 * **왜 필요한가.** `NaN` 과의 비교는 전부 `false` 다. 그래서
 * `a.price < c.minPrice` 는 가격을 못 읽었을 때 "조건을 어기지 않았다"가
 * 되어 **그 종목이 필터를 통과했다**(기준 SHA `5c29f5d2` 실측: 가격 NaN
 * 종목이 minPrice·maxPrice 를 둔 필터를 통과 1개). 시총을 안 넘긴
 * 종목도 같았다.
 *
 * 바로 아랫줄의 재무 필터는 `(a.roe ?? -999)` 로 **못 읽은 것을
 * 제외**한다. 같은 함수 안에서 방향이 달랐던 것이다.
 */
function cmpNum(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 다단계 필터 통과 종목 반환.
 *
 * **기준을 건 항목을 못 읽으면 통과가 아니다.** 기준을 안 건 항목은
 * 못 읽어도 제외하지 않는다 — 사용자가 묻지 않은 것으로 걸러 내면
 * 목록이 조용히 비어 버린다.
 */
export function filterCandidates(
  assets: CandidateAsset[],
  c: FilterCriteria,
): CandidateAsset[] {
  const safeAssets = Array.isArray(assets) ? assets : [];
  return safeAssets.filter(a => {
    // 1차: 시장/시총/거래대금/가격
    if (c.market && c.market !== 'ALL' && a.market !== c.market) return false;
    const cap   = cmpNum(a.marketCap);
    const vol   = cmpNum(a.volume);
    const price = cmpNum(a.price);
    if (c.minMarketCap != null && (cap   == null || cap   < c.minMarketCap)) return false;
    if (c.maxMarketCap != null && (cap   == null || cap   > c.maxMarketCap)) return false;
    if (c.minVolume    != null && (vol   == null || vol   < c.minVolume))    return false;
    if (c.minPrice     != null && (price == null || price < c.minPrice))     return false;
    if (c.maxPrice     != null && (price == null || price > c.maxPrice))     return false;

    // 2차: 재무건전성
    if (c.minRoe       != null && (a.roe       ?? -999) < c.minRoe)       return false;
    if (c.minOpMargin  != null && (a.opMargin  ?? -999) < c.minOpMargin)  return false;
    if (c.maxDebtRatio != null && (a.debtRatio ??  999) > c.maxDebtRatio) return false;

    // 3차: 추세 (AND)
    if (c.ma5OverMa20  && !(Number.isFinite(a.ma5)  && Number.isFinite(a.ma20) && a.ma5!  > a.ma20!)) return false;
    if (c.ma20OverMa60 && !(Number.isFinite(a.ma20) && Number.isFinite(a.ma60) && a.ma20! > a.ma60!)) return false;
    if (c.rsiMin != null && (a.rsi ?? 0)   < c.rsiMin) return false;
    if (c.rsiMax != null && (a.rsi ?? 100) > c.rsiMax) return false;

    return true;
  });
}

// ─────────────────────────────────────────────────────────────
// 2. 눌림목 + 이격도 진입 조건 (20일/30일 주기)
// ─────────────────────────────────────────────────────────────
export interface PullbackInput {
  closes:        number[];   // 일봉 종가 배열
  maPeriod?:     number;     // 기본 20
  minDeviation?: number;     // 0.95 = MA의 95% 이하면 저점 판정 (기본 0.95)
  maxDeviation?: number;     // 0.98
}

export interface PullbackSignal {
  hit:          boolean;     // 진입 시그널
  /** 못 쟀으면 `null`. **0 으로 메우지 않는다** */
  currentPrice: number | null;
  ma:           number | null;
  /** currentPrice / ma. 못 쟀으면 `null` — **1(=MA에 붙어 있다)이 아니다** */
  deviation:    number | null;
  reason:       string;
}

/**
 * 이격도 기반 눌림목 포착 — 추세 안에서 단기 역배열 진입.
 *
 * **못 쟀을 때 숫자를 내지 않는다.** 기준 SHA `5c29f5d2` 에서 직접 재서:
 *
 *   detectPullback({ closes: [100, 101, 102] })        // 20MA 에 모자란다
 *     -> {"hit":false,"currentPrice":0,"ma":0,"deviation":1,"reason":"데이터 부족"}
 *
 * `deviation: 1` 은 **"현재가가 MA 에 정확히 붙어 있다"** 는 뜻이고,
 * 화면(`AutoBotLabPage` 눌림목 탭)이 그것을 **이격도 100.00%** 로 그린다.
 * 재지도 못한 값이 사실처럼 보인다 — 값을 비우면 바로 그 화면이 된다.
 *
 * 종가에 못 읽은 값이 섞여도 같았다: `ma` 가 `NaN` 이 되고 `ma > 0` 이
 * 거짓이라 `deviation` 이 fallback `1` 로 떨어져 역시 **이격도 100.00%**
 * 였다. 이제 둘 다 `null` 이고, 무엇이 없었는지 적는다.
 */
export function detectPullback(input: PullbackInput): PullbackSignal {
  const closes = Array.isArray(input?.closes) ? input.closes : [];
  const period = Number(input?.maPeriod ?? 20);
  const minDev = Number(input?.minDeviation ?? 0.95);
  const maxDev = Number(input?.maxDeviation ?? 0.98);
  const none = { hit: false, currentPrice: null, ma: null, deviation: null };

  if (!Number.isFinite(period) || period < 1) {
    return { ...none, reason: `MA 기간이 수가 아닙니다 (받은 값: ${String(input?.maPeriod)})` };
  }
  if (!Number.isFinite(minDev) || !Number.isFinite(maxDev)) {
    return { ...none, reason: '이격도 구간이 수가 아닙니다' };
  }
  if (closes.length < period) {
    return { ...none,
      reason: `종가 ${closes.length}개 — ${period}MA 를 만들려면 ${period}개가 필요합니다` };
  }

  const slice = closes.slice(-period);
  let sum = 0;
  for (const v of slice) {
    const n = Number(v);
    // **못 읽은 종가를 건너뛰지 않는다.** 빼고 평균을 내면 그것은
    // period 개의 평균이 아닌데 period MA 라고 내놓는 것이 된다.
    if (!Number.isFinite(n)) {
      return { ...none,
        reason: `최근 ${period}개 종가에 못 읽은 값이 섞여 있습니다 — 이격도를 내지 않습니다` };
    }
    sum += n;
  }
  const last = Number(closes[closes.length - 1]);
  const ma = sum / period;
  if (!Number.isFinite(ma) || !(ma > 0)) {
    return { ...none, reason: `${period}MA 가 0 이하입니다 — 이격도를 낼 수 없습니다` };
  }
  const dev = last / ma;
  if (!Number.isFinite(dev)) {
    return { ...none, reason: '이격도가 유한한 수가 아닙니다' };
  }

  if (dev >= minDev && dev <= maxDev) {
    return {
      hit:true, currentPrice:last, ma, deviation:dev,
      reason:`${period}MA 대비 ${(dev*100).toFixed(2)}% (이격 ${minDev*100}~${maxDev*100}%)`,
    };
  }
  return {
    hit:false, currentPrice:last, ma, deviation:dev,
    reason:`이격도 ${(dev*100).toFixed(2)}% — 진입 조건 외`,
  };
}

// ─────────────────────────────────────────────────────────────
// 3. ATR (Average True Range) 기반 동적 손익절
// ─────────────────────────────────────────────────────────────
export interface ATRInput {
  highs:  number[];
  lows:   number[];
  closes: number[];
  period?: number;  // 기본 20
}

/**
 * ATR 계산 (Wilder 방식). **못 쟀으면 `null`이다 — 0 이 아니다.**
 *
 * 0 을 돌려주면 `calcATRExit`이 그 0 으로 손익절가를 만들고, 그 값은
 * 진입가와 같아져 **"익절 도달"이 참이 된다**(측정값은 아래 머리말에
 * 있다). 못 쟀다는 것과 "변동폭이 0 이다"는 다른 말이다.
 *
 * **못 읽은 봉을 건너뛰지 않는다.** 예전에는 `continue` 로 빼고 남은
 * 것으로 평균을 냈다. 그러면 20봉 평균이 아닌 값을 20봉 평균이라고
 * 내놓는다 — 실측: 고가 하나가 `NaN` 인 40봉이 조용히 `1` 을 냈다.
 * 빠진 봉을 모르면 그 평균이 큰지 작은지도 모른다.
 */
export function calcATR(input: ATRInput): number | null {
  const { highs, lows, closes } = input;
  const period = input.period ?? 20;
  if (!Number.isFinite(period) || period <= 0) return null;
  if (!Array.isArray(highs) || !Array.isArray(lows) || !Array.isArray(closes)) return null;
  // 세 배열의 길이가 다르면 짝이 안 맞는 것이다. 맞춰 자르지 않는다 —
  // 어느 쪽이 밀렸는지 모르는 채로 고가·저가·종가를 묶으면 TR 이 거짓이 된다.
  if (highs.length !== lows.length || highs.length !== closes.length) return null;
  if (highs.length < period + 1) return null;

  // TR 은 i 와 i-1 을 함께 본다. period 개를 만들려면 마지막 period + 1 봉이
  // **전부** 읽혀야 한다.
  const start = highs.length - period - 1;
  const trs: number[] = [];
  for (let i = start + 1; i < highs.length; i++) {
    const h = Number(highs[i]), l = Number(lows[i]), pc = Number(closes[i - 1]);
    if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(pc)) return null;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (!Number.isFinite(tr)) return null;
    trs.push(tr);
  }
  if (trs.length < period) return null;
  const avg = trs.reduce((s, v) => s + v, 0) / trs.length;
  return Number.isFinite(avg) ? avg : null;
}

export interface ATRExitInput {
  entryPrice:    number;
  currentPrice:  number;
  atr:           number;
  side:          'long' | 'short';
  takeMultiple?: number;   // ATR × N → 익절 (기본 1.2)
  stopMultiple?: number;   // ATR × N → 손절 (기본 1.0)
}

export interface ATRExitResult {
  /** 못 쟀으면 `null`. **진입가나 0 으로 메우지 않는다** */
  takeProfitPrice: number | null;
  stopLossPrice:   number | null;
  shouldTakeProfit: boolean;
  shouldStopLoss:   boolean;
  unrealizedPct:    number | null;
  distanceToTP:     number | null;
  distanceToSL:     number | null;
  /**
   * 판정에 필요한 값을 다 읽었나.
   *
   * `false` 면 위의 숫자는 **전부 `null`** 이고 `shouldTakeProfit`·
   * `shouldStopLoss` 는 **둘 다 false** 다. 못 쟀는데 "도달"이라고
   * 적지 않는다 — 화면은 `reason` 을 그려야 한다.
   */
  usable: boolean;
  /** `usable: false` 일 때 무엇이 없었는지 */
  reason?: string;
}

/** 유한한 양수만. `''`·`NaN`·0·음수는 "모름"이다 */
function posOrNull(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const REFUSED = (reason: string): ATRExitResult => ({
  takeProfitPrice: null, stopLossPrice: null,
  shouldTakeProfit: false, shouldStopLoss: false,
  unrealizedPct: null, distanceToTP: null, distanceToSL: null,
  usable: false, reason,
});

/**
 * ATR 기반 동적 익절/손절 가격 계산.
 *
 * **못 읽은 값이 있으면 숫자를 내지 않는다.** 기준 SHA `163c3f33` 에서
 * 직접 재서 찾은 고장 — 화면(`AutoBotLabPage`)의 `toNum` 은 숫자가
 * 아니면 **0** 을 넘긴다. 그래서 ATR 칸을 비우면:
 *
 *   진입가 100000 · 현재가 102000 · ATR 칸 비움
 *     -> 익절가 100000 · 손절가 100000 (둘 다 진입가)
 *     -> shouldTakeProfit = true
 *     -> 화면이 "익절 시그널 발동" 을 그린다
 *
 * 진입가 칸을 비우면 더 나빴다 — 손절가가 **-2500(음수 가격)** 이고
 * 역시 "익절 도달" 이었다. 둘 다 `CLAUDE.md` 의 "UNKNOWN 을 0으로 적지
 * 않는다" 를 어긴 자리다.
 *
 * 배수도 같다. `takeMultiple ?? 1.2` 는 **0 을 기본값으로 바꾸지 않는다**
 * (0 은 nullish 가 아니다). 그래서 배수 칸을 비우면 손익절가가 진입가가
 * 됐다. 양수가 아닌 배수는 거절한다.
 */
export function calcATRExit(input: ATRExitInput): ATRExitResult {
  const side = input.side;
  if (side !== 'long' && side !== 'short') {
    return REFUSED('방향(long/short)을 읽지 못했습니다');
  }
  const entryPrice   = posOrNull(input.entryPrice);
  const currentPrice = posOrNull(input.currentPrice);
  const atr          = posOrNull(input.atr);
  const tk = input.takeMultiple === undefined ? 1.2 : posOrNull(input.takeMultiple);
  const st = input.stopMultiple === undefined ? 1.0 : posOrNull(input.stopMultiple);

  const missing: string[] = [];
  if (entryPrice   == null) missing.push('진입가');
  if (currentPrice == null) missing.push('현재가');
  // ATR 0 은 "변동폭이 없다" 가 아니라 거의 항상 "못 쟀다" 다. 0 으로
  // 손익절가를 만들면 둘 다 진입가가 되어 판정이 뜻을 잃는다.
  if (atr          == null) missing.push('ATR');
  if (tk           == null) missing.push('익절 배수');
  if (st           == null) missing.push('손절 배수');
  if (missing.length > 0) {
    return REFUSED(`${missing.join(' · ')}을 읽지 못했습니다 — 손익절가를 지어내지 않습니다`);
  }

  const sign = side === 'long' ? 1 : -1;
  const tp = entryPrice! + sign * atr! * tk!;
  const sl = entryPrice! - sign * atr! * st!;
  if (!Number.isFinite(tp) || !Number.isFinite(sl)) {
    return REFUSED('손익절가가 유한한 수가 아닙니다');
  }
  const unrealizedPct = ((currentPrice! - entryPrice!) / entryPrice!) * 100 * sign;

  return {
    takeProfitPrice: tp,
    stopLossPrice:   sl,
    shouldTakeProfit: side === 'long' ? currentPrice! >= tp : currentPrice! <= tp,
    shouldStopLoss:   side === 'long' ? currentPrice! <= sl : currentPrice! >= sl,
    unrealizedPct,
    distanceToTP: Math.abs(currentPrice! - tp),
    distanceToSL: Math.abs(currentPrice! - sl),
    usable: true,
  };
}

// ─────────────────────────────────────────────────────────────
// 4. 연속 확인 횟수 (휩쏘 방어)
// ─────────────────────────────────────────────────────────────
export class ConsecutiveConfirmer {
  private count = 0;
  constructor(public readonly required: number = 3) {}

  /** 조건 충족 시 호출 — required 횟수 연속이면 true */
  tick(conditionMet: boolean): boolean {
    if (conditionMet) {
      this.count++;
      return this.count >= this.required;
    }
    this.count = 0;
    return false;
  }

  reset()  { this.count = 0; }
  current(){ return this.count; }
}

// ─────────────────────────────────────────────────────────────
// 5. 매수 허용 마진 (±0.5%)
// ─────────────────────────────────────────────────────────────
export interface MarginCheckInput {
  triggerPrice: number;   // 발동가
  currentPrice: number;
  marginPct?:   number;   // ±0.5% = 0.005 (기본)
}

/** 발동가 근처 좁은 밴드에서만 매수 허용 */
export function isWithinBuyMargin(input: MarginCheckInput): boolean {
  const { triggerPrice, currentPrice } = input;
  const margin = input.marginPct ?? 0.005;
  if (triggerPrice <= 0) return false;
  const diff = Math.abs(currentPrice - triggerPrice) / triggerPrice;
  return diff <= margin;
}

// ─────────────────────────────────────────────────────────────
// 6. 3분할 매수 시스템
// ─────────────────────────────────────────────────────────────
export interface SplitBuyConfig {
  totalCapital:  number;
  splits:        number;    // 기본 3
  ratios?:       number[];  // 각 차수 비중 (합 = 1), 미지정 시 균등
  priceLevels:   number[];  // 각 차수 발동가 (내림차순 — 1차가 가장 높음)
}

export interface SplitBuyOrder {
  level:    number;          // 1, 2, 3
  price:    number;
  capital:  number;
  quantity: number;          // 추정 수량
}

/** 3분할 매수 주문 시퀀스 생성 */
export function planSplitBuy(c: SplitBuyConfig): SplitBuyOrder[] {
  const n = c.splits || 3;
  const safeLevels = (Array.isArray(c.priceLevels) ? c.priceLevels : []).slice(0, n);
  if (safeLevels.length === 0 || c.totalCapital <= 0) return [];
  const ratios = Array.isArray(c.ratios) && c.ratios.length === safeLevels.length
    ? c.ratios
    : safeLevels.map(() => 1 / safeLevels.length);
  return safeLevels.map((price, i) => {
    const cap = c.totalCapital * (ratios[i] ?? 0);
    return {
      level:    i + 1,
      price,
      capital:  cap,
      quantity: price > 0 ? cap / price : 0,
    };
  });
}

// ─────────────────────────────────────────────────────────────
// 7. 엔진 구동 시간대 통제
// ─────────────────────────────────────────────────────────────
export interface TradingHourWindow {
  startHour:   number;       // KST 0-23
  startMinute: number;
  endHour:     number;
  endMinute:   number;
  label:       string;
}

export const DEFAULT_TRADING_WINDOWS: TradingHourWindow[] = [
  { startHour: 9,  startMinute: 30, endHour: 11, endMinute: 30, label: '오전 안정 구간'   },
  { startHour: 14, startMinute: 10, endHour: 15, endMinute: 30, label: '종가 모멘텀 구간' },
];

/** 현재 시각이 운용 윈도우에 속하는지 — 변동성 큰 시간대 회피 */
export function isWithinTradingHours(
  windows: TradingHourWindow[] = DEFAULT_TRADING_WINDOWS,
  now: Date = new Date(),
): boolean {
  const safe = Array.isArray(windows) ? windows : [];
  const h = now.getHours();
  const m = now.getMinutes();
  const cur = h * 60 + m;
  return safe.some(w => {
    const start = w.startHour * 60 + w.startMinute;
    const end   = w.endHour   * 60 + w.endMinute;
    return cur >= start && cur <= end;
  });
}

// ─────────────────────────────────────────────────────────────
// 8. 전략 프리셋 (스캘핑, 지지선, 추세선)
// ─────────────────────────────────────────────────────────────
export type StrategyType = 'breakout_scalp' | 'support_bounce' | 'trendline_pull' | 'ma_pullback';

export interface StrategyPreset {
  id:           StrategyType;
  name:         string;
  desc:         string;
  takeProfitMult: number;  // ATR 익절 배수
  stopLossMult:   number;
  confirmCount:   number;  // 연속 확인
  buyMarginPct:   number;
  splits:         number;
}

export const STRATEGY_PRESETS: Record<StrategyType, StrategyPreset> = {
  breakout_scalp: {
    id:'breakout_scalp', name:'고점 돌파 스캘핑',
    desc:'돌파 직후 빠르게 익절 (휩쏘 위험 → 낮은 익절폭)',
    takeProfitMult: 0.5, stopLossMult: 0.8,
    confirmCount: 2, buyMarginPct: 0.003, splits: 1,
  },
  support_bounce: {
    id:'support_bounce', name:'지지선 매매',
    desc:'주요 지지선 반등 노림 — 3분할 진입',
    takeProfitMult: 1.5, stopLossMult: 1.0,
    confirmCount: 3, buyMarginPct: 0.005, splits: 3,
  },
  trendline_pull: {
    id:'trendline_pull', name:'추세선 눌림',
    desc:'상승추세 중 눌림목 진입',
    takeProfitMult: 1.2, stopLossMult: 1.0,
    confirmCount: 3, buyMarginPct: 0.005, splits: 2,
  },
  ma_pullback: {
    id:'ma_pullback', name:'이평선 눌림 (20/30일)',
    desc:'20MA 이격도 95~98% 진입',
    takeProfitMult: 1.2, stopLossMult: 1.0,
    confirmCount: 3, buyMarginPct: 0.005, splits: 3,
  },
};
