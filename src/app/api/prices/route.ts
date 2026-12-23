import { NextRequest, NextResponse } from 'next/server';
import { QUOTES, isSupportedQuote, isDollarQuote, acceptPair, baseOf } from '@/lib/markets/pair';
import { parseTicker24h } from '@/lib/trading/streamEndpoints';

// ─── Types ───────────────────────────────────────────────────────
interface PriceResult {
  symbol:    string;
  /** 화면에 적을 원화 환산가. **고정 환율이 곱해져 있다 — 실행에 쓰지 않는다** */
  price:     number;
  /**
   * 거래소가 실제로 부르는 값과 그 통화.
   *
   * `price`는 아래 `KRW` 상수를 곱해 만든다. 그 상수는 환율이 아니라
   * **상수**라서, 이 값으로 주문 수량을 만들면 실제 환율과 벌어진 만큼
   * 체결 크기가 어긋난다. 그래서 원본을 버리지 않고 같이 보낸다 —
   * 실행은 이쪽을 읽는다.
   *
   * 못 구했으면 `null`이다. **환산해서 만들어 내지 않는다.**
   */
  quotePrice?: number | null;
  quoteCurrency?: string | null;
  change24h: number;
  volume24h: number;
  marketCap?: number;
  source:    'binance' | 'polygon' | 'mock';
}

const KRW = 1375;

// ─── Static market cap estimates (KRW) — no API needed ──────────
/**
 * ⚠ **지어낸 시가총액이다. 실제 값이 아니다.**
 *
 * 손으로 적은 표이고 갱신되지 않는다. 그런데 이 값이 응답의 `marketCap`에
 * 그대로 실려 나갔고, 목록의 **기본 정렬 기준**이기까지 했다 — 즉 화면의
 * 종목 순서가 이 표에서 나왔다.
 *
 * 순위는 "무엇이 큰 자산인가"를 말하는 셈이라 값보다 더 세게 읽힌다.
 * 그래서 실제 공급자가 생기기 전까지 **권위로 쓰지 않는다**(`QUARANTINED`).
 *
 * 지우지는 않는다 — 지우면 어떤 값이 가짜였는지 기록이 사라진다. 대신
 * 응답과 정렬에서 뺀다. 표시할 값이 없으면 `marketCap`은 없는 채로 간다.
 */
const MCAP_QUARANTINED_NOT_REAL: Record<string, number> = {
  BTC:1_840_000_000_000_000, ETH:700_000_000_000_000,  SOL:85_000_000_000_000,
  BNB:130_000_000_000_000,   XRP:40_000_000_000_000,   DOGE:28_000_000_000_000,
  ADA:22_000_000_000_000,    AVAX:21_000_000_000_000,  TON:19_000_000_000_000,
  LINK:11_000_000_000_000,   DOT:7_500_000_000_000,    MATIC:8_000_000_000_000,
  ARB:5_000_000_000_000,     OP:4_200_000_000_000,     SUI:12_000_000_000_000,
  PEPE:7_700_000_000_000,    SHIB:13_000_000_000_000,  UNI:5_900_000_000_000,
  APT:4_800_000_000_000,     INJ:3_200_000_000_000,
};

