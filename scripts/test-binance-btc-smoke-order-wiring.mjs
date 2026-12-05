// Exact production orderExecutor/Algo adapter with isolated persistence and
// synthetic signed Binance responses. Network calls outside the fixture fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
const dir = new URL('../src/',import.meta.url);
const stub = code => 'data:text/javascript,'+encodeURIComponent(code);
registerHooks({ resolve(s,c,next) {
  const entry = c.parentURL?.endsWith('/engine/orderExecutor.ts');
  const start = c.parentURL?.endsWith('/smoke/startAttempt.ts');
  const settle = c.parentURL?.endsWith('/smoke/settleAttempt.ts');
  if ((start||settle) && s === '../exchanges/loadCreds') return next(stub(
    "export const loadFuturesCreds=async()=>({ok:true,exchange:'binance',key:'fixture',secret:'fixture',testnet:true,isTestnetRaw:true});export const loadBinanceCreds=loadFuturesCreds;"),c);
  if (start && s === '../risk/killSwitch') return next(stub(
    "export const killSwitchGate=async()=>({allowed:true});"),c);
  if ((start||settle) && s === '../engine/venuePositionOps') return next(stub(
    "export const readOpenPosition=async()=>globalThis.__btcSmokePos; export const readAllOpenOrdersForSmoke=async()=>globalThis.__btcSmokeAlgo.map(x=>({kind:'ALGO',symbol:x.symbol})); export const readConnectionExposureForSmoke=async()=>({}); export const readProtectiveOrders=async()=>[]; export const cancelExact=async()=>{throw Error('unexpected regular cancellation')}; export const closeSymbolPosition=async(...a)=>globalThis.__btcSmokeClose(...a);export const prepareSymbolClose=async(...a)=>globalThis.__btcSmokePrepare(...a);export const sendSymbolClose=async(...a)=>globalThis.__btcSmokeSend(...a);"),c);
  if (settle && s === '../ledger/writeLedger') return next(stub(
    "export const recordLedgerEvent=async()=>{};"),c);
  if (entry && s === '../exchanges/futuresExec') return next(stub(
    "export const futuresApplyLeverage=async()=>({ok:true,code:'MATCH',observed:5}); export const unknownResultVerdict=()=>({unknown:true});"),c);
  if (entry && s === '../execution/profile') return next(stub(
    "export const executionIdentityComplete=()=>({ok:true});"),c);
  if (entry && s === '@/lib/log/logger') return next(stub("export const log={warn(){}};"),c);
  if (s.startsWith('@/')) return next(new URL(s.slice(2)+'.ts',dir).href,c);
  if (s.startsWith('.') && c.parentURL) {
    const u=new URL(s+'.ts',c.parentURL);
    if(u.protocol==='file:' && existsSync(u)) return next(u.href,c);
  }
  return next(s,c);
} });
const {executeOrder} = await import('../src/lib/engine/orderExecutor.ts');
const {startAttempt} = await import('../src/lib/smoke/startAttempt.ts');
const {settleAttempt} = await import('../src/lib/smoke/settleAttempt.ts');
const {placeFuturesOrder,sendPreparedClose} = await import('../src/lib/exchanges/binanceFutures.ts');
const market = 62000;
const baseArgs = {userId:'user',connectionId:'fixture', signalId:'smoke-test:fixture',clientOrderId:'smo-abcdef5678BTCUSDE0',
  exchange:'binance',mode:'TESTNET',apiKey:'fixture',apiSecret:'fixture',source:'MANUAL',
  protectionPolicy:'REQUIRED',stopLoss:61000,takeProfit:63000,
  exitPct:{stopPct:1,takeProfitPct:2,requireTakeProfit:true},
  plan:{approved:true,symbol:'BTCUSDT',side:'LONG',leverage:5,quantity:0.005,entryPrice:market,liquidationPrice:50000}};
