import { marketPhase } from './marketHours';

export type StockQuoteProvider = 'polygon'|'finnhub'|'eodhd'|'none';
export type StockQuoteStatus = 'unverified'|'delayed'|'unavailable'|'mock';
/** Display observation budget, not a strategy or an execution entitlement. */
export const STOCK_QUOTE_EVIDENCE_V1 = Object.freeze({version:'display-evidence-1',maxAgeMs:60_000});
export interface StockQuoteEvidence {
  symbol:string; source:StockQuoteProvider; status:StockQuoteStatus;
  priceUsd:number|null; change24h:number|null;
  /** Reference for gaps/change only. Never a fallback executable/current quote. */
  previousCloseUsd:number|null;
  currency:'USD'; currencyEvidence:'PROVIDER'|'US_LISTING_REQUEST';
  asOf:string|null; receivedAt:string; ageMs:number|null;
  session:{phase:string;localTime:string|null;verified:false;holidaysKnown:false};
  entitlement:'UNKNOWN'; eligibleForPaper:false; paperStatus:'DATA_REQUIRED'; issues:string[];
}
export function quoteNumber(raw:unknown):number|null {
  if(typeof raw!=='number'&&!(typeof raw==='string'&&/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim())))return null;
  const n=Number(raw);return Number.isFinite(n)?n:null;
}
const positive=(raw:unknown)=>{const n=quoteNumber(raw);return n!==null&&n>0?n:null;};
function timestamp(raw:unknown,unit:number):number|null {
  const n=positive(raw),ms=n===null?null:Math.floor(n/unit);
  return ms!==null&&ms>0&&ms<=8.64e15?ms:null;
}
/** These adapters have no verified realtime entitlement or holiday/session feed.
 * A key or a positive number cannot grant execution authority. */
export function stockQuoteEvidence(provider:StockQuoteProvider,symbol:string,raw:any,now:number):StockQuoteEvidence {
  const d=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{};
  const issues:string[]=[];
  const reported=provider==='polygon'?d.ticker:provider==='eodhd'?d.code:d.symbol;
  const expected=provider==='eodhd'?symbol+'.US':symbol;
  const identityBad=reported!==undefined&&(typeof reported!=='string'||reported.toUpperCase()!==expected);
  const currencyBad=d.currency!==undefined&&d.currency!=='USD';
  const sample=d.status==='mock'||d.isSample===true||d.provenance==='SYNTHETIC';
  if(identityBad)issues.push('SYMBOL_MISMATCH');
  if(currencyBad)issues.push('CURRENCY_MISMATCH');
  if(sample)issues.push('SAMPLE_DATA');
  if(reported===undefined)issues.push('IDENTITY_REQUEST_ONLY');
  if(d.currency===undefined)issues.push('CURRENCY_UNVERIFIED');
  let price=provider==='polygon'?positive(d.lastTrade?.p):provider==='finnhub'?positive(d.c):provider==='eodhd'?positive(d.close):null;
  let previous=provider==='polygon'?positive(d.prevDay?.c):provider==='finnhub'?positive(d.pc):provider==='eodhd'?positive(d.previousClose):null;
  let change=quoteNumber(provider==='polygon'?d.todaysChangePerc:provider==='finnhub'?d.dp:provider==='eodhd'?d.change_p:null);
  let at=provider==='polygon'?timestamp(d.lastTrade?.t,1e6):timestamp(provider==='finnhub'?d.t:d.timestamp,.001);
  if(identityBad||currencyBad||sample){price=null;previous=null;change=null;at=null;}
  if(price===null){issues.push('PRICE_REQUIRED');change=null;}
  if(at===null)issues.push('TIMESTAMP_REQUIRED');
  if(at!==null&&at>now)issues.push('FUTURE_TIMESTAMP');
  const age=at!==null&&at<=now?now-at:null;
  if(age!==null&&age>STOCK_QUOTE_EVIDENCE_V1.maxAgeMs)issues.push('STALE_QUOTE');
  if(change===null&&price!==null&&previous!==null)change=(price-previous)/previous*100;
  if(change!==null&&!Number.isFinite(change))change=null;
  issues.push('SESSION_UNVERIFIED','ENTITLEMENT_UNKNOWN');
  const session=marketPhase('US',at??NaN);
  return {symbol,source:provider,status:sample?'mock':price===null?'unavailable':age!==null&&age>STOCK_QUOTE_EVIDENCE_V1.maxAgeMs?'delayed':'unverified',
    priceUsd:price,change24h:change,previousCloseUsd:previous,currency:'USD',
    currencyEvidence:d.currency==='USD'?'PROVIDER':'US_LISTING_REQUEST',
    asOf:at===null?null:new Date(at).toISOString(),receivedAt:new Date(now).toISOString(),ageMs:age,
    session:{phase:session.phase,localTime:session.localTime,verified:false,holidaysKnown:false},
    entitlement:'UNKNOWN',eligibleForPaper:false,paperStatus:'DATA_REQUIRED',issues};
}
/** Aggregate only rows actually returned after filtering; unrelated crypto cannot grant LIVE. */
export function marketFeedStatus(statuses:unknown[]):string {
  const allowed=new Set(['live','mock','unverified','delayed','unavailable','error']);
  const values=new Set(statuses.map(s=>typeof s==='string'&&allowed.has(s)?s:'error'));
  return values.size===0?'unavailable':values.size===1?[...values][0]:'mixed';
}
