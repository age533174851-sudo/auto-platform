/**
 * src/lib/api.ts — Client-side API helpers
 * Components import ONLY these; never fetch external APIs directly.
 * All calls go through /api/* internal routes.
 */

import type {StockQuoteEvidence,StockQuoteStatus} from './markets/stockQuote';
export type DataStatus = 'live' | 'mixed' | 'mock' | 'error' | 'loading' | StockQuoteStatus;

export interface MarketRow {
  id:        string;
  nameKr:    string;
  nameEn:    string;
  sym:       string;
  price:     number | null;
  priceUsd:  number | null;
  change24h: number | null;
  volume24h: number | null;
  category:  string;
  logo:      string;
  status:    'live' | 'mock' | StockQuoteStatus;
  quote?: StockQuoteEvidence | null;
  asOf?: string | null;
  eligibleForPaper?: false;
}

export interface CalendarEvent {
  id:       string;
  title:    string;
  country:  string;
  date:     string;
  time:     string;
  dateTime: string;
  impact:   'high' | 'medium' | 'low';
  forecast: string | null;
  previous: string | null;
  actual:   string | null;
}

export interface TaxPayload {
  assetType: 'crypto' | 'stock_us' | 'stock_kr' | 'futures';
  profit:    number;
  feesPaid?: number;
  year?:     number;
}

export interface TaxResult {
  ok:            boolean;
  profit:        number;
  feesPaid:      number;
  netProfit:     number;
  deduction:     number;
  taxableProfit: number;
  taxRate:       number;
  estimatedTax:  number;
  localTax:      number;
  totalTax:      number;
  netAfterTax:   number;
  ruleNote:      string;
  note:          string;
}

/** Thin fetch wrapper — returns null on any error */
async function api<T>(url: string, init?: RequestInit): Promise<T | null> {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    return r.json() as Promise<T>;
  } catch {
    return null;
  }
}

/* ═══════════════════════════════════════════════════════════════
   Market data
   ═══════════════════════════════════════════════════════════════ */
export async function getMarketData(
  tab:      'list'|'gainers'|'losers'|'trending' = 'list',
  category: string = 'all',
  limit:    number = 50,
): Promise<{ data: MarketRow[]; status: DataStatus; source: string[] }> {
  const res = await api<any>(
    `/api/market?tab=${tab}&category=${category}&limit=${limit}`
  );
  return {
    data:   (res?.data ?? []) as MarketRow[],
    status: (res?.status ?? 'mock') as DataStatus,
    source: res?.source ?? ['mock'],
  };
}

export async function getCryptoData(ids?: string[]): Promise<{ data: MarketRow[]; status: DataStatus }> {
  const q = ids?.length ? `?ids=${ids.join(',')}` : '';
  const res = await api<any>(`/api/crypto${q}`);
  return { data: res?.data ?? [], status: res?.status ?? 'mock' };
}

export async function getStocksData(ids?: string[]): Promise<{ data: MarketRow[]; status: DataStatus }> {
  const q = ids?.length ? `?ids=${ids.join(',')}` : '';
  const res = await api<any>(`/api/stocks${q}`);
  return { data: res?.data ?? [], status: res?.status ?? 'unavailable' };
}

export async function getFxRates(): Promise<{ rates: Record<string,number>; status: DataStatus }> {
  const res = await api<any>('/api/fx');
  return { rates: res?.rates ?? { USDKRW: 1375 }, status: res?.status ?? 'mock' };
}

/* ═══════════════════════════════════════════════════════════════
   Economic calendar
   ═══════════════════════════════════════════════════════════════ */
export async function getCalendarEvents(
  lang    = 'ko',
  country = 'all',
  impact  = 'all',
): Promise<{ data: CalendarEvent[]; status: DataStatus; source: string }> {
  const res = await api<any>(
    `/api/calendar?lang=${lang}&country=${country}&impact=${impact}`
  );
  return {
    data:   res?.data ?? [],
    status: res?.status ?? 'mock',
    source: res?.source ?? 'mock',
  };
}

/* ═══════════════════════════════════════════════════════════════
   Tax calculation
   ═══════════════════════════════════════════════════════════════ */
export async function calculateTax(payload: TaxPayload): Promise<TaxResult | null> {
  return api<TaxResult>('/api/tax', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(payload),
  });
}

/* ═══════════════════════════════════════════════════════════════
   Provider status
   ═══════════════════════════════════════════════════════════════ */
export async function getProviderStatus(): Promise<Record<string,any>> {
  const res = await api<any>('/api/providers/status');
  return res ?? {};
}

/* ═══════════════════════════════════════════════════════════════
   TradingView symbol helper — delegates to single source
   ═══════════════════════════════════════════════════════════════ */
export { toTradingViewSymbol as toTVSymbol } from './tvSymbol';
