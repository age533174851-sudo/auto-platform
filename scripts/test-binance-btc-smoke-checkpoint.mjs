// Persisted crash snapshots and signed fixture GETs. No account, database or
// order mutation: lease expiry permits evidence inspection only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {existsSync} from 'node:fs';
import {createHmac} from 'node:crypto';
registerHooks({resolve(s,c,next){if(s.startsWith('.')&&c.parentURL){const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return next(u.href,c);}return next(s,c);}});
const {btcSmokeCheckpointPlan:plan,btcSmokeCheckpointStillCurrent:current,btcSmokeEntryIntentOf:entryIntentOf}=await import('../src/lib/smoke/binanceBtcSmokeCheckpoint.ts');
const {createBinanceBtcSmokeReadback}=await import('../src/lib/exchanges/binanceFutures.ts');
const client='smo-abcdef5678BTCUSDE0',entryId='90071992547409931',exitId='90071992547409940',algoId='90071992547409930';
const iso=n=>new Date(n).toISOString();
const scope=()=>({mode:'TESTNET',isTestnetRaw:true,symbol:'BTCUSDT',userId:'fixture-user',connectionId:'fixture-testnet',runId:'abcdef5678-0000-0000-0000-000000000001',entryClientOrderId:client,entrySide:'BUY',expectedQuantity:'0.002',startedAtMs:100000,observedAtMs:500000});
function row(state='ENTERING'){
 const s=scope(),spec={clientAlgoId:'smo-abcdef5678BTCUSDS0',kind:'STOP_MARKET',closeSide:'SELL',trigger:61000};
 return {id:s.runId,user_id:s.userId,connection_id:s.connectionId,mode:'TESTNET',symbol:'BTCUSDT',side:'LONG',state,client_order_id:client,entry_order_id:entryId,entry_qty:'0.002',created_at:iso(100000),updated_at:iso(200000),settle_claimed_at:state==='CLOSING'?iso(200000):null,closed_at:null,steps:{_binanceBtcAlgo:{stopSpec:spec,stop:{...spec,algoId}}}};
}
const A={kind:'ALGO_EXIT',algoId,purpose:'STOP_LOSS'},X={kind:'EXIT',orderId:exitId,clientOrderId:'smo-abcdef5678BTCUSDX0'};
for(const state of ['ENTERING','CLOSING'])test('persisted '+state+' is inspected only and never converted to HOLDING/PASS',()=>{const r=row(state),before=structuredClone(r),p=plan(scope(),r);assert.equal(p.code,'INSPECT_ONLY');assert.equal(p.state,state);assert.equal(p.entry.orderId,entryId);assert.equal(p.exit,null);assert.deepEqual(r,before);assert.equal(current(p,JSON.parse(JSON.stringify(r))),true);});
const invalid=[['foreign run',r=>r.id+='other'],['foreign user',r=>r.user_id='other'],['foreign account',r=>r.connection_id='other'],['LIVE',r=>r.mode='LIVE'],['PAPER',r=>r.mode='PAPER'],['ETH',r=>r.symbol='ETHUSDT'],['wrong side',r=>r.side='SHORT'],['foreign client',r=>r.client_order_id='manual'],['closed',r=>r.closed_at=iso(400000)],['PASS',r=>r.state='PASS'],['HOLDING',r=>r.state='HOLDING'],['missing marker',r=>r.steps={}],['malformed steps',r=>r.steps=[]],['marker array',r=>r.steps._binanceBtcAlgo=[]],['rounded int64',r=>r.entry_order_id=Number(entryId)],['empty order ID',r=>r.entry_order_id=''],['missing update',r=>delete r.updated_at],['future update',r=>r.updated_at=iso(600000)],['update before creation',r=>r.updated_at=iso(1)],['row before scope',r=>r.created_at=iso(99999)]];
for(const [name,change]of invalid)test('checkpoint rejected before I/O: '+name,()=>{const r=row();change(r);assert.equal(plan(scope(),r).code,'CHECKPOINT_UNCONFIRMED');});
for(const claim of [null,'',iso(600000),iso(1),'not-a-time'])test('CLOSING missing/bad claim is unconfirmed: '+claim,()=>{const r=row('CLOSING');r.settle_claimed_at=claim;assert.equal(plan(scope(),r,A).code,'CHECKPOINT_UNCONFIRMED');});
for(const age of [119999,120000])test('lease boundary stays active at '+age+' ms',()=>{const s={...scope(),observedAtMs:200000+age};assert.equal(plan(s,row('CLOSING'),A).code,'LEASE_ACTIVE');});
test('strictly older lease may be inspected',()=>assert.equal(plan({...scope(),observedAtMs:320001},row('CLOSING'),A).code,'INSPECT_ONLY'));
test('new protection checkpoint keeps old claim active',()=>{const r=row('CLOSING');r.updated_at=iso(450000);assert.equal(plan(scope(),r,A).code,'LEASE_ACTIVE');});
test('ENTERING with a fresh recovery claim also remains active',()=>{const r=row();r.settle_claimed_at=iso(490000);assert.equal(plan(scope(),r).code,'LEASE_ACTIVE');});
test('malformed ENTERING recovery claim is not assumed absent',()=>{const r=row();r.settle_claimed_at='';assert.equal(plan(scope(),r).code,'CHECKPOINT_UNCONFIRMED');});
for(const [field,value]of [['userId','  '],['connectionId','  '],['runId',{toString:()=>scope().runId}]])test('noncanonical scope blocked: '+field,()=>{const s={...scope(),[field]:value};assert.equal(plan(s,row()).code,'CHECKPOINT_UNCONFIRMED');});
test('JSON object run ID with null toString is rejected without coercion or exception',()=>{assert.equal(plan({...scope(),runId:JSON.parse('{"toString":null}')},row()).code,'CHECKPOINT_UNCONFIRMED');});
test('lost entry ACK uses its persisted exact client and known quantity',()=>{const r=row();r.entry_order_id=null;assert.deepEqual(plan(scope(),r).entry,{kind:'ENTRY'});});
test('ENTERING cannot be interpreted as a close instruction',()=>assert.equal(plan(scope(),row(),A).code,'EXIT_INTENT_UNCONFIRMED'));
test('ordinary exit needs a persisted close intent, even with flatness/ACK flags',()=>{const r=row('CLOSING');r.steps.POSITION_ZERO={state:'PASS'};r.steps.CLOSE={state:'PASS'};assert.equal(plan(scope(),r,X).code,'EXIT_INTENT_UNCONFIRMED');});
test('stored ordinary exit intent authorizes inspection but no resend',()=>{const r=row('CLOSING');r.steps._btcSmokeCloseIntent={...closeIntent(),orderId:exitId};assert.deepEqual(plan(scope(),r,X).exit,X);});
test('lost ordinary exit ACK uses only persisted client intent',()=>{const r=row('CLOSING');r.steps._btcSmokeCloseIntent=closeIntent();assert.deepEqual(plan(scope(),r,{kind:'EXIT',clientOrderId:X.clientOrderId}).exit,{kind:'EXIT',clientOrderId:X.clientOrderId});});
for(const value of ['foreign',Number(exitId),''])test('malformed stored close ID is unconfirmed: '+value,()=>{const r=row('CLOSING');r.steps._btcSmokeCloseIntent={...closeIntent(),orderId:value};assert.equal(plan(scope(),r,{...X,orderId:null}).code,'EXIT_INTENT_UNCONFIRMED');});
for(const [name,change]of [['foreign client',r=>r.steps._binanceBtcAlgo.stopSpec.clientAlgoId='other'],['wrong kind',r=>r.steps._binanceBtcAlgo.stopSpec.kind='LIMIT'],['wrong side',r=>r.steps._binanceBtcAlgo.stopSpec.closeSide='BUY'],['unknown trigger',r=>r.steps._binanceBtcAlgo.stopSpec.trigger=NaN],['foreign ref',r=>r.steps._binanceBtcAlgo.stop.algoId='77'],['ref ownership mismatch',r=>r.steps._binanceBtcAlgo.stop.clientAlgoId='other']])test('Algo checkpoint cannot redirect inspection: '+name,()=>{const r=row('CLOSING');change(r);assert.equal(plan(scope(),r,A).code,'EXIT_INTENT_UNCONFIRMED');});
test('lost Algo ACK is inspectable only from persisted exact protection spec',()=>{const r=row('CLOSING');r.steps._binanceBtcAlgo.stop=null;assert.deepEqual(plan(scope(),r,{...A,algoId:null}).exit,{kind:'ALGO_EXIT',purpose:'STOP_LOSS'});});
for(const [name,change]of [['state',r=>r.state='PASS'],['claim',r=>r.settle_claimed_at=iso(490000)],['update',r=>r.updated_at=iso(490000)],['owner',r=>r.user_id='other'],['order',r=>r.entry_order_id='88'],['quantity',r=>r.entry_qty='0.001'],['protection',r=>r.steps._binanceBtcAlgo.stop=null],['close intent',r=>r.steps._btcSmokeCloseIntent={clientOrderId:'new'}]])test('snapshot recheck invalidates changed '+name,()=>{const r=row('CLOSING'),p=plan(scope(),r,A);change(r);assert.equal(current(p,r),false);});
async function signed(t,r=row('CLOSING'),exit=A,options={}){
 const old=globalThis.fetch,calls=[];t.after(()=>{globalThis.fetch=old;});
 globalThis.fetch=async(address,init)=>{
  const u=new URL(address);assert.equal(u.origin,'https://demo-fapi.binance.com');assert.equal(init.method,'GET');assert.equal(init.body,undefined);assert.equal(init.headers['X-MBX-APIKEY'],'fixture-key');const sig=u.searchParams.get('signature');u.searchParams.delete('signature');assert.equal(sig,createHmac('sha256','fixture-secret').update(u.searchParams.toString()).digest('hex'));calls.push({path:u.pathname,params:Object.fromEntries(u.searchParams)});
  options.onRead?.(calls.length,r);if(options.failAt===calls.length)return Response.json({code:-2015},{status:403});
  let data;
  if(u.pathname==='/fapi/v1/algoOrder')data={algoId,clientAlgoId:'smo-abcdef5678BTCUSDS0',algoType:'CONDITIONAL',orderType:'STOP_MARKET',symbol:'BTCUSDT',side:'SELL',positionSide:'BOTH',closePosition:true,triggerTime:300000,actualOrderId:exitId};
  else if(u.pathname==='/fapi/v1/order'){const x=u.searchParams.get('orderId')===exitId||u.searchParams.get('origClientOrderId')===X.clientOrderId;data={orderId:x?exitId:entryId,clientOrderId:x?X.clientOrderId:client,symbol:'BTCUSDT',side:x?'SELL':'BUY',positionSide:'BOTH',reduceOnly:x,status:options.partial&&x?'PARTIALLY_FILLED':'FILLED',executedQty:options.partial&&x?'0.001':'0.002',time:x?300000:100200,updateTime:x?300500:100500};}
  else if(u.pathname==='/fapi/v1/userTrades'){const x=u.searchParams.get('orderId')===exitId;data=options.empty?[]:[{id:x?'90071992547409942':'90071992547409941',orderId:x?exitId:entryId,symbol:'BTCUSDT',side:x?'SELL':'BUY',positionSide:'BOTH',buyer:!x,qty:options.partial&&x?'0.001':'0.002',price:'62000',time:x?300200:100300}];}
  else assert.fail('mutation or unexpected path '+u.pathname);
  return Response.json(data);
 };
 const api=await createBinanceBtcSmokeReadback('fixture-key','fixture-secret',scope());let rechecks=0;
 const result=await api.interrupted(r,async()=>{rechecks++;if(options.recheckFails)throw Error('fixture-secret');return options.latest??JSON.parse(JSON.stringify(r));},exit);
 return{result,calls,rechecks};
}
test('restart reads real signed fixture entry/Algo exit receipts in five GETs without state transition',async t=>{const r=row('CLOSING'),before=JSON.stringify(r),x=await signed(t,JSON.parse(before));assert.equal(x.result.code,'RECONCILE_ONLY');assert.equal(x.result.roundTrip.state,'VERIFIED');assert.equal(x.result.recoveryComplete,false);assert.equal(x.result.positionAndBooksConfirmed,false);assert.equal(x.result.requests,5);assert.equal(x.calls.length,5);assert.equal(x.rechecks,1);assert.equal(JSON.stringify(r),before);});
test('ENTERING restart reads only entry and does not invent a close',async t=>{const x=await signed(t,row(),null);assert.equal(x.result.entry.state,'VERIFIED');assert.equal(x.result.roundTrip,undefined);assert.equal(x.calls.length,2);assert.equal(x.result.recoveryComplete,false);});
test('CLOSING with no durable exit intent reads entry only and reports missing intent',async t=>{const x=await signed(t,row('CLOSING'),null);assert.equal(x.result.missingExitIntent,true);assert.equal(x.result.roundTrip,undefined);assert.equal(x.calls.length,2);});
test('fresh lease causes no venue or row recheck calls',async t=>{const r=row('CLOSING');r.settle_claimed_at=r.updated_at=iso(490000);const x=await signed(t,r);assert.equal(x.result.code,'LEASE_ACTIVE');assert.equal(x.calls.length,0);assert.equal(x.rechecks,0);});
test('ordinary close without saved intent causes no GET at all',async t=>{const x=await signed(t,row('CLOSING'),X);assert.equal(x.result.code,'EXIT_INTENT_UNCONFIRMED');assert.equal(x.calls.length,0);});
test('row changed while awaiting read discards complete receipts',async t=>{const r=row('CLOSING'),x=await signed(t,r,A,{onRead(n,r){if(n===1)r.settle_claimed_at=iso(490000);}});assert.equal(x.result.code,'CHECKPOINT_CHANGED');assert.equal(x.result.roundTrip,undefined);assert.equal(x.calls.length,5);});
test('failed final row read does not expose complete proof or vendor secrets',async t=>{const x=await signed(t,row('CLOSING'),A,{recheckFails:true});assert.equal(x.result.code,'CHECKPOINT_RECHECK_UNAVAILABLE');assert.equal(x.result.roundTrip,undefined);assert.equal(JSON.stringify(x.result).includes('fixture-secret'),false);});
test('partial exit survives restart as PARTIAL and never recoveryComplete',async t=>{const x=await signed(t,row('CLOSING'),A,{partial:true});assert.equal(x.result.roundTrip.state,'PARTIAL');assert.equal(x.result.exit.quantity,'0.001');assert.equal(x.result.recoveryComplete,false);});
test('missing entry receipts stops exit lookup',async t=>{const x=await signed(t,row('CLOSING'),A,{empty:true});assert.equal(x.result.entry.state,'UNVERIFIED');assert.equal(x.result.roundTrip,undefined);assert.equal(x.calls.length,2);});
test('403 read remains unconfirmed and never replays entry or close',async t=>{const x=await signed(t,row('CLOSING'),A,{failAt:1});assert.equal(x.result.entry.state,'UNVERIFIED');assert.equal(x.calls.length,1);assert.equal(x.result.recoveryComplete,false);});
test('snapshot after process restart yields identical inspection results',async t=>{const r=row('CLOSING'),a=await signed(t,JSON.parse(JSON.stringify(r))),b=await signed(t,JSON.parse(JSON.stringify(r)));assert.deepEqual(a.result,b.result);assert.equal(a.calls.length+b.calls.length,10);assert.equal(a.calls.every(c=>!c.path.includes('openOrders')),true);});
test('missing row recheck capability blocks every venue request',async()=>{const old=globalThis.fetch;globalThis.fetch=()=>assert.fail('no transport');try{const api=await createBinanceBtcSmokeReadback('fixture-key','fixture-secret',scope());const r=await api.interrupted(row(),null);assert.deepEqual(r,{code:'CHECKPOINT_RECHECK_UNAVAILABLE',requests:0});}finally{globalThis.fetch=old;}});