// ─── Mock seed prices (used as fallback) ─────────────────────────
const MOCK_BASE: Record<string, {p:number;c:number;v:number}> = {
  BTC: {p:94_230_000, c:2.14,  v:42_800_000_000},
  ETH: {p:5_820_000,  c:1.83,  v:18_200_000_000},
  SOL: {p:195_000,    c:3.41,  v:4_100_000_000},
  BNB: {p:890_000,    c:0.87,  v:1_800_000_000},
  XRP: {p:725,        c:-0.54, v:2_100_000_000},
  DOGE:{p:195,        c:1.22,  v:960_000_000},
  ADA: {p:620,        c:-1.05, v:540_000_000},
  AVAX:{p:52_000,     c:4.21,  v:820_000_000},
  TON: {p:8_200,      c:2.88,  v:610_000_000},
  LINK:{p:18_900,     c:5.13,  v:720_000_000},
  DOT: {p:11_200,     c:-0.73, v:380_000_000},
  MATIC:{p:850,       c:1.94,  v:290_000_000},
  ARB: {p:1_250,      c:6.81,  v:410_000_000},
  OP:  {p:3_200,      c:7.24,  v:320_000_000},
  SUI: {p:4_800,      c:12.40, v:890_000_000},
  PEPE:{p:0.0000184,  c:8.32,  v:1_200_000_000},
  SHIB:{p:0.000022,   c:2.10,  v:800_000_000},
  UNI: {p:9_800,      c:3.20,  v:450_000_000},
  APT: {p:12_400,     c:5.80,  v:620_000_000},
  INJ: {p:34_000,     c:4.50,  v:380_000_000},
  // US stocks in USD
  NVDA:{p:875,  c:4.10, v:32_000_000_000},
  AAPL:{p:188,  c:1.17, v:28_000_000_000},
  MSFT:{p:414,  c:0.63, v:22_000_000_000},
  TSLA:{p:248,  c:-1.20,v:18_000_000_000},
  GOOGL:{p:174, c:0.84, v:20_000_000_000},
  META:{p:495,  c:1.35, v:19_000_000_000},
  AMZN:{p:183,  c:0.72, v:24_000_000_000},
  AMD: {p:161,  c:2.41, v:7_800_000_000},
  PLTR:{p:22,   c:3.20, v:2_400_000_000},
  COIN:{p:235,  c:5.80, v:3_200_000_000},
  INTC:{p:31,   c:-0.80,v:5_200_000_000},
  MSTR:{p:1650, c:8.20, v:2_100_000_000},
};
const US_STOCKS = new Set(['NVDA','AAPL','MSFT','TSLA','GOOGL','META','AMZN','AMD','PLTR','COIN','INTC','MSTR']);
const CRYPTO    = Object.keys(MOCK_BASE).filter(k => !US_STOCKS.has(k));

function getMock(): Map<string, PriceResult> {
  const m = new Map<string, PriceResult>();
  for (const [sym, d] of Object.entries(MOCK_BASE)) {
    const isStock = US_STOCKS.has(sym);
    m.set(sym, { symbol:sym, price: isStock ? d.p * KRW : d.p,
      change24h:d.c, volume24h:d.v, source:'mock' });
  }
  return m;
}

// ─── Binance 24hr ticker batch ─────────────────────────────────
async function fetchBinance(): Promise<Map<string, PriceResult>> {
  const res = new Map<string, PriceResult>();
  const pairs = CRYPTO.map(s => `"${s}USDT"`).join(',');
  try {
    const r = await fetch(
      `https://api.binance.com/api/v3/ticker/24hr?symbols=[${pairs}]`,
      { signal: AbortSignal.timeout(3500),
        headers: { 'Accept-Encoding': 'gzip' } }
    );
    if (!r.ok) throw new Error(`Binance ${r.status}`);
    const stats: any[] = await r.json();
    for (const item of stats) {
      const sym = item.symbol.replace('USDT', '');
      if (!MOCK_BASE[sym]) continue;
      res.set(sym, {
        symbol: sym,
        price:     parseFloat(item.lastPrice) * KRW,
        // 원본을 버리지 않는다 — 실행이 읽는 값이다.
        quotePrice: parseFloat(item.lastPrice),
        quoteCurrency: 'USDT',
        change24h: parseFloat(item.priceChangePercent),
        volume24h: parseFloat(item.quoteVolume),
        source:    'binance',
      });
    }
  } catch {}
  return res;
}

