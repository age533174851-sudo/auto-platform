// src/lib/strategies/promptParse.ts
//
// **자연어로 적은 전략을 전략으로 바꾸는 유일한 곳.**
//
// 왜 라우트 밖으로 나왔나
// ──────────────────────
// 이 판단은 `/api/strategies/parse` 안에 함수로 묻혀 있었고 export 가
// 없어서 **시험을 붙일 수가 없었다.** 그래서 아래 결함 여섯 개가 전부
// 아무 경고 없이 돌고 있었다 (2026-12-02, main 5c29f5d2 에서 라우트를
// 실제로 호출해 측정한 값):
//
//   입력                              저장된 전략        맞는 값
//   ─────────────────────────────── ───────────────── ─────────
//   15분봉에서 RSI 30 이하면 매수      timeframe 5m      15m
//   15분 봉 RSI 과매도 진입            action sell       buy
//   비트코인이 5% 하락하면 매수        action sell       buy
//   익절 없이 손절 3%로 BTC 매수       익절 3%           익절 미지정
//   1,000만원으로 BTC 매수             10만원            1000만원
//   0.5만원으로 BTC 매수               5만원             5천원
//
// 경고는 한 건도 붙지 않았다. 사용자가 적은 전략과 다른 전략이 돌면서
// 화면에는 아무 표시가 없었다.
//
// 라우트의 경로가 둘이다 — 둘 다 여기를 지난다
// ─────────────────────────────────────────
// 모델(키가 있을 때)과 정규식(키가 없거나 모델이 실패할 때) 두 갈래가
// 있었고, 모델 갈래는 **검증이 한 줄도 없었다** — 돌려받은 JSON 을 그대로
// 펼쳐 `confidence: 0.85` 로 내보냈다. 이 엔진이 쓸 수 없는 지표 이름이
// 와도, `conditions` 가 비어 있어도 통과했다. 조건이 비면 그 전략은
// **영원히 발동하지 않는다.** 그래서 두 갈래가 같은 `reconcileParsed()`
// 를 지나게 했다. 같은 판단이 두 곳에 있으면 언젠가 갈린다.
//
// 어휘는 `./types` 의 라벨 표에서 가져온다
// ──────────────────────────────────────
// 지표·연산자·봉·시장의 목록을 여기에 다시 적지 않는다. `INDICATOR_LABEL`
// 등이 이미 런타임 표이고, 그것이 UI 가 그리는 목록이다. 손으로 베껴
// 두면 새 지표가 생길 때 이 파일이 먼저 낡는다.

import {
  INDICATOR_LABEL,
  OPERATOR_LABEL,
  TIMEFRAME_LABEL,
  MARKET_LABEL,
  type IndicatorName,
  type Operator,
  type StrategyAction,
  type StrategyCondition,
  type StrategyMarket,
  type StrategyTimeframe,
} from './types';

// 기준값을 수로 읽는 판단은 이 파일에 짓지 않는다 — 그 자리는 하나다.
// **상대 경로로 부른다.** `scripts/test-strategy-prompt-parse.mjs` 는 이
// 모듈을 웹팩 없이 그 자리에서 컴파일해 돌린다.
import { conditionThreshold } from './conditionValue';

export const TIMEFRAMES = Object.keys(TIMEFRAME_LABEL) as StrategyTimeframe[];
export const INDICATORS = Object.keys(INDICATOR_LABEL) as IndicatorName[];
export const OPERATORS  = Object.keys(OPERATOR_LABEL)  as Operator[];
export const MARKETS    = Object.keys(MARKET_LABEL)    as StrategyMarket[];

export const DEFAULT_AMOUNT_KRW = 100_000;
export const DEFAULT_TAKE_PROFIT_PCT = 5;
export const DEFAULT_STOP_LOSS_PCT = 2;

/**
 * 토큰이 낱말로 서 있는가.
 *
 * 앞은 **숫자만** 막는다 — `15분` 안의 `5분`을 막으려는 것이고, `rsi15분`
 * 처럼 글자가 앞에 오는 것은 막을 이유가 없다.
 * 뒤는 숫자를 막고, 토큰이 영문자로 끝나면 영문자도 막는다 — `1min`
 * 안의 `1m` 을 막는다.
 */
function standsAlone(haystack: string, token: string): boolean {
  const endsAscii = /[a-z]$/.test(token);
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(token, from);
    if (at < 0) return false;
    const before = at > 0 ? haystack[at - 1] : '';
    const after = haystack[at + token.length] ?? '';
    const beforeOk = !/[0-9]/.test(before);
    const afterOk = !/[0-9]/.test(after) && !(endsAscii && /[a-z]/.test(after));
    if (beforeOk && afterOk) return true;
    from = at + 1;
  }
}

