// Local #914 review candidate. Mode and venue responses are synthetic.
import test from 'node:test';import assert from 'node:assert/strict';import{registerHooks}from'node:module';import{existsSync}from'node:fs';
const mock=s=>'data:text/javascript,'+encodeURIComponent(s);
registerHooks({resolve(s,c,next){
 if(c.parentURL?.endsWith('/engine/venuePositionOps.ts')){
  if(s==='../exchanges/futuresAdapter')return next(mock('export async function futuresPositionMode(){return {mode:"ONE_WAY"}}'),c);
  if(s==='../exchanges/futuresExec')return next(mock('export const closeModeVerdict=()=>({ok:true,code:"ONE_WAY",message:"fixture"});export const unknownResultVerdict=()=>({unknown:true});'),c);
  if(s==='../exchanges/binanceFutures')return next(mock('export async function closePositionPercent(...args){globalThis.__ackProbe.calls.push(args);return globalThis.__ackProbe.result}'),c);
 }
 if(s.startsWith('.')&&c.parentURL){const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return next(u.href,c);}return next(s,c);
}});
const{closeSymbolPosition}=await import(process.env.SMOKE_ACK_MODULE_PATH || new URL('../src/lib/engine/venuePositionOps.ts',import.meta.url).href);
async function observe(result){const oldFetch=globalThis.fetch;globalThis.fetch=()=>assert.fail('no external I/O');globalThis.__ackProbe={result,calls:[]};try{const r=await closeSymbolPosition({exchange:'binance',testnet:true,apiKey:'fixture',apiSecret:'fixture'},'BTCUSDT','LONG');assert.equal(globalThis.__ackProbe.calls.length,1);assert.equal(globalThis.__ackProbe.calls[0].length,6);return r;}finally{globalThis.fetch=oldFetch;delete globalThis.__ackProbe;}}
test('preserve lossless close ACK fields without claiming a trade receipt',async()=>{const r=await observe({success:true,exchangeOrderId:'90071992547409931',executedQty:.002,reportedAvgPrice:62000});assert.equal(r.exchangeOrderId,'90071992547409931');assert.equal(r.executedQty,.002);assert.equal(r.reportedAvgPrice,62000);assert.equal(r.ok,true);assert.equal(Object.hasOwn(r,'fillVerified'),false);});
test('ACK without reported facts stays null, not requested quantity or zero',async()=>{const r=await observe({success:true,quantity:.002,price:62000});assert.equal(r.exchangeOrderId,null);assert.equal(r.executedQty,null);assert.equal(r.reportedAvgPrice,null);});
test('uncertain failure preserves reported partial quantity without success promotion',async()=>{const r=await observe({success:false,message:'fixture timeout',exchangeOrderId:'42',executedQty:.001,reportedAvgPrice:62000});assert.equal(r.ok,false);assert.equal(r.ambiguous,true);assert.equal(r.exchangeOrderId,'42');assert.equal(r.executedQty,.001);});
for(const value of [null,undefined,0,-1,NaN,Infinity,'0.002'])test('invalid/unknown reported number is not coerced: '+String(value),async()=>{const r=await observe({success:true,executedQty:value,reportedAvgPrice:value,exchangeOrderId:Number('90071992547409931')});assert.equal(r.executedQty,null);assert.equal(r.reportedAvgPrice,null);assert.equal(r.exchangeOrderId,null);});