// ─── CoinGecko 폴백 (Binance 실패/차단 시, 키 불필요) ───────────
const CG_ID: Record<string,string> = {
  BTC:'bitcoin', ETH:'ethereum', SOL:'solana', BNB:'binancecoin', XRP:'ripple',
  DOGE:'dogecoin', ADA:'cardano', AVAX:'avalanche-2', TON:'the-open-network',
  LINK:'chainlink', DOT:'polkadot', MATIC:'matic-network', ARB:'arbitrum',
  OP:'optimism', SUI:'sui', PEPE:'pepe', SHIB:'shiba-inu', UNI:'uniswap',
  APT:'aptos', INJ:'injective-protocol',
};
async function fetchCoinGecko(krw: number): Promise<Map<string, PriceResult>> {
  const res = new Map<string, PriceResult>();
  const ids = Object.values(CG_ID).join(',');
  try {
    const r = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true`,
      { signal: AbortSignal.timeout(4500), headers: { 'Accept': 'application/json' } }
    );
    if (!r.ok) throw new Error(`CoinGecko ${r.status}`);
    const d = await r.json();
    for (const [sym, id] of Object.entries(CG_ID)) {
      const row = d[id];
      if (!row || row.usd == null) continue;
      res.set(sym, {
        symbol: sym,
        price:     row.usd * krw,
        change24h: row.usd_24h_change ?? 0,
        volume24h: row.usd_24h_vol ?? 0,
        source:    'coingecko' as any,
      });
    }
  } catch {}
  return res;
}

// ─── Binance top gainers / losers / trending ───────────────────
async function fetchBinanceAll(quote: string = 'USDT'): Promise<any[]> {
  const q = String(quote || 'USDT').toUpperCase();
  try {
    const r = await fetch(
      'https://api.binance.com/api/v3/ticker/24hr?type=MINI',
      { signal: AbortSignal.timeout(4000) }
    );
    if (!r.ok) return [];
    const all: any[] = await r.json();

    // 이 통화로 상장된 베이스 전부. 레버리지 토큰(`<상장코인>UP`)을
    // **어림잡지 않고 정확히** 가르는 데 쓴다 — JUP처럼 그냥 UP으로
    // 끝나는 실제 코인을 지우지 않기 위해서다.
    const knownBases = new Set<string>();
    for (const t of all) {
      const b = baseOf(t?.symbol, q);
      if (b) knownBases.add(b);
    }

    const out: any[] = [];
    for (const t of all) {
      // acceptPair가 끝에서만 자르고 레버리지 토큰을 뺀다. 여기서 직접
      // 하지 않는 이유는 그 두 줄이 목록에서 종목을 지우기 때문이다 —
      // 지워진 종목은 '없는 종목'과 똑같이 보여서 틀려도 안 드러난다.
      const base = acceptPair(t?.symbol, q, knownBases);
      if (base == null) continue;
      out.push({
        symbol:    base,
        quote:     q,
        // 가격은 견적통화 단위다. 달러 계열만 원화로 바꾼다 —
        // BTC 페어의 0.00003에 환율을 곱하면 완전히 다른 숫자가 된다.
        price:     parseFloat(t.lastPrice) * (isDollarQuote(q) ? KRW : 1),
        priceInQuote: parseFloat(t.lastPrice),
        krw:       isDollarQuote(q),
        // MINI 응답에는 priceChangePercent가 없다 — 시가·현재가로 내는
        // 파서 한 곳을 쓴다. 못 내면 null이다(0%가 아니다).
        change24h: parseTicker24h(t)?.changePct ?? null,
        volume24h: parseFloat(t.quoteVolume),
        source:    'binance',
      });
    }
    return out;
  } catch { return []; }
}

// ─── Binance aggregate trade (volume-based trending) ──────────
async function fetchTrending(): Promise<any[]> {
  try {
    const r = await fetch(
      'https://api.binance.com/api/v3/ticker/24hr?type=MINI',
      { signal: AbortSignal.timeout(4000) }
    );
    if (!r.ok) return [];
    const all: any[] = await r.json();
    return all
      .filter((t:any) => t.symbol.endsWith('USDT') && !t.symbol.match(/UP|DOWN|BEAR|BULL/))
      .sort((a:any,b:any) => parseFloat(b.quoteVolume) - parseFloat(a.quoteVolume))
      .slice(0, 20)
      .map((t:any) => ({
        symbol:    t.symbol.replace('USDT',''),
        price:     parseFloat(t.lastPrice) * KRW,
        quotePrice: parseFloat(t.lastPrice),
        quoteCurrency: 'USDT',
        change24h: parseTicker24h(t)?.changePct ?? null,
        volume24h: parseFloat(t.quoteVolume),
        source:    'binance',
      }));
  } catch { return []; }
}

// ─── Polygon US stocks (server-only) ──────────────────────────
async function fetchPolygon(tickers: string[]): Promise<Map<string, PriceResult>> {
  const key = process.env.POLYGON_API_KEY || '';
  const res  = new Map<string, PriceResult>();
  if (!key || !tickers.length) return res;
  try {
    const url = `https://api.polygon.io/v2/snapshot/locale/us/markets/stocks/tickers?tickers=${tickers.join(',')}&apiKey=${key}`;
    const r   = await fetch(url, { signal: AbortSignal.timeout(4500) });
    if (!r.ok) return res;
    const data = await r.json();
    for (const t of data.tickers || []) {
      const priceUSD  = t.day?.c || t.lastTrade?.p || t.prevDay?.c || 0;
      const openUSD   = t.day?.o || t.prevDay?.c || priceUSD;
      const changePct = openUSD > 0 ? ((priceUSD - openUSD) / openUSD) * 100 : 0;
      res.set(t.ticker, { symbol:t.ticker, price:priceUSD*KRW, change24h:changePct, volume24h:t.day?.v||0, source:'polygon' });
    }
  } catch {}
  return res;
}