// A caller-provided scope must not replace the persisted submission window or
// turn a smaller fill into a full receipt for a larger/unknown saved quantity.
for(const state of ['ENTERING','CLOSING']) {
 for(const quantity of ['0.004','0.001','0.002000001',0.002,'0',null,''])
  test('persisted '+state+' quantity cannot be replaced by scope: '+quantity,()=>{
   const r=row(state);r.entry_qty=quantity;assert.equal(plan(scope(),r).code,'CHECKPOINT_UNCONFIRMED');
  });
 test('persisted '+state+' equivalent decimal quantity remains inspectable',()=>{
  const r=row(state);r.entry_qty='0.00200000';assert.equal(plan(scope(),r).code,'INSPECT_ONLY');
 });
 test('persisted '+state+' time cannot be widened by scope',()=>{
  const r=row(state);r.created_at=iso(100100);assert.equal(plan(scope(),r).code,'CHECKPOINT_UNCONFIRMED');
 });
}
test('quantity mismatch stops signed restart reads before transport',async t=>{
 const r=row('CLOSING');r.entry_qty='0.004';const x=await signed(t,r);
 assert.deepEqual(x.result,{code:'CHECKPOINT_UNCONFIRMED',requests:0});assert.equal(x.calls.length,0);assert.equal(x.rechecks,0);
});
test('unknown quantity after lost ACK does not manufacture a receipt',async t=>{
 const r=row();r.entry_order_id=null;r.entry_qty=null;const x=await signed(t,r,null);
 assert.deepEqual(x.result,{code:'CHECKPOINT_UNCONFIRMED',requests:0});assert.equal(x.calls.length,0);
});
test('widened time window stops signed restart reads before transport',async t=>{
 const r=row('CLOSING');r.created_at=iso(100100);const x=await signed(t,r);
 assert.deepEqual(x.result,{code:'CHECKPOINT_UNCONFIRMED',requests:0});assert.equal(x.calls.length,0);
});

