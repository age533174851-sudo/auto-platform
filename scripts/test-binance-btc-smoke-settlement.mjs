// Exact settleAttempt and signed Algo adapter; credentials, storage, and market close simulated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
const mock=code=>'data:text/javascript,'+encodeURIComponent(code);
registerHooks({resolve(s,c,next){
  if(c.parentURL?.endsWith('/smoke/settleAttempt.ts')){
    if(s==='../exchanges/loadCreds')return next(mock('export async function loadFuturesCreds(){return globalThis.__bst.creds}'),c);
    if(s==='../engine/venuePositionOps')return next(mock(
      "const f=(k)=>(...args)=>globalThis.__bst[k](...args); export const readOpenPosition=f('readOpenPosition'), closeSymbolPosition=f('closeSymbolPosition'), readProtectiveOrders=f('readProtectiveOrders'), readAllOpenOrdersForSmoke=f('readAllOpenOrdersForSmoke'), cancelExact=f('cancelExact');"),c);
    if(s==='../ledger/writeLedger')return next(mock("export async function recordLedgerEvent(...args){globalThis.__bst.ledgerWrites.push(args)}"),c);
  }
  if(s.startsWith('.')&&c.parentURL){
    const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return next(u.href,c);
  }
  return next(s,c);
}});
const {settleAttempt}=await import('../src/lib/smoke/settleAttempt.ts');
const {getFuturesOpenAlgoOrders}=await import('../src/lib/exchanges/binanceFutures.ts');
const stop={algoId:'90071992547409931',clientAlgoId:'smo-abcdef5678BTCUSDS0',kind:'STOP_MARKET',closeSide:'SELL',trigger:60000};
const takeProfit={algoId:'90071992547409932',clientAlgoId:'smo-abcdef5678BTCUSDP0',kind:'TAKE_PROFIT_MARKET',closeSide:'SELL',trigger:65000};
const spec=({algoId,...rest})=>rest;
function asVenue(r){
  return {algoId:r.algoId,clientAlgoId:r.clientAlgoId,orderType:r.kind,symbol:'BTCUSDT',side:r.closeSide,
    closePosition:true,algoType:'CONDITIONAL',positionSide:'BOTH',algoStatus:'NEW',workingType:'MARK_PRICE',triggerPrice:String(r.trigger)};
}
async function run(t,{mode='TESTNET',raw=true,flag=raw,open=false,alreadyFlat=false,bookFailure=false,sticky=false,tamper=false,missingAck=false,foreign=false}={}){
  const oldFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=oldFetch;delete globalThis.__bst});
  const calls=[],writes=[],ledgerWrites=[];
  const book=new Map([stop,takeProfit].map(ref=>[ref.algoId,asVenue(ref)]));
  const f={...stop,algoId:'555',clientAlgoId:'smo-aaaaaaaaaaBTCUSDS0'};
  if(foreign)book.set(f.algoId,asVenue(f));
  globalThis.fetch=async(url,init)=>{
    const u=new URL(url);
    assert.equal(u.origin,'https://demo-fapi.binance.com');
    assert.ok(u.searchParams.get('signature'));
    if(u.pathname==='/fapi/v1/openAlgoOrders'&&init.method==='GET'){
      calls.push('ALGO_GET');
      return bookFailure?Response.json({code:-2015,msg:'fixture read failed'},{status:403}):Response.json([...book.values()]);
    }
    if(u.pathname==='/fapi/v1/algoOrder'&&init.method==='DELETE'){
      const id=u.searchParams.get('algoId');assert.ok(id);assert.equal(u.searchParams.has('orderId'),false);
      calls.push('ALGO_DELETE:'+id);
      if(!sticky)book.delete(id);
      return Response.json({algoId:id,code:'200'});
    }
    assert.fail('Unexpected venue call '+init.method+' '+u.pathname);
  };
  let qty=alreadyFlat?0:0.002;
  globalThis.__bst={
    ledgerWrites,
    creds:{ok:true,exchange:'binance',testnet:flag,isTestnetRaw:raw,key:'settle-fixture',secret:'fixture-secret'},
    async readOpenPosition(){calls.push('POSITION_GET');return {ok:true,found:qty!==0,qty,side:qty===0?null:'LONG'}},
    async closeSymbolPosition(){
      if(alreadyFlat){calls.push('ALREADY_FLAT');return {attempted:false,ok:true};}
      calls.push('REDUCE_ONLY_CLOSE');if(!open)qty=0;
      return {attempted:true,ok:true,exchangeOrderId:'99'}; // ACK, not a receipt
    },
    async readProtectiveOrders(){calls.push('REGULAR_GET');return []},
    async cancelExact(){assert.fail('Algo IDs cannot enter ordinary cancel')},
    async readAllOpenOrdersForSmoke(){
      calls.push('BOTH_BOOKS');
      const a=await getFuturesOpenAlgoOrders('settle-fixture','fixture-secret',true,'BTCUSDT');
      return a.success?a.orders.map(o=>({kind:'ALGO',symbol:o.symbol})):null;
    },
  };
  const sb={from(table){assert.equal(table,'smoke_tests');return {update(p){writes.push(p);return this},eq(){return {error:null}}}}};
  const row={id:'abcdef56-78aa-4fab-9000-000000000000',user_id:'fixture',connection_id:'fixture',mode,
    exit_order_id:'stale-venue-id',exit_avg_price:'60001',entry_qty:'0.002',
    client_order_id:'smo-abcdef5678BTCUSDE0',symbol:'BTCUSDT',side:'LONG',hold_min:1,
    steps:{PREFLIGHT:{state:'PASS'},ENTRY:{state:'PASS'},FILL:{state:'PASS'},STOP:{state:'PASS'},TAKE_PROFIT:{state:'PASS'},
      _binanceBtcAlgo:{stop:missingAck?null:stop,takeProfit,stopSpec:spec(tamper?f:stop),takeProfitSpec:spec(takeProfit)}}};
  const result=await settleAttempt(sb,row,{cancel:true});
  return {result,writes,calls,book,ledgerWrites};
}
test('settleAttempt confirms exact Algo cancellations after close and final both-books read',async t=>{
  const {result,writes,calls,book}=await run(t);
  assert.equal(result.verdict,'CANCELLED');
  assert.equal(writes.at(-1).steps.ORDERS_ZERO.state,'PASS');
  assert.deepEqual(calls.filter(c=>c.startsWith('ALGO_DELETE:')),['ALGO_DELETE:'+stop.algoId,'ALGO_DELETE:'+takeProfit.algoId]);
  assert.ok(calls.indexOf('REDUCE_ONLY_CLOSE')<calls.indexOf('ALGO_DELETE:'+stop.algoId));
  assert.ok(calls.indexOf('BOTH_BOOKS')>calls.indexOf('ALGO_DELETE:'+takeProfit.algoId));
  assert.equal(book.size,0);
});
test('settleAttempt does not cancel while the position remains open',async t=>{
  const {result,calls,book}=await run(t,{open:true});
  assert.equal(result.verdict,'FAIL');assert.equal(calls.some(c=>c.startsWith('ALGO_DELETE:')),false);assert.equal(book.size,2);
});
test('lost Algo ACK is recovered by exact spec without sending a new entry or deleting foreign protection',async t=>{
  const {result,writes,calls,book}=await run(t,{missingAck:true,foreign:true});
  assert.ok(calls.includes('ALGO_DELETE:'+stop.algoId));assert.equal(calls.includes('ALGO_DELETE:555'),false);
  assert.equal(book.size,1);assert.equal(result.verdict,'FAIL');assert.notEqual(writes.at(-1).steps.ORDERS_ZERO.state,'PASS');
});
test('invalid binding to a different run cannot cancel the mismatched Algo order',async t=>{
  const {result,calls,book}=await run(t,{tamper:true,foreign:true});
  assert.equal(result.verdict,'FAIL');assert.equal(calls.some(c=>c==='ALGO_DELETE:'+stop.algoId||c==='ALGO_DELETE:555'),false);
  assert.ok(book.has(stop.algoId));assert.ok(book.has('555'));
});
test('LIVE credentials or row mode mismatch do not reach even the close path',async t=>{
  for(const opts of [{raw:false},{raw:null,flag:true},{mode:'LIVE'}]){
    const {result,calls}=await run(t,opts);
    assert.equal(result.verdict,'FAIL');assert.deepEqual(calls,[]);
  }
});
test('book read failure or acknowledged but still open Algo cancel never proves zero',async t=>{
  const a=await run(t,{bookFailure:true});assert.equal(a.result.verdict,'FAIL');assert.equal(a.writes.at(-1).steps.ORDERS_ZERO.state,'UNKNOWN');
});
test('sticky protection remains a failed cancellation despite a positive DELETE response',async t=>{
  const {result,writes,book}=await run(t,{sticky:true});
  assert.equal(result.verdict,'FAIL'); assert.notEqual(writes.at(-1).steps.ORDERS_ZERO.state,'PASS');assert.equal(book.size,2);
});

test('already flat plus stale row fields proves exposure only, not an exchange fill',async t=>{
  const {result,writes,calls,ledgerWrites}=await run(t,{alreadyFlat:true});
  assert.equal(result.evidence.positionZero,true);
  assert.ok(calls.includes('ALREADY_FLAT'));
  assert.equal(calls.includes('REDUCE_ONLY_CLOSE'),false);
  assert.deepEqual(ledgerWrites,[]);
  assert.equal(writes.at(-1).steps._closeFill.state,'UNVERIFIED');
  assert.equal(writes.at(-1).steps.CLOSE.state,'UNKNOWN');
});
test('reduce-only close ACK with an order ID plus flat does not fabricate an exchange fill',async t=>{
  const {result,writes,calls,ledgerWrites}=await run(t);
  assert.equal(result.evidence.positionZero,true);
  assert.ok(calls.includes('REDUCE_ONLY_CLOSE'));
  assert.deepEqual(ledgerWrites,[]);
  assert.equal(writes.at(-1).steps._closeFill.state,'UNVERIFIED');
  assert.equal(writes.at(-1).steps.CLOSE.state,'UNKNOWN');
});
