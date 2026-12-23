// src/app/api/market/route.ts — aggregates crypto + stocks + fx, supports tab/gainers/losers/trending
import { NextRequest, NextResponse } from 'next/server';
import {marketFeedStatus} from '@/lib/markets/stockQuote';
export const dynamic = 'force-dynamic';

const BASE = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';

async function fetchInternal(path: string): Promise<any> {
  try {
    const r = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(6000) });
    if (r.ok) return r.json();
  } catch { /* fall through */ }
  return null;
}

// Convert internal format → unified market row
function toRow(item: any, category: string): any {
  const stock=category==='stock';
  return {
    id:        item.id,
    nameKr:    item.nameKr,
    nameEn:    item.nameEn || item.id,
    sym:       item.sym  || item.id,
    price:     item.price ?? (stock?null:0),
    priceUsd:  item.priceUsd ?? (stock?null:0),
    change24h: item.change24h ?? (stock?null:0),
    volume24h: item.volume24h ?? (stock?null:0),
    category:  item.category || category,
    logo:      item.logo || item.logoId || item.id.toLowerCase(),
    status:    item.status || (stock?'unavailable':'mock'),
    ...(stock?{source:item.source??'none',quote:item.quote??null,asOf:item.asOf??null,
      currency:item.currency??null,eligibleForPaper:false,paperStatus:'DATA_REQUIRED'}:{}),
  };
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const tab      = searchParams.get('tab')      || 'list';
  const category = searchParams.get('category') || 'all';
  const limit    = parseInt(searchParams.get('limit') || '50');

  // Fetch in parallel
  const [cryptoRes, stocksRes] = await Promise.all([
    fetchInternal('/api/crypto'),
    fetchInternal('/api/stocks'),
  ]);

  const cryptoRows = (cryptoRes?.data || []).map((x: any) => toRow(x, 'crypto'));
  const stockRows  = (stocksRes?.data  || []).map((x: any) => toRow(x, 'stock'));

  let all = [...cryptoRows, ...stockRows];

  // Category filter
  if (category !== 'all') {
    all = all.filter(r => r.category === category);
  }

  // Tab / sort
  let sorted = [...all];
  // Missing changes cannot become zero-percent winners/losers through JS coercion.
  const byChange = (a:any,b:any,direction:number,absolute=false) => {
    const av=a.change24h,bv=b.change24h;
    if(av===null||bv===null)return av===bv?0:av===null?1:-1;
    return direction*((absolute?Math.abs(av):av)-(absolute?Math.abs(bv):bv));
  };
  if (tab === 'gainers') {
    sorted.sort((a, b) => byChange(a,b,-1));
  } else if (tab === 'losers') {
    sorted.sort((a, b) => byChange(a,b,1));
  } else if (tab === 'trending') {
    sorted.sort((a, b) => byChange(a,b,-1,true));
  } else {
    // list: crypto first, then stocks, sorted by marketcap proxy (volume)
    sorted = all.sort((a, b) => {
      if (a.category !== b.category) return a.category === 'crypto' ? -1 : 1;
      return b.volume24h - a.volume24h;
    });
  }

  const data = sorted.slice(0, limit);

  // Determine overall status
  const overallStatus = marketFeedStatus(data.map(r=>r.status));

  const sources: string[] = [];
  if (data.some(r=>r.category==='crypto') && cryptoRes?.source) sources.push(cryptoRes.source);
  if (data.some(r=>r.category==='stock') && stocksRes?.source) sources.push(stocksRes.source);

  return NextResponse.json({
    ok: true,
    status: overallStatus,
    source: sources.length ? sources : ['none'],
    updatedAt: new Date().toISOString(),
    tab, category,
    total: all.length,
    data,
  }, { headers: { 'Cache-Control': data.some(r=>r.category==='stock') ? 'no-store' : 'public, s-maxage=10, stale-while-revalidate=20' } });
}
