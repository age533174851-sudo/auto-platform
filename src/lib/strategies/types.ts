// src/lib/strategies/types.ts
// 사용자가 만든 전략 (JSON 직렬화 가능)

export type StrategyMarket = 'crypto' | 'stock' | 'etf' | 'forex' | 'futures';
export type StrategyMode   = 'paper' | 'live';   // 모의/실전
export type StrategyAction = 'buy' | 'sell';
export type StrategyTimeframe = '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d';

export type IndicatorName =
  | 'RSI' | 'MACD' | 'EMA' | 'SMA' | 'BB'
  | 'Volume' | 'PriceChange' | 'FundingRate'
  | 'MA_Cross' | 'Ichimoku' | 'Stochastic' | 'ATR';

export type Operator =
  | '<=' | '<' | '>=' | '>' | '=='
  | 'cross_above' | 'cross_below'
  | 'golden_cross' | 'dead_cross'
  | 'breakout_above' | 'break_below'
  | 'streak_up' | 'streak_down'
  | 'volume_surge' | 'volatility_spike';

export interface StrategyCondition {
  indicator: IndicatorName;
  operator?: Operator;
  value?:    number | string;
  period?:   number;
  signal?:   string;   // golden_cross 등에서 사용
}

export interface StrategyOrder {
  type:     'market' | 'limit';
  amount:   number;        // 주문 금액
  currency: 'KRW' | 'USD';
  limitPrice?: number;
}

export interface StrategyRisk {
  takeProfitPct:    number;
  stopLossPct:      number;
  maxDailyLossPct?: number;
  leverage?:        number;     // 선물 전략 레버리지 (수동 지정 시)
  // 고정 리스크 모델 (Fixed Fractional Sizing)
  useFixedRisk?:    boolean;    // true면 리스크% 기반 수량 자동 계산
  riskPerTradePct?: number;     // 1회 매매 최대 손실 (총자본 대비 %, 예: 2)
  atrMultiplier?:   number;     // ATR 손절 배수 (예: 1.5)
  maxLeverage?:     number;     // 역산 레버리지 상한 (안전, 예: 10)
}

export interface UserStrategy {
  id:          string;
  name:        string;
  asset:       string;          // 'BTC', 'TSLA' 등
  market:      StrategyMarket;
  timeframe:   StrategyTimeframe;
  mode:        StrategyMode;
  action:      StrategyAction;
  conditions:  StrategyCondition[];
  order:       StrategyOrder;
  risk:        StrategyRisk;
  enabled:     boolean;
  createdAt:   number;
  updatedAt:   number;
  lastSignal?: { at: number; result: 'triggered' | 'skipped' | 'error'; reason?: string };
  marketFilter?: 'any' | 'trend_only' | 'range_only' | 'avoid_highvol';
  avoidEconEvents?: boolean;   // CPI/FOMC/NFP 발표 전후 거래중지
  source?:     'manual' | 'ai';
  prompt?:     string;          // AI 생성 시 원본 자연어
  connectionId?: string;        // live 모드 시 사용할 거래소 연결 ID
}

// 지표/조건 라벨 (UI 표시용)
export const INDICATOR_LABEL: Record<IndicatorName, string> = {
  RSI:          'RSI (상대강도)',
  MACD:         'MACD',
  EMA:          'EMA (지수이평)',
  SMA:          'SMA (단순이평)',
  BB:           '볼린저밴드',
  Volume:       '거래량',
  PriceChange:  '가격 변동률',
  FundingRate:  '펀딩비',
  MA_Cross:     '이평선 크로스',
  Ichimoku:     '일목구름',
  Stochastic:   '스토캐스틱',
  ATR:          'ATR (변동성)',
};

export const OPERATOR_LABEL: Record<Operator, string> = {
  '<=':            '이하',
  '<':             '미만',
  '>=':            '이상',
  '>':             '초과',
  '==':            '같음',
  'cross_above':   '상향 돌파',
  'cross_below':   '하향 이탈',
  'golden_cross':  '골든크로스',
  'dead_cross':    '데드크로스',
  'breakout_above':'돌파',
  'break_below':   '이탈',
  'streak_up':     '연속 상승',
  'streak_down':   '연속 하락',
  'volume_surge':  '거래량 급증',
  'volatility_spike': '변동성 확대',
};

export const TIMEFRAME_LABEL: Record<StrategyTimeframe, string> = {
  '1m':'1분','5m':'5분','15m':'15분','30m':'30분','1h':'1시간','4h':'4시간','1d':'일봉',
};

export const MARKET_LABEL: Record<StrategyMarket, string> = {
  crypto: '암호화폐', stock: '주식', etf: 'ETF', forex: '환율', futures: '선물',
};

/**
 * 사용자가 고른 연산자 — **저장된 자리가 둘이다.**
 *
 * 전략 빌더는 `golden_cross` · `dead_cross` · `volume_surge` ·
 * `volatility_spike` 네 개를 `signal` 에 적고 `operator` 를 비운다
 * (`StrategyBuilderPage.tsx` 의 연산자 드롭다운). 자연어 해석기는 같은 뜻을
 * `operator` 에 적는다 (`api/strategies/parse/route.ts` 의 '거래량 급증').
 *
 * 읽는 쪽이 한 자리만 보면 **같은 선택이 다른 판정을 받는다.** 실측(기준
 * a4818eac, 거래량이 평균의 1.64배인 봉): 빌더로 만든 「거래량 급증」은
 * `signal` 이 안 읽혀 기본값 1.5배로 **통과**했고, 자연어로 만든 같은 조건은
 * 2배 기준으로 **미달**이었다. 사용자가 고른 것은 급증 하나뿐이다.
 *
 * 분기마다 두 자리를 기억하게 하지 않는다 — **읽는 쪽은 여기만 쓴다.**
 * 우선순위는 엔진이 이미 교차 연산자에 쓰던 것(`signal` 먼저)을 그대로 둔다.
 * 두 자리가 동시에 채워진 저장 행이 있는지는 확인하지 못했다(UNKNOWN) —
 * 없다고 적지 않으므로, 기존 판정을 바꾸지 않는 쪽을 고른다.
 */
export function chosenOperator(
  cond: Pick<StrategyCondition, 'operator' | 'signal'>,
): string | undefined {
  // `??` 로는 안 된다. 빈 문자열은 **값이 있는 것으로 취급돼** 뒤 자리를
  // 가린다 — `{ signal: '', operator: '>=' }` 가 "연산자 안 고름"이 되어
  // 사용자가 고른 비교 기준이 기본값으로 바뀌었다(내 시험이 잡았다).
  // 빈 자리는 두 쪽 다 "안 고름"이다.
  const chosen = (v: string | undefined) => (v == null || v === '' ? undefined : v);
  return chosen(cond.signal) ?? chosen(cond.operator);
}