function ledger(actions) {
  let row = null;
  return {from(table) {
    assert.equal(table,'live_orders');
    let data;
    return {insert(o) { row={...o,id:'fixture-live'}; data=row; return this; },
      update(o) { actions.push(['write',o]); row={...row,...o}; data=row;return this; },
      select() { return this; }, eq() { return this; },
      single:async()=>({data}), maybeSingle:async()=>({data}),
      then(a,b) { return Promise.resolve({data:[data]}).then(a,b); }
    };
  }};
}
function smokeDb(actions, persistOk) {
  const localOrders=ledger(actions),id='abcdef5678-0000-0000-0000-000000000001';let smoke=null;
  return{from(table){
    if(table==='live_orders')return localOrders.from(table);assert.equal(table,'smoke_tests');
    let patch=null,cast=false;const filters=[];
    const execute=async()=>{
      if(patch){
        const matches=filters.every(([k,v])=>k==='steps'?JSON.stringify(smoke.steps)===JSON.stringify(JSON.parse(v)):smoke[k]==null?v===null:k==='entry_qty'?String(smoke[k])===String(v):smoke[k]===v);
        if(!matches)return{data:null,error:null};
        if(patch.steps?._binanceBtcAlgo&&!patch.state&&!patch.steps._btcSmokeCloseIntent){actions.push(['persist-intent',structuredClone(patch.steps._binanceBtcAlgo)]);if(!persistOk)return{data:null,error:null};}
        if(patch.steps?._btcSmokeCloseIntent&&!smoke.steps?._btcSmokeCloseIntent)actions.push(['persist-close-intent',structuredClone(patch.steps._btcSmokeCloseIntent)]);
        smoke={...smoke,...structuredClone(patch)};
      }
      const out=structuredClone(smoke);if(out&&cast&&out.entry_qty!=null)out.entry_qty=String(out.entry_qty);
      return{data:out,error:null};
    };
    return{insert(x){smoke={...x,id,created_at:new Date().toISOString(),updated_at:new Date().toISOString(),closed_at:null,settle_claimed_at:null};return this;},update(x){patch=x;return this;},eq(k,v){filters.push([k,v]);return this;},is(k,v){filters.push([k,v]);return this;},select(f){cast=!!f?.includes('entry_qty::text');return this;},order(){return this;},limit(){return this;},single:execute,maybeSingle:execute,then(a,b){return execute().then(r=>({...r,data:r.data?[r.data]:[]})).then(a,b);}};
  },get row(){return structuredClone(smoke);},claim(){const at=new Date().toISOString();smoke={...smoke,state:'CLOSING',settle_claimed_at:at};return at;}};
}
async function scenario(t, {persistOk=true,hedge=false,fillAck=true,wrongFillOwner=false,viaStart=false,viaSettle=false}={}) {
  const prior=globalThis.fetch, actions=[], algo=[];
  let marketOrders=0, placed=null;
  globalThis.__btcSmokePos={ok:true,found:false,qty:0,side:null};
  globalThis.__btcSmokeAlgo=algo;
  globalThis.__btcSmokePrepare=async(v,symbol,side,idFor)=>{const quantity=globalThis.__btcSmokePos.qty,clientOrderId=idFor(quantity);return{code:'READY',prepared:{venue:'binance',symbol,positionSide:side,quantity,orderSide:'SELL',reduceOnly:true,observedQty:quantity,clientOrderId,positionMode:'ONE_WAY',inner:{symbol,side:'SELL',quantity,fullClose:true,observedQty:quantity,observedSide:side,clientOrderId,reason:'fixture'}}};};
  globalThis.__btcSmokeSend=async(v,p)=>{const r=await sendPreparedClose('fixture','fixture',p.inner,true);return{attempted:true,ok:r.success,error:r.success?null:r.message};};
  globalThis.__btcSmokeClose=async()=>{
    const r=await placeFuturesOrder('fixture','fixture',{
      symbol:'BTCUSDT',side:'SELL',type:'MARKET',quantity:globalThis.__btcSmokePos.qty,reduceOnly:true,
      clientOrderId:'smo-abcdef5678BTCUSDX0'},true);
    return {attempted:true,ok:r.success,error:r.success?null:r.message};
  };
  t.after(()=>{globalThis.fetch=prior;delete globalThis.__btcSmokePos;delete globalThis.__btcSmokeAlgo;delete globalThis.__btcSmokeClose;delete globalThis.__btcSmokePrepare;delete globalThis.__btcSmokeSend});
  globalThis.fetch=async (url, opts={}) => {
    const u=new URL(url), q=u.searchParams, method=opts.method??'GET', path=u.pathname;
    assert.equal(u.origin,'https://demo-fapi.binance.com');
    actions.push([method,path,Object.fromEntries(q)]);
    const reply=(d,status=200)=>new Response(JSON.stringify(d),{status});
    if(path==='/fapi/v1/positionSide/dual')return reply({dualSidePosition:hedge});
    if(path==='/fapi/v1/marginType')return reply({code:200});
    if(/\/fapi\/v[23]\/positionRisk/.test(path)) return reply([]);
    if(path==='/fapi/v1/exchangeInfo')return reply({symbols:[{symbol:'BTCUSDT',filters:[
      {filterType:'LOT_SIZE',stepSize:'0.001',minQty:'0.001',maxQty:'10'},
      {filterType:'MARKET_LOT_SIZE',stepSize:'0.001',minQty:'0.001',maxQty:'10'},
      {filterType:'PRICE_FILTER',tickSize:'0.1',minPrice:'0.1',maxPrice:'1000000'},
      {filterType:'MIN_NOTIONAL',notional:'100'}
    ]}]});
    if(path==='/fapi/v1/ticker/price')return reply({price:String(market)});
    if(path==='/fapi/v1/premiumIndex')return reply({symbol:'BTCUSDT',markPrice:String(market),indexPrice:String(market),lastFundingRate:'0',nextFundingTime:0,time:Date.now()});
    if(path==='/fapi/v1/order'&&method==='GET') {
      if(!placed)return reply({code:-2013,msg:'Order does not exist'},400);
      return reply(wrongFillOwner ? {...placed,clientOrderId:'foreign'} : placed);
    }
    if(path==='/fapi/v1/order'&&method==='POST') {
      marketOrders++;
      const d={orderId:7+marketOrders,symbol:'BTCUSDT',side:q.get('side'),clientOrderId:q.get('newClientOrderId'),
        status:'FILLED',origQty:q.get('quantity'),executedQty:q.get('quantity'),avgPrice:'62100'};
      if(marketOrders===1) {
        placed=d;
        globalThis.__btcSmokePos={ok:true,found:true,qty:Number(d.executedQty),side:'LONG'};
        return reply(fillAck?d:{...d,status:'NEW',executedQty:'0',avgPrice:'0'});
      }
      assert.equal(q.get('reduceOnly'),'true');assert.equal(q.get('newClientOrderId'),'smo-abcdef5678BTCUSDX0');
      globalThis.__btcSmokePos={ok:true,found:false,qty:0,side:null};
      return reply(d);
    }
    if(path==='/fapi/v1/algoOrder'&&method==='POST') {
      const d={algoId:String(101+algo.length), clientAlgoId:q.get('clientAlgoId'), symbol:q.get('symbol'),
        orderType:q.get('type'), side:q.get('side'), closePosition:true, algoType:'CONDITIONAL',
        positionSide:'BOTH', algoStatus:'NEW', workingType:'MARK_PRICE', triggerPrice:q.get('triggerPrice')};
      algo.push(d);return reply(d);
    }
    if(path==='/fapi/v1/openAlgoOrders')return reply(algo);
    if(path==='/fapi/v1/algoOrder'&&method==='DELETE') {
      assert.equal(q.has('orderId'),false);
      const i=algo.findIndex(x=>x.algoId===q.get('algoId'));assert.ok(i>=0);
      const row=algo.splice(i,1)[0];return reply({algoId:row.algoId,clientAlgoId:row.clientAlgoId,code:'200'});
    }
    assert.fail(method+' '+path);
  };
  if(viaStart){
    const db=smokeDb(actions,persistOk);
    const r=await startAttempt(db,{userId:'user',connectionId:'fixture',symbol:'BTCUSDT',side:'LONG',
      marginUsd:62,leverage:5,holdMin:5,source:'GITHUB_DISPATCH'});
    let close=null;if(viaSettle&&r.ok){const row=db.row,claimedAt=db.claim();close=await settleAttempt(db,row,{claimedAt});}
    return {r,actions,algo,marketOrders,row:db.row,close};
  }
  const r=await executeOrder(ledger(actions),{...baseArgs,btcSmokeAlgo:{isTestnetRaw:true,persist:async rec=>{
    actions.push(['persist-intent',structuredClone(rec)]);
    return persistOk;
  }}});
  return {r,actions,algo,marketOrders};
}
test('actual executeOrder: MARKET ACK reconciles once and attaches verified Algo pair after owned intent',async t=>{
  const {r,actions,algo,marketOrders}=await scenario(t,{fillAck:false});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.filledQty,0.005);assert.equal(r.avgPrice,62100);assert.equal(r.settled,true);
  assert.equal(r.protection.stop.found,true);assert.equal(r.protection.takeProfit.found,true);
  assert.equal(r.slOrderId,undefined);assert.equal(r.tpOrderId,undefined);
  assert.equal(r.btcSmokeAlgo.stop.algoId,'101');
  assert.equal(algo[0].triggerPrice,'61479');assert.equal(algo[1].triggerPrice,'63342');
  assert.equal(marketOrders,1);
  assert.equal(actions.filter(x=>x[0]==='GET'&&x[1]==='/fapi/v1/order').length,2);
  assert.ok(actions.findIndex(x=>x[0]==='persist-intent')<actions.findIndex(x=>x[0]==='POST'&&x[1]==='/fapi/v1/algoOrder'));
});
test('actual executeOrder: HEDGE and foreign order evidence cannot submit protection',async t=>{
  const h=await scenario(t,{hedge:true});
  assert.equal(h.r.ok,false);assert.equal(h.marketOrders,0);
});
test('actual executeOrder: foreign fill read cannot become this attempt’s fill or trigger another entry',async t=>{
  const f=await scenario(t,{fillAck:false,wrongFillOwner:true});
  assert.equal(f.r.ok,false);assert.equal(f.r.settled,false);assert.equal(f.marketOrders,1);
  assert.equal(f.actions.some(x=>x[0]==='persist-intent'),false);assert.equal(f.algo.length,0);
});
test('actual executeOrder: failed durable spec write prevents Algo placement and retains verified fill on unwind',async t=>{
  const f=await scenario(t,{persistOk:false});
  assert.equal(f.r.ok,false,JSON.stringify(f.r));assert.equal(f.r.settled,true);assert.equal(f.r.filledQty,0.005);
  assert.equal(f.algo.length,0);assert.equal(f.marketOrders,2);
  assert.equal(f.actions.filter(x=>x[0]==='POST'&&x[1]==='/fapi/v1/order')[1][2].reduceOnly,'true');
});

