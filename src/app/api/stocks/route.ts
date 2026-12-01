// US quote observations. These providers do not prove realtime execution entitlement.
import { NextRequest, NextResponse } from 'next/server';
import { marketFeedStatus, quoteNumber, stockQuoteEvidence, type StockQuoteEvidence, type StockQuoteProvider } from '@/lib/markets/stockQuote';
export const dynamic = 'force-dynamic';

const STOCKS = [
  { id:'AMD', nameKr:'AMD', nameEn:'Advanced Micro Devices', logo:'amd' },
  { id:'NVDA', nameKr:'엔비디아', nameEn:'NVIDIA', logo:'nvidia' },
  { id:'PLTR', nameKr:'팔란티어', nameEn:'Palantir', logo:'palantir' },
  { id:'SMCI', nameKr:'슈퍼마이크로', nameEn:'Super Micro Computer', logo:'smci' },
  { id:'COIN', nameKr:'코인베이스', nameEn:'Coinbase', logo:'coinbase' },
  { id:'AAPL', nameKr:'애플', nameEn:'Apple', logo:'apple' },
  { id:'TSLA', nameKr:'테슬라', nameEn:'Tesla', logo:'tesla' },
  { id:'MSFT', nameKr:'마이크로소프트', nameEn:'Microsoft', logo:'microsoft' },
  { id:'GOOGL', nameKr:'구글', nameEn:'Google', logo:'google' },
  { id:'META', nameKr:'메타', nameEn:'Meta', logo:'meta' },
];

export async function GET(req: NextRequest) {
  const ids = (new URL(req.url).searchParams.get('ids') || '').split(',').filter(Boolean);
  const stocks = ids.length ? STOCKS.filter(s => ids.includes(s.id)) : STOCKS;
  let krw: number|null = null;
  try {
    const r = await fetch('https://api.exchangerate-api.com/v4/latest/USD', {signal:AbortSignal.timeout(3000)});
    if (r.ok) {
      const d = await r.json(), rate = quoteNumber(d.rates?.KRW);
      if ((d.base === undefined || d.base === 'USD') && rate !== null && rate > 0) krw = rate;
    }
  } catch { /* Unknown FX stays null; no invented KRW conversion. */ }

  const quotes = new Map<string,StockQuoteEvidence>();
  function accept(provider: StockQuoteProvider, symbol: string, raw: unknown) {
    const quote = stockQuoteEvidence(provider,symbol,raw,Date.now());
    if (!quotes.has(symbol) || quotes.get(symbol)!.priceUsd === null) quotes.set(symbol,quote);
  }
  const polyKey = process.env.POLYGON_API_KEY || '';
  if (polyKey && stocks.length) {
    try {
      const tickers = stocks.map(s => s.id).join(',');
      const r = await fetch(`https://api.polygon.io/v2/snapshot/locale/us/markets/stocks/tickers?tickers=${tickers}&apiKey=${polyKey}`, {signal:AbortSignal.timeout(6000)});
      if (r.ok) {
        const d = await r.json(), snaps = Array.isArray(d.tickers) ? d.tickers : [];
        for (const stock of stocks) accept('polygon',stock.id,snaps.find((x:any) => x?.ticker === stock.id));
      }
    } catch { /* Try the existing next provider for missing quotes. */ }
  }
  for (const provider of ['finnhub','eodhd'] as const) {
    const key = provider === 'finnhub' ? process.env.FINNHUB_API_KEY : process.env.EODHD_API_KEY;
    if (!key) continue;
    const pending = stocks.filter(s => !quotes.has(s.id) || quotes.get(s.id)!.priceUsd === null);
    await Promise.all(pending.map(async stock => {
      try {
        const url = provider === 'finnhub'
          ? `https://finnhub.io/api/v1/quote?symbol=${stock.id}&token=${key}`
          : `https://eodhd.com/api/real-time/${stock.id}.US?api_token=${key}&fmt=json`;
        const r = await fetch(url,{signal:AbortSignal.timeout(4000)});
        if (r.ok) accept(provider,stock.id,await r.json());
      } catch { /* Missing observations remain unavailable. */ }
    }));
  }
  const data = stocks.map(stock => {
    const quote = quotes.get(stock.id) ?? stockQuoteEvidence('none',stock.id,null,Date.now());
    const converted = quote.priceUsd !== null && krw !== null ? quote.priceUsd * krw : null;
    return {...stock,price:converted !== null && Number.isFinite(converted) ? converted : null,
      priceUsd:quote.priceUsd,change24h:quote.change24h,volume24h:null,category:'stock',
      source:quote.source,status:quote.status,asOf:quote.asOf,currency:quote.currency,quote,
      eligibleForPaper:false,paperStatus:'DATA_REQUIRED'};
  });
  const sources = [...new Set(data.map(q => q.source))];
  const source = sources.length === 1 ? sources[0] : sources.length ? 'mixed' : 'none';
  return NextResponse.json({ok:true,source,status:marketFeedStatus(data.map(q => q.status)),
    failoverChain:['polygon','finnhub','eodhd'],activeSource:source,
    updatedAt:new Date().toISOString(),krw,fx:{source:'exchangerate',rate:krw,verified:false},data},
    {headers:{'Cache-Control':'no-store'}});
}
