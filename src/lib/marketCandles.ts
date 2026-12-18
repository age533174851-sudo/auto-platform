// src/lib/marketCandles.ts
//
// 시장별 캔들 조회를 한 곳으로 모은다.
//
// 기술 지표(RSI·EMA·MACD)와 진단 로직은 시장과 무관하다 — 종가 배열만 있으면
// 된다. 그런데 분석 라우트들이 각자 toBinanceSymbol()을 두고 crypto가 아니면
// null을 돌려주는 바람에, 주식·ETF는 "지원하지 않는 종목"으로 막혀 있었다.
// 막힌 것은 지표가 아니라 데이터 소스였다.
//
// 소스
//   crypto        Binance klines (키 불필요)
//   stock / etf   FMP historical-chart (FMP_API_KEY 필요)
//   그 외          미지원 — 이유를 문자열로 돌려준다

export type CandleMarket = 'crypto' | 'stock' | 'etf' | 'index' | 'krstock' | string;

export interface Candles {
  closes: number[];
  volumes: number[];
  highs: number[];
  lows: number[];
  /** 어디서 받아왔는지 — 응답에 실어 사용자가 출처를 알 수 있게 한다 */
  source: 'binance' | 'yahoo' | 'fmp';
  symbol: string;
  /**
   * 거래량을 못 읽은 봉 수. **0 보다 크면 `volumes` 는 빈 배열이다** —
   * 못 읽은 것을 0 으로 세어 평균을 희석하지 않는다.
   */
  volumeUnreadable: number;
  /** 종가는 읽혔는데 고가·저가를 못 읽어 뺀 봉 수 (종가로 메우지 않는다) */
  barUnreadable: number;
}

export interface CandleError {
  error: string;
  message: string;
}

export type CandleResult = Candles | CandleError;

export function isCandleError(r: CandleResult): r is CandleError {
  return (r as CandleError).error !== undefined;
}

// ── 봉 하나를 읽는 곳 (세 소스가 함께 쓴다) ────────────────────
//
// 세 소스가 각자 같은 대체를 하고 있었다.
//
//   Yahoo    highs.push(Number(q.high?.[i]) || c)       못 읽은 고가 = 종가
//            volumes.push(Number(q.volume?.[i]) || 0)   못 읽은 거래량 = 0
//   FMP      같음
//   Binance  highs.push(parseFloat(k[2]))               못 읽으면 NaN 을 그대로
//            volumes.push(parseFloat(k[5]) || 0)        못 읽은 거래량 = 0
//
// 그리고 **휴장일을 걸러내려던 가드가 듣지 않았다** — `Number(null)` 은 0 이고
// `Number.isFinite(0)` 은 참이라서, 종가·고가·저가·거래량이 전부 null 인 봉이
// **전부 0 인 봉**으로 들어갔다. 기준 SHA b19754fc 에서 20봉 중 한 봉을 휴장일로
// 두고 재면 `closes[4] = 0`, `RSI = 100`, `EMA20 = 104.3`(실제 109.5 근처)이다.
//
// 0 으로 섞인 거래량은 20봉 평균을 끌어내린다. 10봉을 못 읽히면 평균 1000 이
// 500 이 되고 비율이 2.00 이 되어 **"거래량 급증"이 PASS 로 찍힌다.**
//
// 그래서 여기서는 **대체하지 않는다.** 가격을 못 읽은 봉은 빼고 몇 개를 뺐는지
// 적는다. 거래량은 하나라도 못 읽으면 배열을 비워 보낸다 — 그러면 평균을 낼
// 봉이 모자라서 `evaluateAll` 이 "미측정"으로 적는다. 평균을 희석하는 대신이다.
//
// **읽은 0 과 못 읽은 것을 구별한다** — 거래가 없던 봉의 거래량 0 은 값이다.

/** 소수 문자열만 받는다 (Binance 는 모든 값을 문자열로 준다) */
const DECIMAL = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** 가격 — 유한한 양수만. `null`·`''`·`true`·배열은 못 읽은 것이다. */
function priceOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!DECIMAL.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** 거래량 — 0 도 읽은 값이다. 음수는 못 읽은 것으로 본다. */
function volumeOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!DECIMAL.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

interface BarSink {
  closes: number[]; highs: number[]; lows: number[];
  /** 못 읽은 거래량은 `null` 로 둔다 — 0 으로 적지 않는다 */
  vols: (number | null)[];
  /** 종가는 읽혔는데 고가·저가를 못 읽어 **뺀** 봉 수 (조회 구간 전체) */
  barUnreadable: number;
}

function newSink(): BarSink {
  return { closes: [], highs: [], lows: [], vols: [], barUnreadable: 0 };
}