test('actual startAttempt calls actual executeOrder and persists HOLDING only when fill/SL/TP are proved',async t=>{
  const x=await scenario(t,{viaStart:true,fillAck:false});
  assert.equal(x.r.ok,true,JSON.stringify(x.r));
  assert.equal(x.row.state,'HOLDING');assert.equal(x.row.steps.FILL.state,'PASS');
  assert.equal(x.row.steps.STOP.state,'PASS');assert.equal(x.row.steps.TAKE_PROFIT.state,'PASS');
  assert.equal(x.row.steps._binanceBtcAlgo.stop.algoId,'101');
  assert.equal(x.row.steps._binanceBtcAlgo.takeProfit.algoId,'102');
  assert.equal(x.row.sl_order_id,null);assert.equal(x.row.tp_order_id,null);
  assert.equal(x.marketOrders,1);
});
test('actual startAttempt still says FILL PASS when required Algo intent failed and entry unwound',async t=>{
  const x=await scenario(t,{viaStart:true,persistOk:false});
  assert.equal(x.r.ok,false,JSON.stringify(x.r));
  assert.equal(x.row.steps.FILL.state,'PASS');assert.notEqual(x.row.steps.STOP.state,'PASS');
  assert.equal(x.marketOrders,2);assert.equal(x.algo.length,0);
});