/**
 * 봉을 읽는다. **긴 토큰부터** 본다 — 이것이 `15분 → 5m` 결함의 수정이다.
 * 못 읽으면 `null`: 기본값은 부르는 쪽이 경고와 함께 넣는다.
 */
export function detectTimeframe(prompt: string): StrategyTimeframe | null {
  // 공백을 지운다 — 사람은 `15 분 봉` 이라고도 적는다.
  const p = prompt.toLowerCase().replace(/\s+/g, '');
  const tokens: Array<{ tf: StrategyTimeframe; token: string }> = [];
  for (const tf of TIMEFRAMES) {
    tokens.push({ tf, token: tf });                       // '15m'
    tokens.push({ tf, token: TIMEFRAME_LABEL[tf] });      // '15분'
  }
  tokens.sort((a, b) => b.token.length - a.token.length);
  for (const { tf, token } of tokens) {
    if (standsAlone(p, token.toLowerCase())) return tf;
  }
  if (standsAlone(p, '하루')) return '1d';
  return null;
}

/** 지표의 **상태** 이름. 주문이 아니다 — `과매도` 는 매도 지시가 아니다. */
const NOT_AN_ORDER = ['과매도', '과매수', '공매도 금지'];

const BUY_WORDS  = ['매수', '롱', 'buy', 'long', '진입한다'];
const SELL_WORDS = ['매도', '숏', 'sell', 'short'];

export interface ActionRead {
  action: StrategyAction;
  /** 매수와 매도가 함께 적혀 있었다. */
  ambiguous: boolean;
  /** 주문 낱말을 하나도 못 찾았다 — `action` 은 기본값이다. */
  found: boolean;
}

/**
 * 매수/매도를 읽는다.
 *
 * 고친 것 둘:
 *   ① `하락`·`상승`은 **조건**이고 주문이 아니다. 예전에는 `/하락/` 하나로
 *      매도가 됐고, "5% 하락하면 매수"가 매도 전략으로 저장됐다.
 *   ② `과매도`를 먼저 지운다. 예전에는 "RSI 과매도 진입"이 매도가 됐다.
 *
 * 둘이 함께 적혀 있으면 **뒤에 적힌 것**을 쓰고 애매함을 알린다 — 문장은
 * 보통 조건을 먼저 적고 주문을 뒤에 적는다.
 */
export function detectAction(prompt: string): ActionRead {
  let p = prompt.toLowerCase();
  for (const w of NOT_AN_ORDER) p = p.split(w).join('·'.repeat(w.length));

  const lastOf = (words: string[]) =>
    words.reduce((best, w) => Math.max(best, p.lastIndexOf(w.toLowerCase())), -1);

  const buyAt = lastOf(BUY_WORDS);
  const sellAt = lastOf(SELL_WORDS);
  if (buyAt < 0 && sellAt < 0) return { action: 'buy', ambiguous: false, found: false };
  const both = buyAt >= 0 && sellAt >= 0;
  return { action: sellAt > buyAt ? 'sell' : 'buy', ambiguous: both, found: true };
}

const PCT = '(?:%|％|퍼센트|프로)';

/** 익절·손절을 가리키는 낱말. 두 곳(결정적 경로·모델 경로)이 같은 목록을 쓴다. */
export const TP_WORDS = ['익절', '목표\\s*수익', 'target', 'tp'];
export const SL_WORDS = ['손절', 'stop\\s*loss', 'sl'];

/**
 * `익절 5%` 처럼 **낱말에 붙은** 퍼센트만 읽는다.
 *
 * 예전 정규식은 `(?:익절|tp)[^0-9]*(\d+)` 였다. `[^0-9]*` 가 문장을 가로질러
 * 다음 숫자까지 건너뛰므로 **"익절 없이 손절 3%" 가 익절 3% 가 됐다** —
 * 사용자가 적지 않은 익절을 손절 숫자에서 만들어 냈다.
 */