// ─── Binance candle (klines) ───────────────────────────────────
async function fetchBinanceCandles(symbol: string, interval: string, limit: number) {
  const pair = symbol.toUpperCase().endsWith('USDT') ? symbol.toUpperCase() : `${symbol.toUpperCase()}USDT`;
  try {
    const r = await fetch(
      `https://api.binance.com/api/v3/klines?symbol=${pair}&interval=${interval}&limit=${limit}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!r.ok) return [];
    const data: any[][] = await r.json();
    return data.map(k => ({
      t: k[0],          // open time ms
      o: parseFloat(k[1]),
      h: parseFloat(k[2]),
      l: parseFloat(k[3]),
      c: parseFloat(k[4]),
      v: parseFloat(k[5]),
    }));
  } catch { return []; }
}

// ─── Binance coin info (exchangeInfo) ─────────────────────────
async function fetchBinanceCoinInfo(symbol: string) {
  const base = symbol.toUpperCase().replace('USDT','');
  try {
    const [tickerR, bookR] = await Promise.allSettled([
      fetch(`https://api.binance.com/api/v3/ticker/24hr?symbol=${base}USDT`, { signal: AbortSignal.timeout(3000) }),
      fetch(`https://api.binance.com/api/v3/depth?symbol=${base}USDT&limit=5`, { signal: AbortSignal.timeout(2000) }),
    ]);
    let price=0, change=0, vol=0, high=0, low=0;
    let quotePrice: number | null = null;
    if (tickerR.status==='fulfilled' && tickerR.value.ok) {
      const t = await tickerR.value.json();
      price  = parseFloat(t.lastPrice) * KRW;
      quotePrice = parseFloat(t.lastPrice);      // 원본을 버리지 않는다
      change = parseFloat(t.priceChangePercent);
      vol    = parseFloat(t.quoteVolume);
      high   = parseFloat(t.highPrice) * KRW;
      low    = parseFloat(t.lowPrice)  * KRW;
    }
    return { symbol: base, price, quotePrice, quoteCurrency: quotePrice != null ? 'USDT' : null,
      change24h:change, volume24h:vol, high24h:high, low24h:low, source:'binance' };
  } catch { return null; }
}