function submittedIntent(r){return{id:'dd000000-0000-4000-8000-000000000001',user_id:r.user_id,connection_id:r.connection_id,
  signal_id:'smoke-test:'+r.id,exchange:'binance',mode:'TESTNET',symbol:'BTCUSDT',side:'BUY',order_type:'MARKET',reduce_only:false,
  client_order_id:client,quantity:'0.002',status:'SENT',exchange_order_id:null,attempt_count:1,
  created_at:iso(110000),sent_at:iso(120000),updated_at:iso(200000)};}
function lostEntering(){return{...row('ENTERING'),client_order_id:null,entry_order_id:null,entry_qty:null,steps:{PREFLIGHT:{state:'PASS'}}};}
const submittedScope=(r,i)=>entryIntentOf(r,i,scope().observedAtMs).scope;
test('submitted intent fills only read scope, without inventing smoke fill or protection',()=>{
  const r=lostEntering(),before=structuredClone(r),i=submittedIntent(r),p=plan(submittedScope(r,i),r,undefined,i);
  assert.equal(p.code,'INSPECT_ONLY');assert.deepEqual(p.entry,{kind:'ENTRY'});assert.equal(current(p,r,i),true);
  assert.deepEqual(r,before);assert.equal(r.entry_qty,null);assert.equal(r.steps._binanceBtcAlgo,undefined);
  assert.equal(submittedScope(r,i).startedAtMs,120000);
});
test('smaller receipt scope cannot replace persisted submitted quantity',()=>{
  const r=lostEntering(),i={...submittedIntent(r),quantity:'0.004'},validScope=submittedScope(r,i);assert.equal(plan(validScope,r,undefined,i).code,'INSPECT_ONLY');assert.equal(plan({...validScope,expectedQuantity:'0.002'},r,undefined,i).code,'CHECKPOINT_UNCONFIRMED');
  const valid=entryIntentOf(r,i,scope().observedAtMs);assert.equal(valid.scope.expectedQuantity,'0.004');
});
for(const age of [120000,120001])test('submitted intent lease boundary '+age,()=>{
  const r=lostEntering(),i={...submittedIntent(r),updated_at:iso(scope().observedAtMs-age)};
  assert.equal(plan(submittedScope(r,i),r,undefined,i).code,age===120000?'LEASE_ACTIVE':'INSPECT_ONLY');
});
for(const [field,value]of [['quantity','0.003'],['status','FILLED'],['client_order_id','other'],['user_id','foreign'],['connection_id','foreign'],['signal_id','foreign'],['sent_at',iso(120001)],['updated_at',iso(200001)]])test('submitted intent snapshot changed '+field+' invalidates proof',()=>{
  const r=lostEntering(),i=submittedIntent(r),p=plan(submittedScope(r,i),r,undefined,i);assert.equal(p.code,'INSPECT_ONLY');
  assert.equal(current(p,r,{...i,[field]:value}),false);
});
test('submitted intent missing on second read cannot confirm scope',()=>{
  const r=lostEntering(),i=submittedIntent(r),p=plan(submittedScope(r,i),r,undefined,i);assert.equal(current(p,r,null),false);
});
test('dispatch sent_at is tracked even when updated_at is still the insertion time',()=>{
  const r=lostEntering(),i={...submittedIntent(r),updated_at:iso(110000)};
  assert.equal(plan(submittedScope(r,i),r,undefined,i).code,'INSPECT_ONLY');
});
test('fresh dispatch sent_at keeps an old ledger update active',()=>{
  const r=lostEntering(),i={...submittedIntent(r),sent_at:iso(499000)};
  assert.equal(plan(submittedScope(r,i),r,undefined,i).code,'LEASE_ACTIVE');
});