function readPct(prompt: string, words: string[]): number | null {
  const p = prompt.toLowerCase();
  const name = `(?:${words.join('|')})`;
  const after = new RegExp(`${name}\\s*(?:은|는|이|가|을|를|:|=)?\\s*(\\d+(?:\\.\\d+)?)\\s*${PCT}`);
  const before = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${PCT}\\s*(?:에서|에|쯤|정도)?\\s*${name}`);
  for (const re of [after, before]) {
    const m = p.match(re);
    if (m) {
      const v = parseFloat(m[1]);
      if (Number.isFinite(v) && v > 0) return v;
    }
  }
  return null;
}

/** 그 낱말이 문장에 아예 등장했는가 — 숫자를 못 읽은 것과 안 적은 것을 구분한다. */
function mentions(prompt: string, words: string[]): boolean {
  const p = prompt.toLowerCase();
  return words.some(w => p.includes(w));
}

const UNIT_MULTIPLIER: Record<string, number> = { 억: 100_000_000, 만: 10_000, 천: 1_000 };

/**
 * 주문 금액을 읽는다. 쉼표와 소수점을 **먼저** 처리한다.
 *
 * 예전 정규식은 `(\d+)\s*(만원|만)` 이었다:
 *   `1,000만원` → `000만원` 이 걸려 0 → 유효성 검사에 걸려 10만원 (100배 작게)
 *   `0.5만원`   → `5만원`   이 걸려 5만원          (10배 크게)
 * 둘 다 경고 없이 조용히 바뀌었다.
 */
export function detectAmount(prompt: string): number | null {
  const p = prompt.toLowerCase().replace(/\s+/g, '');
  const num = '(\\d[\\d,]*(?:\\.\\d+)?)';
  const forms = [
    new RegExp(`${num}(억|만|천)원`),
    new RegExp(`${num}(억|만|천)(?=[^원]|$)`),
    new RegExp(`${num}원`),
  ];
  for (const re of forms) {
    const m = p.match(re);
    if (!m) continue;
    const base = parseFloat(m[1].replace(/,/g, ''));
    const mult = m[2] ? UNIT_MULTIPLIER[m[2]] : 1;
    const v = base * mult;
    if (Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

const KR_TICKER: Record<string, string> = {
  '비트코인': 'BTC', '이더리움': 'ETH', '솔라나': 'SOL', '리플': 'XRP',
  '도지': 'DOGE', '에이다': 'ADA', '삼성전자': '005930', '애플': 'AAPL',
  '테슬라': 'TSLA', '엔비디아': 'NVDA', '나스닥': 'QQQ',
};
const TICKERS = [
  'btc','eth','sol','xrp','doge','ada','bnb','avax','dot','link',
  'aapl','tsla','nvda','msft','googl','amzn','meta','spy','qqq','005930',
];
const STOCK_TICKERS = ['AAPL','TSLA','NVDA','MSFT','GOOGL','AMZN','META','005930'];
const ETF_TICKERS = ['SPY','QQQ'];

export function detectAsset(prompt: string): string | null {
  for (const k of Object.keys(KR_TICKER)) if (prompt.includes(k)) return KR_TICKER[k];
  // 호가 통화를 떼어 낸다 — 사람은 `BTCUSDT`·`ADAUSDT` 라고도 적는다.
  const p = prompt.toLowerCase().replace(/usdt|usdc|busd|krw|usd/g, ' ');
  for (const t of TICKERS) if (standsAlone(p, t)) return t.toUpperCase();
  return null;
}

export function marketOf(asset: string): StrategyMarket {
  if (ETF_TICKERS.includes(asset)) return 'etf';
  if (STOCK_TICKERS.includes(asset) || /^\d{6}$/.test(asset)) return 'stock';
  return 'crypto';
}

/** 조건을 읽는다. 하나도 못 읽으면 빈 배열 — 기본 조건은 부르는 쪽이 넣는다. */
export function detectConditions(prompt: string): { conditions: StrategyCondition[]; warnings: string[] } {
  const p = prompt.toLowerCase();
  const conditions: StrategyCondition[] = [];
  const warnings: string[] = [];

  const rsi = p.match(new RegExp(`rsi\\s*(?:가|는|이)?\\s*(\\d+(?:\\.\\d+)?)\\s*(이하|이상|미만|초과|<=|>=|<|>)`));
  if (rsi) {
    const raw = rsi[2];
    const op: Operator =
      raw === '이하' || raw === '<=' ? '<=' :
      raw === '이상' || raw === '>=' ? '>=' :
      raw === '미만' || raw === '<'  ? '<'  : '>';
    conditions.push({ indicator: 'RSI', operator: op, value: parseFloat(rsi[1]) });
  } else if (p.includes('rsi')) {
    const oversold = p.includes('과매도');
    conditions.push({ indicator: 'RSI', operator: oversold ? '<=' : '>=', value: oversold ? 30 : 70 });
    warnings.push(`RSI 수치를 못 읽어 ${oversold ? '과매도 30 이하' : '70 이상'}로 넣었습니다 — 확인하세요`);
  }

  if (/macd/.test(p) && /골든\s*크로스|golden/.test(p)) conditions.push({ indicator: 'MACD', operator: 'golden_cross', signal: 'golden_cross' });
  else if (/macd/.test(p) && /데드\s*크로스|dead/.test(p)) conditions.push({ indicator: 'MACD', operator: 'dead_cross', signal: 'dead_cross' });
  else if (/골든\s*크로스|golden\s*cross/.test(p)) conditions.push({ indicator: 'MA_Cross', operator: 'golden_cross', signal: 'golden_cross' });
  else if (/데드\s*크로스|dead\s*cross/.test(p)) conditions.push({ indicator: 'MA_Cross', operator: 'dead_cross', signal: 'dead_cross' });

  if (/일목|ichimoku/.test(p)) {
    if (/돌파|breakout/.test(p)) conditions.push({ indicator: 'Ichimoku', operator: 'breakout_above' });
    else if (/이탈|break\s*below/.test(p)) conditions.push({ indicator: 'Ichimoku', operator: 'break_below' });
    else conditions.push({ indicator: 'Ichimoku', operator: 'golden_cross' });
  }

  if (/ema/.test(p) && /돌파|cross/.test(p)) conditions.push({ indicator: 'EMA', operator: 'cross_above' });
  if (/거래량.*(급증|증가|터지)|volume\s*surge/.test(p)) conditions.push({ indicator: 'Volume', operator: 'volume_surge' });
  if (/변동성.*(확대|급증)|volatility\s*spike/.test(p)) conditions.push({ indicator: 'ATR', operator: 'volatility_spike' });
  if (/(\d+)\s*(?:봉|일|번)?\s*연속\s*상승/.test(p)) conditions.push({ indicator: 'PriceChange', operator: 'streak_up' });
  else if (/(\d+)\s*(?:봉|일|번)?\s*연속\s*하락/.test(p)) conditions.push({ indicator: 'PriceChange', operator: 'streak_down' });

  return { conditions, warnings };
}

export interface ParsedStrategy {
  name: string;
  asset: string;
  market: StrategyMarket;
  timeframe: StrategyTimeframe;
  action: StrategyAction;
  conditions: StrategyCondition[];
  order: { type: 'market' | 'limit'; amount: number; currency: 'KRW' | 'USD'; limitPrice?: number };
  risk: { takeProfitPct: number; stopLossPct: number; maxDailyLossPct: number };
}

export interface ParseResult {
  strategy: ParsedStrategy;
  warnings: string[];
  confidence: number;
}

/** 경고가 많을수록 낮다. 경고가 있는데 0.85 를 적는 일을 막는다. */
export function confidenceOf(base: number, warnings: string[]): number {
  const v = base - 0.1 * warnings.length;
  return Math.round(Math.max(0.2, Math.min(base, v)) * 100) / 100;
}

/** 자연어 → 전략. 모델이 없거나 실패했을 때의 결정적 경로. */
export function parseStrategyPrompt(prompt: string): ParseResult {
  const warnings: string[] = [];

  let asset = detectAsset(prompt);
  if (!asset) { asset = 'BTC'; warnings.push('종목을 못 찾아 BTC로 넣었습니다 — 확인하세요'); }
  const market = marketOf(asset);

  let timeframe = detectTimeframe(prompt);
  if (!timeframe) { timeframe = '1h'; warnings.push('봉 길이를 못 찾아 1시간으로 넣었습니다 — 확인하세요'); }

  const act = detectAction(prompt);
  if (!act.found) warnings.push('매수/매도를 못 찾아 매수로 넣었습니다 — 확인하세요');
  else if (act.ambiguous) warnings.push(`매수와 매도가 같이 적혀 있어 뒤에 적힌 ${act.action === 'buy' ? '매수' : '매도'}로 읽었습니다 — 확인하세요`);

  const got = detectConditions(prompt);
  const conditions = got.conditions;
  warnings.push(...got.warnings);
  if (conditions.length === 0) {
    conditions.push({ indicator: 'RSI', operator: '<=', value: 30 });
    warnings.push('진입 조건을 못 읽어 RSI 30 이하를 넣었습니다 — 확인하세요');
  }

  let amount = detectAmount(prompt);
  if (amount == null) { amount = DEFAULT_AMOUNT_KRW; warnings.push(`주문 금액을 못 찾아 ${DEFAULT_AMOUNT_KRW.toLocaleString('ko-KR')}원으로 넣었습니다 — 확인하세요`); }

  const tp = readPct(prompt, TP_WORDS);
  const sl = readPct(prompt, SL_WORDS);
  if (tp == null) warnings.push(`익절을 못 읽어 기본 ${DEFAULT_TAKE_PROFIT_PCT}%를 넣었습니다${mentions(prompt, ['익절', 'tp']) ? ' (문장에 익절 얘기는 있었습니다)' : ''} — 확인하세요`);
  if (sl == null) warnings.push(`손절을 못 읽어 기본 ${DEFAULT_STOP_LOSS_PCT}%를 넣었습니다${mentions(prompt, ['손절', 'sl']) ? ' (문장에 손절 얘기는 있었습니다)' : ''} — 확인하세요`);

  return {
    strategy: {
      name: `AI 전략 — ${asset} ${timeframe}`,
      asset, market, timeframe,
      action: act.action,
      conditions,
      order: { type: 'market', amount, currency: 'KRW' },
      risk: {
        takeProfitPct: tp ?? DEFAULT_TAKE_PROFIT_PCT,
        stopLossPct:   sl ?? DEFAULT_STOP_LOSS_PCT,
        maxDailyLossPct: 10,
      },
    },
    warnings,
    confidence: confidenceOf(0.75, warnings),
  };
}

function finitePositive(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 모델이 돌려준 전략을 이 엔진의 어휘로 맞춘다.
 *
 * 모르는 값은 **버리고 결정적 파서의 값으로 메우며 그것을 경고에 적는다.**
 * 못 읽은 것을 통과로 적지 않는다 — 문장에서도 못 찾았으면 "기본값을
 * 넣었다"고 적는다. 특히 `conditions` 가 비면 그 전략은 영원히 발동하지
 * 않으므로, 조용히 저장되게 두지 않는다.
 */
export function reconcileParsed(raw: unknown, prompt: string): ParseResult {
  const fb = parseStrategyPrompt(prompt);
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const warnings: string[] = [];
  const s = fb.strategy;

  // 문장 자체에 그 값이 있었는가. 없으면 메운 값은 **기본값**이고, 그렇게 적는다.
  const had = {
    asset:      detectAsset(prompt) != null,
    timeframe:  detectTimeframe(prompt) != null,
    action:     detectAction(prompt).found,
    conditions: detectConditions(prompt).conditions.length > 0,
    amount:     detectAmount(prompt) != null,
    tp:         readPct(prompt, TP_WORDS) != null,
    sl:         readPct(prompt, SL_WORDS) != null,
  };
  const from = (ok: boolean) =>
    ok ? '문장에서 읽은 값을 씁니다' : '문장에서도 못 찾아 기본값을 넣었습니다 — 확인하세요';

  const asset = typeof o.asset === 'string' && o.asset.trim() ? o.asset.trim().toUpperCase() : null;
  if (!asset) warnings.push(`모델이 종목을 주지 않았습니다 — ${from(had.asset)}`);

  const market = MARKETS.includes(o.market as StrategyMarket) ? (o.market as StrategyMarket) : null;
  if (o.market != null && !market) warnings.push(`모델이 준 시장 "${String(o.market)}"은 이 엔진에 없습니다 — 종목에서 다시 정합니다`);

  const timeframe = TIMEFRAMES.includes(o.timeframe as StrategyTimeframe) ? (o.timeframe as StrategyTimeframe) : null;
  if (o.timeframe == null) warnings.push(`모델이 봉 길이를 주지 않았습니다 — ${from(had.timeframe)}`);
  else if (!timeframe) warnings.push(`모델이 준 봉 "${String(o.timeframe)}"은 이 엔진에 없습니다 — ${from(had.timeframe)}`);

  const action = o.action === 'buy' || o.action === 'sell' ? (o.action as StrategyAction) : null;
  if (o.action == null) warnings.push(`모델이 매매 방향을 주지 않았습니다 — ${from(had.action)}`);
  else if (!action) warnings.push(`모델이 준 매매 방향 "${String(o.action)}"을 읽을 수 없습니다 — ${from(had.action)}`);

  const kept: StrategyCondition[] = [];
  const supplied = Array.isArray(o.conditions) ? o.conditions : [];
  for (const c of supplied) {
    const cc = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
    if (!INDICATORS.includes(cc.indicator as IndicatorName)) {
      warnings.push(`모델이 준 지표 "${String(cc.indicator)}"는 이 엔진이 쓸 수 없어 버렸습니다`);
      continue;
    }
    const op = cc.operator ?? cc.signal;
    if (op != null && !OPERATORS.includes(op as Operator)) {
      warnings.push(`모델이 준 연산자 "${String(op)}"는 이 엔진이 쓸 수 없어 ${String(cc.indicator)} 조건을 버렸습니다`);
      continue;
    }
    const cond: StrategyCondition = { indicator: cc.indicator as IndicatorName };
    if (op != null) cond.operator = op as Operator;
    // 글자로 온 수도 **수로** 넣는다. 예전에는 문자열을 그대로 두었고,
    // 평가기는 `typeof value === 'number'` 만 쓰므로 모델이 준 `"70"` 이
    // 조용히 버려져 `RSI >= 70` 조건이 기본값 30 으로 돌았다 — 경고도
    // 없었다. 못 읽은 값은 비우고 그것을 경고에 적는다.
    const threshold = conditionThreshold(cc.value);
    if (threshold != null) cond.value = threshold;
    else if (cc.value != null) warnings.push(`모델이 준 ${String(cc.indicator)} 기준값 "${String(cc.value)}"을 읽을 수 없어 비웠습니다`);
    const period = finitePositive(cc.period);
    if (period != null) cond.period = period;
    kept.push(cond);
  }
  if (supplied.length === 0) warnings.push(`모델이 진입 조건을 주지 않았습니다 — 조건 없는 전략은 발동하지 않습니다 · ${from(had.conditions)}`);
  else if (kept.length === 0) warnings.push(`모델이 준 조건을 이 엔진이 하나도 쓸 수 없었습니다 — ${from(had.conditions)}`);

  const order = (o.order && typeof o.order === 'object' ? o.order : {}) as Record<string, unknown>;
  const amount = finitePositive(order.amount);
  if (order.amount == null) warnings.push(`모델이 주문 금액을 주지 않았습니다 — ${from(had.amount)}`);
  else if (amount == null) warnings.push(`모델이 준 주문 금액 "${String(order.amount)}"을 읽을 수 없습니다 — ${from(had.amount)}`);
  const currency = order.currency === 'USD' ? 'USD' : 'KRW';
  const wantsLimit = order.type === 'limit';
  const limitPrice = finitePositive(order.limitPrice);
  if (wantsLimit && limitPrice == null) warnings.push('지정가인데 가격을 읽을 수 없어 시장가로 바꿨습니다 — 확인하세요');

  const risk = (o.risk && typeof o.risk === 'object' ? o.risk : {}) as Record<string, unknown>;
  const tp = finitePositive(risk.takeProfitPct);
  const sl = finitePositive(risk.stopLossPct);
  if (risk.takeProfitPct == null) warnings.push(`모델이 익절을 주지 않았습니다 — ${from(had.tp)}`);
  else if (tp == null) warnings.push(`모델이 준 익절 "${String(risk.takeProfitPct)}"을 읽을 수 없습니다 — ${from(had.tp)}`);
  if (risk.stopLossPct == null) warnings.push(`모델이 손절을 주지 않았습니다 — ${from(had.sl)}`);
  else if (sl == null) warnings.push(`모델이 준 손절 "${String(risk.stopLossPct)}"을 읽을 수 없습니다 — ${from(had.sl)}`);
  const mdl = finitePositive(risk.maxDailyLossPct);

  const finalAsset = asset ?? s.asset;
  const finalTf = timeframe ?? s.timeframe;
  const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim() : `AI 전략 — ${finalAsset} ${finalTf}`;

  return {
    strategy: {
      name,
      asset: finalAsset,
      market: market ?? (asset ? marketOf(finalAsset) : s.market),
      timeframe: finalTf,
      action: action ?? s.action,
      conditions: kept.length > 0 ? kept : s.conditions,
      order: {
        type: wantsLimit && limitPrice != null ? 'limit' : 'market',
        amount: amount ?? s.order.amount,
        currency,
        ...(wantsLimit && limitPrice != null ? { limitPrice } : {}),
      },
      risk: {
        takeProfitPct: tp ?? s.risk.takeProfitPct,
        stopLossPct:   sl ?? s.risk.stopLossPct,
        maxDailyLossPct: mdl ?? 10,
      },
    },
    warnings,
    confidence: confidenceOf(0.85, warnings),
  };
}