// ─── Main GET handler ──────────────────────────────────────────
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const action = searchParams.get('action');
  const t0     = Date.now();

  // ── Candles (Binance klines) ──
  if (action === 'candles') {
    const sym      = searchParams.get('symbol') || 'BTC';
    const interval = searchParams.get('interval') || '1h';
    const limit    = Math.min(500, parseInt(searchParams.get('limit') || '200'));
    const isCrypto = !US_STOCKS.has(sym.toUpperCase());
    if (isCrypto) {
      const candles = await fetchBinanceCandles(sym, interval, limit);
      return NextResponse.json({ candles, symbol:sym, source:'binance', count:candles.length }, {
        headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=120' },
      });
    }
    // US stock candles via Polygon
    const key = process.env.POLYGON_API_KEY || '';
    if (key) {
      const tsMap: Record<string,string> = {'1m':'minute','5m':'minute','15m':'minute','1h':'hour','4h':'hour','1d':'day','1w':'week'};
      const multMap: Record<string,string> = {'5m':'5','15m':'15','4h':'4'};
      const ts   = tsMap[interval] || 'day';
      const mult = multMap[interval] || '1';
      const from = searchParams.get('from') || new Date(Date.now()-90*86400000).toISOString().split('T')[0];
      const to   = searchParams.get('to')   || new Date().toISOString().split('T')[0];
      try {
        const r = await fetch(
          `https://api.polygon.io/v2/aggs/ticker/${sym.toUpperCase()}/range/${mult}/${ts}/${from}/${to}?adjusted=true&sort=asc&limit=500&apiKey=${key}`,
          { signal: AbortSignal.timeout(5000) }
        );
        if (r.ok) {
          const d = await r.json();
          const candles = (d.results||[]).map((b:any)=>({ t:b.t,o:b.o,h:b.h,l:b.l,c:b.c,v:b.v }));
          return NextResponse.json({ candles, symbol:sym, source:'polygon', count:candles.length }, {
            headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
          });
        }
      } catch {}
    }
    return NextResponse.json({ candles:[], symbol:sym, source:'unavailable' });
  }

  // ── Coin detail ──
  if (action === 'coin') {
    const sym  = searchParams.get('symbol') || 'BTC';
    const info = await fetchBinanceCoinInfo(sym);
    return NextResponse.json(info || { symbol:sym, source:'error' }, {
      headers: { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=30' },
    });
  }

  // ── Top gainers / losers ──
  if (action === 'gainers' || action === 'losers') {
    // 변동률을 모르는 종목은 순위에 넣지 않는다 — NaN·null 비교는 정렬을
    // 무작위로 만들고, 그 종목이 '급등'·'급락' 칸에 지어낸 순위로 앉는다.
    const all = (await fetchBinanceAll())
      .filter(t => typeof t.change24h === 'number' && Number.isFinite(t.change24h));
    const sorted = all.sort((a,b) =>
      action === 'gainers' ? b.change24h - a.change24h : a.change24h - b.change24h
    ).slice(0, 20);
    return NextResponse.json({ results:sorted, action, source:'binance', count:sorted.length }, {
      headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60' },
    });
  }

  // ── Trending (by volume) ──
  if (action === 'trending') {
    const trending = await fetchTrending();
    return NextResponse.json({ results:trending, source:'binance', count:trending.length }, {
      headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=120' },
    });
  }

  // ── All crypto (Binance 전체 USDT 페어, 거래량순) ──
  if (action === 'all_crypto') {
    const limit = Math.min(500, parseInt(searchParams.get('limit') || '200'));
    // 목록에 없는 값이 오면 **조용히 USDT로 바꾸지 않는다.** 화면은
    // 자기가 고른 통화의 목록을 본다고 믿는데 다른 통화가 오면 알 수 없다.
    const askedQuote = String(searchParams.get('quote') || 'USDT').toUpperCase();
    if (!isSupportedQuote(askedQuote)) {
      return NextResponse.json({
        results: [], count: 0, total: 0, status: 'error',
        error: 'unsupported_quote',
        message: `지원하지 않는 견적통화입니다: ${askedQuote}`,
        supported: QUOTES,
      }, { status: 400 });
    }
    const all = await fetchBinanceAll(askedQuote);
    const sorted = all
      .sort((a, b) => (b.volume24h || 0) - (a.volume24h || 0))
      .slice(0, limit);
    return NextResponse.json({
      results: sorted,
      quote:   askedQuote,
      source:  'binance',
      count:   sorted.length,
      total:   all.length,
      status:  all.length > 0 ? 'live' : 'error',
    }, {
      headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60' },
    });
  }

  // ── Polygon ticker search (for asset detail) ──
  if (action === 'search') {
    const query = searchParams.get('q') || '';
    const key   = process.env.POLYGON_API_KEY || '';
    if (!key) return NextResponse.json({ results:[], source:'no_key' });
    try {
      const r = await fetch(
        `https://api.polygon.io/v3/reference/tickers?search=${encodeURIComponent(query)}&market=stocks&active=true&limit=10&apiKey=${key}`,
        { signal: AbortSignal.timeout(4000) }
      );
      const d = await r.json();
      const results = (d.results||[]).map((t:any)=>({
        sym:t.ticker, name:t.name, exchange:t.primary_exchange, source:'polygon',
      }));
      return NextResponse.json({ results, source:'polygon', query });
    } catch { return NextResponse.json({ results:[], source:'error' }); }
  }

  // ── Default: batch crypto + stock prices ──
  const mock    = getMock();
  let cryptoM   = await fetchBinance();
  let cryptoSrc = 'binance';
  if (cryptoM.size === 0) {                      // Binance 차단/실패 → CoinGecko 폴백
    cryptoM = await fetchCoinGecko(KRW);
    if (cryptoM.size > 0) cryptoSrc = 'coingecko';
  }
  const stockM  = await fetchPolygon([...US_STOCKS]);

  // Merge: live beats mock
  const merged  = new Map<string, PriceResult>(mock);
  for (const [k,v] of cryptoM) merged.set(k, v);
  for (const [k,v] of stockM)  merged.set(k, v);

  // ── 정렬도 권위다 ──
  //
  // 예전에는 `marketCap` 내림차순이었는데 그 값이 위의 손으로 적은 표였다.
  // 실제 시총 공급자가 붙기 전까지 시총순을 기본으로 켜지 않는다 —
  // 지어낸 순위는 "이게 큰 자산이다"라고 말하는 것과 같다.
  //
  // 대신 **심볼 오름차순**으로 둔다. 아무 신호도 주지 않는 순서이고,
  // 같은 입력에 늘 같은 결과가 나온다.
  const data   = Array.from(merged.values())
    .sort((a,b)=>String(a.symbol).localeCompare(String(b.symbol)));
  const prices: Record<string,number> = {};
  for (const item of data) prices[item.symbol] = item.price;

  const allMock = cryptoM.size === 0 && stockM.size === 0;
  return NextResponse.json({
    source:   cryptoM.size > 0 ? (stockM.size > 0 ? `${cryptoSrc}+polygon` : cryptoSrc) : 'mock',
    status:   allMock ? 'mock' : 'live',
    latency:  Date.now() - t0,
    count:    data.length,
    prices,
    data,
    providers:[
      { name:'Binance',    status:cryptoSrc==='binance'&&cryptoM.size>0?'live':cryptoM.size>0?'fallback':'error' },
      { name:'CoinGecko',  status:cryptoSrc==='coingecko'?'live':'standby' },
      { name:'Polygon.io', status:process.env.POLYGON_API_KEY || '' ? (stockM.size>0?'live':'error') : 'unconfigured' },
    ],
    timestamp: Date.now(),
  }, {
    headers: {
      'Cache-Control': allMock ? 'no-store' : 'public, s-maxage=15, stale-while-revalidate=30',
    },
  });
}