// The current journal writer persists a full v1 close intent. A matching
// client ID alone must not turn contradictory or incomplete JSON into proof.
function closeIntent(){return{version:1,clientOrderId:X.clientOrderId,quantity:'0.002',side:'SELL',symbol:'BTCUSDT',reduceOnly:true,recordedAt:iso(250000),phase:'SUBMISSION_UNCONFIRMED'};}
for(const [name,intent] of [
 ['client ID only',{clientOrderId:X.clientOrderId}],
 ['different close quantity',{...closeIntent(),quantity:'0.004'}],
 ['not reduce-only',{...closeIntent(),reduceOnly:false}],
 ['future recorded intent',{...closeIntent(),recordedAt:iso(600000)}],
])test('incomplete or contradictory persisted close intent cannot authorize reads: '+name,()=>{
 const r=row('CLOSING');r.steps._btcSmokeCloseIntent=intent;
 assert.equal(plan(scope(),r,{kind:'EXIT',clientOrderId:X.clientOrderId}).code,'EXIT_INTENT_UNCONFIRMED');
});

// PostgreSQL timestamps can change within a JS millisecond. Such a checkpoint
// cannot reuse receipts obtained before that write, even with identical fields.
for (const field of ['created_at','updated_at','settle_claimed_at','hold_until']) {
 test('microsecond checkpoint change invalidates '+field,()=>{
  const r=row('CLOSING');r[field]=iso(field==='created_at'?100000:200000).replace('.000Z','.000001Z');
  const p=plan(scope(),r,A);assert.equal(p.code,'INSPECT_ONLY');
  assert.equal(current(p,structuredClone(r)),true);
  r[field]=r[field].replace('.000001Z','.000002Z');
  assert.equal(current(p,r),false);
 });
}
for (const state of ['ENTERING','CLOSING']) test('unchanged PostgreSQL microseconds remain current: '+state,()=>{
 const r=row(state);r.updated_at='1970-01-01T00:03:20.123456+00:00';
 const p=plan(scope(),r);assert.equal(p.code,'INSPECT_ONLY');
 assert.equal(current(p,JSON.parse(JSON.stringify(r))),true);
});
test('microsecond write during signed fixture reads discards complete receipts',async t=>{
 const r=row('CLOSING');r.updated_at='1970-01-01T00:03:20.000001+00:00';
 const x=await signed(t,r,A,{onRead(n,r){if(n===1)r.updated_at='1970-01-01T00:03:20.000002+00:00';}});
 assert.equal(x.result.code,'CHECKPOINT_CHANGED');assert.equal(x.result.roundTrip,undefined);
 assert.equal(x.calls.length,5);assert.equal(x.rechecks,1);
 assert.equal(x.calls.every(c=>c.path.startsWith('/fapi/v1/')),true);
});

// PostgREST readback normalizes ISO Z to +00:00 and fractional widths. This
// formatting change is not a different persisted claim or intent write.
for (const field of ['created_at','updated_at','settle_claimed_at','hold_until']) {
 for (const style of ['UTC offset','nonzero offset','fraction width']) {
  test('same precise timestamp remains current: '+field+' / '+style,()=>{
   const r=row('CLOSING'),base=field==='created_at'?100000:200000;
   r[field]=iso(base).replace('.000Z',style==='fraction width'?'.100Z':'.000001Z');
   const s={...scope(),startedAtMs:Date.parse(r.created_at)};
   const p=plan(s,r,A);assert.equal(p.code,'INSPECT_ONLY');
   r[field]=style==='fraction width'?iso(base).replace('.000Z','.100000+00:00')
    :iso(base+(style==='nonzero offset'?3600000:0)).replace('.000Z',style==='nonzero offset'?'.000001+01:00':'.000001+00:00');
   assert.equal(current(p,r),true);
  });
 }
}