function pushBar(s: BarSink, raw: { close: unknown; high: unknown; low: unknown; volume: unknown }): void {
  const c = priceOf(raw.close);
  if (c === null) return;                 // 휴장일 — 전부 null 로 온다. 0 으로 적지 않는다.
  const h = priceOf(raw.high);
  const l = priceOf(raw.low);
  if (h === null || l === null) { s.barUnreadable++; return; }   // 종가로 메우지 않는다
  s.closes.push(c); s.highs.push(h); s.lows.push(l);
  s.vols.push(volumeOf(raw.volume));
}

function sinkToCandles(s: BarSink, limit: number, source: Candles['source'], symbol: string): Candles {
  const start = Math.max(0, s.closes.length - limit);
  const vols = s.vols.slice(start);
  const volumeUnreadable = vols.reduce<number>((n, v) => n + (v === null ? 1 : 0), 0);
  return {
    closes: s.closes.slice(start),
    highs:  s.highs.slice(start),
    lows:   s.lows.slice(start),
    // 하나라도 못 읽었으면 넘기지 않는다 — 희석된 평균보다 "미측정" 이 맞다
    volumes: volumeUnreadable > 0 ? [] : (vols as number[]),
    volumeUnreadable,
    barUnreadable: s.barUnreadable,
    source, symbol,
  };
}

// ── Binance ───────────────────────────────────────────────────
const BINANCE_TF: Record<string, string> = {
  '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '1h', '4h': '4h', '1d': '1d',
};

function toBinanceSymbol(asset: string): string {
  const a = asset.toUpperCase().replace(/USDT$|KRW$|USD$/i, '');
  return `${a}USDT`;
}

async function fetchBinance(asset: string, timeframe: string, limit: number): Promise<CandleResult> {
  const interval = BINANCE_TF[timeframe];
  if (!interval) return { error: 'unsupported_timeframe', message: `${timeframe}는 지원하지 않는 시간대입니다` };

  const symbol = toBinanceSymbol(asset);
  try {
    // 종목은 밖에서 온 글자다. 감싸지 않으면 `#` 뒤가 조각(fragment)으로
    // 잘려 interval·limit 이 아예 서버에 가지 않고, 그래서 돌아온 400을
    // "페어가 없습니다"로 옮겨 적게 된다 — 물어보지 못한 것을 없다고
    // 단정하는 것이다. 아래 Yahoo 경로는 처음부터 감싸고 있었다.
    const r = await fetch(
      `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`,
      { signal: AbortSignal.timeout(9000) },
    );
    if (r.status === 400) {
      return { error: 'symbol_not_found', message: `Binance에 ${symbol} 페어가 없습니다` };
    }
    if (!r.ok) return { error: 'fetch_failed', message: `Binance 응답 오류 (${r.status})` };
    const rows = await r.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return { error: 'no_data', message: `${symbol} 캔들 데이터가 비어 있습니다` };
    }
    const sink = newSink();
    for (const k of rows) {
      pushBar(sink, { close: k?.[4], high: k?.[2], low: k?.[3], volume: k?.[5] });
    }
    if (sink.closes.length === 0) {
      return { error: 'no_data', message: `${symbol} 봉을 하나도 읽지 못했습니다` };
    }
    return sinkToCandles(sink, limit, 'binance', symbol);
  } catch (e: any) {
    return { error: 'fetch_failed', message: e?.message || 'Binance 조회 실패' };
  }
}

// ── Yahoo Finance (주식·ETF·지수·국내주식) ───────────────────
//
// FMP를 먼저 붙였다가 되돌렸다. 배포 환경의 FMP_API_KEY로 historical-chart를
// 부르면 403이 온다 (키 무효 또는 해당 엔드포인트 유료 전환).
// Yahoo는 키가 필요 없고 미국주식·ETF·지수·국내주식(.KS/.KQ)을 모두 준다.
//
// 응답: { chart: { result: [{ timestamp: [...],
//                             indicators: { quote: [{ open, high, low, close, volume }] } }] } }

const YAHOO_TF: Record<string, { interval: string; range: string }> = {
  // 1분봉은 Yahoo가 최근 7일까지만 준다
  '1m':  { interval: '1m',  range: '5d'  },
  '5m':  { interval: '5m',  range: '1mo' },
  '15m': { interval: '15m', range: '1mo' },
  '30m': { interval: '30m', range: '3mo' },
  '1h':  { interval: '1h',  range: '6mo' },
  '4h':  { interval: '1h',  range: '1y'  },   // Yahoo에 4h가 없어 1h로 대체
  '1d':  { interval: '1d',  range: '2y'  },
};

/** 국내 6자리 종목코드는 거래소 접미사가 필요하다 (.KS 코스피 / .KQ 코스닥) */
function yahooSymbolCandidates(asset: string, market: string): string[] {
  const a = asset.toUpperCase().trim();
  if (market === 'krstock' || /^\d{6}$/.test(a)) return [`${a}.KS`, `${a}.KQ`];
  return [a];
}

