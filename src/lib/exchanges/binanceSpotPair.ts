import { binanceBase } from '@/lib/exchanges/binance';

export interface SpotPairMetadata {
  symbol:string; baseAsset:string; quoteAsset:string;
  source:'BINANCE_SPOT_EXCHANGE_INFO'; observedAt:number; testnet:boolean;
}

/** Exact requested pair, from the same venue/environment. No suffix inference. */
export async function readSpotPairMetadata(symbol:string,testnet:boolean):Promise<SpotPairMetadata|null> {
  try {
    const r=await fetch(`${binanceBase({testnet})}/api/v3/exchangeInfo?symbol=${encodeURIComponent(symbol)}`,
      {signal:AbortSignal.timeout(8000),cache:'no-store'});
    if(!r.ok)return null;
    const d=await r.json();
    const matches=Array.isArray(d?.symbols)?d.symbols.filter((s:any)=>s?.symbol===symbol):[];
    if(matches.length!==1)return null;
    const {baseAsset,quoteAsset}=matches[0];
    const asset=(s:unknown):s is string=>typeof s==='string'&&/^[A-Z0-9]{1,30}$/.test(s);
    if(!asset(baseAsset)||!asset(quoteAsset)||baseAsset===quoteAsset||baseAsset+quoteAsset!==symbol)return null;
    return{symbol,baseAsset,quoteAsset,source:'BINANCE_SPOT_EXCHANGE_INFO',observedAt:Date.now(),testnet};
  }catch{return null;}
}