test('actual start and settle use the same persisted Algo identity through readback, close and cleanup',async t=>{
  const x=await scenario(t,{viaStart:true,viaSettle:true,fillAck:false});
  assert.equal(x.r.ok,true,JSON.stringify(x.r));
  assert.equal(x.close.verdict,'UNKNOWN',JSON.stringify(x.close));
  assert.equal(x.row.steps.CLOSE.state,'UNKNOWN');
  assert.equal(x.row.steps._closeFill.state,'UNVERIFIED');
  assert.equal(x.row.steps.RECONCILE.state,'PASS');
  assert.equal(x.row.steps.POSITION_ZERO.state,'PASS');
  assert.equal(x.row.steps.ORDERS_ZERO.state,'PASS');
  assert.equal(x.marketOrders,2);
  const journal=x.actions.findIndex(y=>y[0]==='persist-close-intent');
  const closeSend=x.actions.findIndex(y=>y[0]==='POST'&&y[1]==='/fapi/v1/order'&&y[2].reduceOnly==='true');
  assert.ok(journal>=0&&journal<closeSend);assert.equal(x.row.steps._btcSmokeCloseIntent.clientOrderId,'smo-abcdef5678BTCUSDX0');
  assert.equal(x.algo.length,0);
  assert.deepEqual(x.actions.filter(y=>y[0]==='DELETE').map(y=>y[2].algoId),['101','102']);
});