async function fetchYahoo(asset: string, market: string, timeframe: string, limit: number): Promise<CandleResult> {
  const tf = YAHOO_TF[timeframe] || YAHOO_TF['1d'];
  const candidates = yahooSymbolCandidates(asset, market);
  let lastMsg = '';

  for (const symbol of candidates) {
    try {
      const r = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
        `?range=${tf.range}&interval=${tf.interval}`,
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(12_000) },
      );
      if (!r.ok) { lastMsg = `Yahoo 응답 오류 (${r.status})`; continue; }

      const d = await r.json();
      const res = d?.chart?.result?.[0];
      const q = res?.indicators?.quote?.[0];
      if (!res || !q || !Array.isArray(q.close)) {
        lastMsg = `${symbol}의 시세 데이터를 찾지 못했습니다`;
        continue;
      }

      const sink = newSink();
      for (let i = 0; i < q.close.length; i++) {
        pushBar(sink, { close: q.close[i], high: q.high?.[i], low: q.low?.[i], volume: q.volume?.[i] });
      }
      if (sink.closes.length === 0) { lastMsg = `${symbol} 종가가 비어 있습니다`; continue; }

      // 최근 limit개만 쓴다 (오래된 것 → 최신 순서 유지)
      return sinkToCandles(sink, limit, 'yahoo', symbol);
    } catch (e: any) {
      lastMsg = e?.message || 'Yahoo 조회 실패';
    }
  }
  return { error: 'no_data', message: lastMsg || `${asset}의 시세를 찾지 못했습니다 (티커를 확인해주세요)` };
}

// ── FMP (예비) ────────────────────────────────────────────────
// 키가 유효해지면 쓸 수 있도록 남겨둔다. 현재 배포에서는 403이 온다.
const FMP_TF: Record<string, string> = {
  '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min',
  '1h': '1hour', '4h': '4hour',
};

async function fetchFmp(asset: string, timeframe: string, limit: number): Promise<CandleResult> {
  const key = process.env.FMP_API_KEY || '';
  if (!key) {
    return { error: 'no_provider_key', message: '주식 분석에는 FMP_API_KEY가 필요합니다 (서버 환경변수 미설정)' };
  }
  const symbol = asset.toUpperCase().trim();
  const base = 'https://financialmodelingprep.com/api/v3';

  const url = timeframe === '1d'
    ? `${base}/historical-price-full/${symbol}?apikey=${key}`
    : `${base}/historical-chart/${FMP_TF[timeframe] || '1hour'}/${symbol}?apikey=${key}`;

  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
    if (!r.ok) return { error: 'fetch_failed', message: `FMP 응답 오류 (${r.status})` };
    const d = await r.json();

    // 일봉은 { historical: [...] }, intraday는 배열로 온다
    const rows: any[] = Array.isArray(d) ? d : (Array.isArray(d?.historical) ? d.historical : []);
    if (rows.length === 0) {
      return { error: 'no_data', message: `${symbol}의 시세 데이터를 찾지 못했습니다 (티커를 확인해주세요)` };
    }

    // FMP는 최신순으로 준다. 지표 계산은 과거→현재 순서를 전제하므로 뒤집는다.
    const asc = rows.slice(0, limit).reverse();
    const sink = newSink();
    for (const k of asc) {
      pushBar(sink, { close: k?.close, high: k?.high, low: k?.low, volume: k?.volume });
    }
    if (sink.closes.length === 0) {
      return { error: 'no_data', message: `${symbol}의 종가를 읽지 못했습니다` };
    }
    return sinkToCandles(sink, limit, 'fmp', symbol);
  } catch (e: any) {
    return { error: 'fetch_failed', message: e?.message || 'FMP 조회 실패' };
  }
}

// ── 진입점 ────────────────────────────────────────────────────
/**
 * 시장에 맞는 소스에서 캔들을 가져온다.
 * market을 주지 않으면 티커 모양으로 추정한다 (6자리 숫자=국내주식 등).
 */
export async function fetchCandles(
  asset: string,
  market: CandleMarket = 'crypto',
  timeframe = '1h',
  limit = 200,
): Promise<CandleResult> {
  const a = (asset || '').trim();
  if (!a) return { error: 'missing_asset', message: '종목을 지정해주세요' };

  const m = String(market || 'crypto').toLowerCase();

  if (m === 'crypto') return fetchBinance(a, timeframe, limit);

  // 주식·ETF·지수·국내주식은 Yahoo에서 받는다. 실패하면 FMP로 한 번 더 시도한다
  // (FMP 키가 유효해지면 자동으로 살아난다).
  if (m === 'stock' || m === 'etf' || m === 'index' || m === 'krstock') {
    const y = await fetchYahoo(a, m, timeframe, limit);
    if (!isCandleError(y)) return y;
    if (m !== 'krstock' && process.env.FMP_API_KEY) {
      const f = await fetchFmp(a, timeframe, limit);
      if (!isCandleError(f)) return f;
    }
    return y;
  }

  return {
    error: 'market_not_supported',
    message: `${market} 시장은 아직 지표 분석을 지원하지 않습니다`,
  };
}
