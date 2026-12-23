// Actual TradingView POST with real safety/checklist/plan/quantity modules.
// Auth, DB, venue facts and executeOrder are synthetic boundaries. No exchange orders.
import { createRequire } from 'node:module';
import test from 'node:test';
const require=createRequire(import.meta.url);
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const ts=require('typescript');
const ROOT=process.cwd(),loaded=new Set(),compiled=new Map(),rawSource=new Map();
function source(f){if(!rawSource.has(f))rawSource.set(f,fs.readFileSync(path.join(ROOT,f),'utf8'));return rawSource.get(f);}
let id=0;
function fixture(version,scenario={}){
 const trace=[],cache=new Map(),notices=[];let plans=[],quantized=[],attempts=[],modeInputs=[],safetyInputs=[],checks=[];
 const sb={from(table){trace.push('db:'+table);assert(['webhook_secrets','exchange_connections'].includes(table));const q={select(){return q},eq(){return q},update(){trace.push('fake-auth-last-used');return q},then(resolve){return Promise.resolve({data:null,error:null}).then(resolve)},async maybeSingle(){return {data:{user_id:'fixture-user',secret_hash:'fake-hash',revoked_at:null},error:null}},async single(){return {data:scenario.noConnection?null:{id:'fixture-connection',user_id:'fixture-user',exchange_id:scenario.exchange??'binance',is_testnet:true,has_withdrawal:!!scenario.withdrawal,api_key:'FAKE_API_KEY',api_secret_enc:'FAKE_ENCRYPTED'},error:null}}};return q;}};
 const risk={positionAmt:scenario.positionQty??0,marginType:'ISOLATED',leverage:2,liquidationPrice:scenario.liquidationPrice??50000,markPrice:scenario.noPrice?null:100000};
 const bfx={placeFuturesOrderSafe:async()=>{throw Error('UNEXPECTED_LEGACY_EXECUTION')},getFuturesServerTime:async()=>scenario.noClock?null:Date.now(),getSymbolPositionRisk:async()=>risk,getFuturesBalance:async()=>({success:true,balances:[{asset:'USDT',availableBalance:scenario.noMargin?0:1e7}]})};
 const mocks={
  'next/server':{NextResponse:{json:(body,init)=>({body,status:init?.status??200})}},
  '@/lib/security/webhookAuth':{hashSecret:()=> 'fake-hash',verifyWebhookSecret:()=>({ok:!scenario.authFail,reason:'fixture-auth',userId:scenario.wrongOwner?'other-user':'fixture-user'}),redactSecrets:body=>({...body,code:'REDACTED',secret:'REDACTED'})},
  '@/lib/supabase/admin':{getSupabaseAdmin:()=>sb},
  '@/lib/exchanges/crypto':{decryptSecret:()=> 'FAKE_API_SECRET'},
  '@/lib/exchanges/binanceFutures':bfx,
  '@/lib/exchanges/futuresAdapter':{futuresExchangeOf:exchange=>exchange==='binance'?'binance':null},
  '@/lib/risk/killSwitch':{isKillSwitchActive:async()=>({active:!!scenario.killActive,readOk:!scenario.killUnknown,reason:'fixture'})},
  '@/lib/risk/idempotency':{signalKeySet:()=>['fake-key'],claimSignal:async()=>({duplicate:!!scenario.duplicateClaim,installed:true,reason:'fixture'}),cleanupDedup:async()=>{throw Error('UNEXPECTED_CLEANUP')}},
  '@/lib/engine/autoEntryGate':{autoEntryGate:async()=>{trace.push('autoEntryGate');return {allowed:!scenario.autoGateBlock,reason:'fixture-auto-gate',passed:[],blocks:scenario.autoGateBlock?[{code:'FIXTURE_BLOCK'}]:[]}}},
  '@/lib/engine/reconcileCheck':{assertStateConsistent:async()=>({gather:{reachable:!scenario.unreachable,unresolvedOrderCount:scenario.unresolved?1:0,exchangePositions:[]},verdict:{blockNewOrders:false},reason:'fixture-reconcile'})},
  '@/lib/risk/dailyLossCheck':{collectDailyLoss:async()=>({verdict:{status:'ok',reason:'fixture'}})},
  '@/lib/risk/lossStreakCheck':{collectStreakLimits:async()=>({weekly:{status:'ok',reason:'fixture'},streak:{status:'ok',reason:'fixture'}})},
  '@/lib/risk/regimeCheck':{collectRegime:async()=>({enabled:false,verdict:{status:'ok',reason:'fixture'}})},
  '@/lib/portfolio/subAccountCheck':{collectSubAccount:async()=>({verdict:{status:'ok',reason:'fixture'}})},
  '@/lib/notify/telegram':{sendTelegram:async()=>{trace.push('fake-notification')},sendTelegramAlert:async()=>{trace.push('fake-notification')},fmtError:s=>s,entryCard:()=>({text:'fixture',buttons:[]})},
  '@/lib/log/logger':{log:Object.fromEntries(['info','warn','error','fatal'].map(k=>[k,(...args)=>notices.push({level:k,args})]))},
 };
 function load(f){
  f=path.posix.normalize(f);if(cache.has(f))return cache.get(f).exports;
  const m={exports:{}};cache.set(f,m);loaded.add(f);
  const text=source(f);
  const ck=f+'\0'+text;let js=compiled.get(ck);if(!js){js=ts.transpileModule(text,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;compiled.set(ck,js);}
  function req(r){
   if(Object.hasOwn(mocks,r))return mocks[r];
   if(r==='@/lib/engine/orderExecutor')return {executeOrder:async(_sb,input)=>{
    trace.push('execute-boundary');attempts.push(input);
    const filters=scenario.filtersUnknown?null:{limitQty:{stepSize:scenario.step??0.001,minQty:0.001,maxQty:100},marketQty:{stepSize:0,minQty:0,maxQty:100},minNotional:5,tickSize:0.1};
    const q=load('src/lib/kernel/quantize.ts').quantizeOrder(input.plan.quantity,null,filters,{orderType:'MARKET',reduceOnly:input.reduceOnly,marketReferencePrice:100000});quantized.push(q);
    return {ok:q.ok,status:q.ok?'NEW':'REJECTED',message:'SYNTHETIC_EXECUTION_BOUNDARY_NO_EXCHANGE',clientOrderId:input.clientOrderId,filledQty:0,avgPrice:null};}};
   let n=r.startsWith('@/')?'src/'+r.slice(2):r.startsWith('.')?path.posix.join(path.posix.dirname(f),r):null;
   if(!n)throw Error('UNEXPECTED_IMPORT '+r+' FROM '+f);
   if(!n.endsWith('.ts')){
    const opts=[n+'.ts',n+'/index.ts'];n=opts.find(p=>{try{source(p);return true}catch{return false}});
    if(!n)throw Error('UNRESOLVED '+r+' FROM '+f);
   }
   const exp=load(n);
   if(r==='@/lib/engine/manualPlan')return {...exp,buildManualPlan:input=>{trace.push('buildManualPlan');plans.push(input);return exp.buildManualPlan(input)}};
   if(r==='@/lib/engine/operatingMode')return {...exp,gateOrder:(...args)=>{modeInputs.push(args);return exp.gateOrder(...args)}};
   if(r==='@/lib/engine/preTradeChecklist')return {...exp,runChecklist:(...args)=>{const result=exp.runChecklist(...args);checks.push({input:args,result});return result}};
   if(r==='@/lib/safety')return {...exp,validatePreOrder:async input=>{safetyInputs.push(input);return exp.validatePreOrder(input)}};
   return exp;
  }
  const fakeConsole={log(){},warn(){},error(){}};
  const fakeProcess={env:{TRADINGVIEW_WEBHOOK_SECRET:scenario.noSecret?'':'FAKE_GLOBAL_SECRET',NEXT_PUBLIC_APP_MODE:'TESTNET',NODE_ENV:'test'}};
  const fakeMath=Object.create(Math);fakeMath.random=()=>0.5;
  new Function('require','module','exports','process','console','Math','fetch',js)(req,m,m.exports,fakeProcess,fakeConsole,fakeMath,async()=>{throw Error('REAL_NETWORK_FORBIDDEN')});
  return m.exports;
 }
 const route=load('src/app/api/webhook/tradingview/route.ts');
 if(scenario.globalKill)load('src/lib/safety/index.ts').activateKillSwitch('fixture','fixture-admin');
 const body={code:'FAKE_GLOBAL_SECRET',secret:'FAKE_USER_SECRET',userId:'fixture-user',connectionId:'fixture-connection',exchange:'binance',symbol:'BTCUSDT',side:'buy',quantity:0.0016,price:100000,leverage:2,stopPrice:90000,stopLoss:90000,mode:'testnet',id:'fixture-'+(++id),...scenario.body};
 const request={ip:'fixture-ip',json:async()=>{if(scenario.badJson)throw Error('fixture-invalid-json');return body}};
 return {async run(){let first=await route.POST(request);let repeated=scenario.repeat?await route.POST(request):null;return {first,repeated,plans,quantized,attempts:attempts.map(p=>({mode:p.mode,quantity:p.plan.quantity,side:p.plan.side,reduceOnly:p.reduceOnly,clientOrderId:p.clientOrderId})),modeInputs,safetyInputs,checks,trace,notices};}};
}
const cases=[];
for(const q of [0.0004,0.0006,0.001,0.0015,0.0016,0.0025,0.0036,0.01])for(const exit of [false,true])cases.push({id:'qty-'+q+'-'+(exit?'exit':'entry'),kind:'quantity',body:{quantity:q,...(exit?{reduceOnly:true,side:'sell',orderType:'closeLong'}:{})},expectedPlan:q,expectedQuant:q<0.001?null:Math.floor(q*1000)/1000});
for(const q of ['0.0016','1.6e-3',' 0.0016 '])cases.push({id:'decimal-string-'+JSON.stringify(q),kind:'quantity',body:{quantity:q},expectedPlan:0.0016,expectedQuant:0.001});
cases.push({id:'amount-derived-small-price',kind:'quantity',liquidationPrice:500,body:{quantity:undefined,amount:1.6,price:1000,stopPrice:900,stopLoss:900},expectedPlan:0.0016,expectedQuant:0.001});
cases.push({id:'amount-derived-high-price',kind:'quantity',body:{quantity:undefined,amount:160},expectedPlan:0.0016,expectedQuant:0.001});
for(const [id,body]of [
 ['quote-string',{quantity:undefined,amount:'160',price:'100000'}],
 ['quote-exponent',{quantity:undefined,amount:'1.6e2',price:'1e5'}],
 ['quantity-precedes-amount',{quantity:0.0016,amount:1e8}],
 ['zero-quantity-fallback',{quantity:0,amount:160}],
])cases.push({id,kind:'quantity',body,expectedPlan:0.0016,expectedQuant:0.001});
cases.push({id:'quote-exit',kind:'quantity',body:{quantity:undefined,amount:160,reduceOnly:true,side:'sell',orderType:'closeLong'},expectedPlan:0.0016,expectedQuant:0.001});
for(const [id,body]of [
 ['quote-hex',{quantity:undefined,amount:'0x1',price:1000}],
 ['quote-array',{quantity:undefined,amount:[1.6],price:1000}],
 ['quote-true',{quantity:undefined,amount:true,price:1000}],
 ['quote-price-array',{quantity:undefined,amount:1.6,price:[1000]}],
 ['quote-price-hex',{quantity:undefined,amount:1.6,price:'0x3e8'}],
 ['quote-no-price',{quantity:undefined,amount:160,price:0}],
 ['quote-empty',{quantity:undefined,amount:'',price:1000}],
])cases.push({id,kind:'invalid-shape',liquidationPrice:500,body});
cases.push({id:'quote-position-limit',kind:'quote-limit',body:{quantity:undefined,amount:5001000}});
for(const [id,config]of Object.entries({
 'bad-code':{body:{code:'BAD'}},'bad-json':{badJson:true},'global-kill':{globalKill:true},'global-secret-absent':{noSecret:true},'user-auth-fail':{authFail:true},'owner-mismatch':{wrongOwner:true},'no-connection':{noConnection:true},'withdrawal':{withdrawal:true},'kill-active-entry':{killActive:true},'kill-unknown-entry':{killUnknown:true},'auto-gate-block':{autoGateBlock:true},'persistent-duplicate':{duplicateClaim:true},'no-stop':{body:{stopPrice:null}},'bad-stop-side':{body:{stopPrice:110000}},'zero-margin':{noMargin:true},'unreachable':{unreachable:true},'unresolved':{unresolved:true},'no-clock':{noClock:true},'no-price':{noPrice:true,body:{price:0}},'filters-unknown-entry':{filtersUnknown:true},'unsupported-exchange':{exchange:'unknown'},'invalid-qty':{body:{quantity:'x'}},'zero-qty':{body:{quantity:0}},'negative-qty':{body:{quantity:-1}}
}))cases.push({id,kind:'guard',...config});
cases.push({id:'duplicate-repeat',kind:'repeat',repeat:true});
for(const [id,config]of Object.entries({'kill-active-exit':{killActive:true},'kill-unknown-exit':{killUnknown:true},'filters-unknown-exit':{filtersUnknown:true}}))cases.push({id,kind:'exit-control',body:{reduceOnly:true,side:'sell',orderType:'closeLong'},...config});
for(const [id,q]of [['hex','0x1'],['array',[0.0016]],['nested-array',[[0.0016]]],['true',true]])cases.push({id:'coercion-'+id,kind:'invalid-shape',body:{quantity:q}});

for(const c of cases)test('TradingView POST: '+c.id,async()=>{
 const actual=await fixture('candidate',c).run(),q=actual.quantized.at(-1);
 if(c.kind==='quantity'){
  assert.equal(Number(actual.safetyInputs[0].quantity),c.expectedPlan,'safety and plan use the same base quantity');
  assert.equal(actual.plans.length,1,'one plan');
  assert.equal(actual.plans[0].quantity,c.expectedPlan,'unrounded requested quantity');
  assert.equal(actual.attempts.length,1,'one synthetic execution boundary');
  assert.equal(q.ok?q.quantity:null,c.expectedQuant,'canonical quantizer output');
 }
 if(c.kind==='guard')assert(actual.attempts.length===0||(c.id==='filters-unknown-entry'&&actual.attempts.length===1&&q.ok===false),'guard must block execution');
 if(c.kind==='invalid-shape')assert.equal(actual.attempts.length,0,'nondecimal scalar/structured quantity must not execute');
 if(c.kind==='repeat'){
  assert.equal(actual.attempts.length,1);
  assert.equal(actual.repeated.body.blocked,true);
 }
 if(c.kind==='exit-control'){
  assert.equal(actual.attempts.length,1);
  assert.equal(q.ok,true);
 }
 if(c.kind==='quote-limit'){
  assert.equal(actual.attempts.length,0);
  assert.equal(actual.first.body.blocked,true);
  assert(actual.first.body.reasons.some(s=>s.includes('5,001,000')));
 }
 for(const input of actual.attempts)assert.equal(input.mode,'TESTNET');
 for(const notice of actual.notices)assert(!JSON.stringify(notice).match(/REAL_NETWORK_FORBIDDEN|UNEXPECTED_IMPORT|UNRESOLVED|UNEXPECTED_CLEANUP/),'unexpected fixture boundary must fail the test');
});
