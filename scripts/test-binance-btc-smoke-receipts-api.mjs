// Actual GET handler with isolated dependency faults. Full production Next ->
// owner auth -> SDK -> PG -> signed fixture reads is exercised by the probe.
import test from 'node:test';import assert from 'node:assert/strict';
import{createRequire,Module}from'node:module';import{readFileSync}from'node:fs';import{resolve}from'node:path';
const root=resolve(import.meta.dirname,'..'),require=createRequire(import.meta.url),ts=require('typescript');
const original=Module._resolveFilename;Module._resolveFilename=function(s,...rest){return original.call(this,s.startsWith('@/')?resolve(root,'src',s.slice(2)):s,...rest)};
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f}).outputText,f);
const uid='aa000000-0000-4000-8000-000000000001',cid='cc000000-0000-4000-8000-000000000001',id='abcdef56-7800-4000-8000-000000000001',client='smo-abcdef5678BTCUSDE0';
let config,calls;function reset(){config={createdAt:Date.now()-10000};calls={auth:[],queries:[],creds:[],reads:[]};}
function row(){const spec={clientAlgoId:'smo-abcdef5678BTCUSDS0',kind:'STOP_MARKET',closeSide:'SELL',trigger:61000};return{id,user_id:uid,connection_id:cid,symbol:'BTCUSDT',side:'LONG',mode:'TESTNET',state:'UNKNOWN',client_order_id:client,entry_order_id:'90071992547409931',entry_qty:'0.002',created_at:new Date(config.createdAt).toISOString(),steps:{FILL:{state:'FAIL'},_binanceBtcAlgo:{stopSpec:spec,stop:{...spec,algoId:'90071992547409930'}}}};}
const db={from(table){assert.ok(['smoke_tests','exchange_connections','live_orders'].includes(table));const q={table,filters:[]};calls.queries.push(q);return{select(s){q.select=s;return this},eq(k,v){q.filters.push([k,v]);return this},limit(){return this},then(a,b){return this.maybeSingle().then(a,b)},async maybeSingle(){if(table==='live_orders')return{data:calls.reads.length&&config.changedIntentRows?config.changedIntentRows:config.intentRows??[],error:config.intentError?{message:'fixture-secret'}:null};if(table==='exchange_connections')return{data:config.connectionMissing?null:{id:cid,user_id:uid,exchange_id:'binance',is_testnet:true},error:null};if(config.dbThrow)throw Error('fixture-secret');return{data:config.missing?null:{...row(),...config.row,...(calls.reads.length&&config.changedRow?config.changedRow:{})},error:config.dbError?{message:'fixture-secret'}:null}}}}};
const stub=(p,exports)=>{const f=require.resolve(p);require.cache[f]={id:f,filename:f,loaded:true,exports};};
stub(root+'/src/lib/supabase/admin.ts',{async resolveUserId(...args){calls.auth.push(args);if(config.authThrow)throw Error('fixture-secret');return args[0]==='Bearer fixture-owner'?uid:null},getSupabaseAdmin(){return config.noDb?null:db}});
stub(root+'/src/lib/exchanges/loadCreds.ts',{async loadBinanceCreds(...args){calls.creds.push(args);return{ok:true,exchange:'binance',isTestnetRaw:true,testnet:true,key:'fixture-key',secret:'fixture-secret',...config.creds}}});
stub(root+'/src/lib/exchanges/binanceFutures.ts',{async createBinanceBtcSmokeReadback(key,secret,scope){assert.equal(key,'fixture-key');assert.equal(secret,'fixture-secret');if(config.noReader)return null;return{async interrupted(checkpoint,readCurrent,exit){calls.reads.push({kind:'interrupted',checkpoint,exit,scope});assert.equal(typeof readCurrent,'function');await readCurrent();if(config.checkpointThrow)throw Error('fixture-secret');if(config.checkpointCode)return{code:config.checkpointCode,requests:2};const evidence={state:config.receiptState??'VERIFIED'};return{code:'RECONCILE_ONLY',state:checkpoint.state,entry:evidence,...(exit?{exit:evidence,roundTrip:evidence}:{}),requests:exit?4:2,missingExitIntent:checkpoint.state==='CLOSING'&&!exit,positionAndBooksConfirmed:false,recoveryComplete:false}},async inspect(t){calls.reads.push({kind:'entry',target:t,scope});if(config.readThrow)throw Error('fixture-secret');return{evidence:{state:config.receiptState??'VERIFIED',quantity:config.receiptState==='PARTIAL'?'0.001':undefined},requests:2}},async roundTrip(e,x){calls.reads.push({kind:'roundTrip',entry:e,exit:x,scope});return{evidence:{state:config.receiptState??'VERIFIED'},requests:x.kind==='ALGO_EXIT'?5:4}}}}});
const{GET}=require(process.env.SMOKE_RECEIPTS_ROUTE_MODULE_PATH||root+'/src/app/api/autotrade/smoke-test/receipts/route.ts');const{NextRequest}=require('next/server');
async function request(search='?testId='+id,auth='Bearer fixture-owner',headers={}){const r=await GET(new NextRequest('http://local/api/autotrade/smoke-test/receipts'+search,{headers:{...(auth?{authorization:auth}:{}),...headers}}));const body=await r.json();assert.equal(body.mayStartSmoke,false,'every receipt response explicitly denies another smoke');assert.equal(body.recoveryComplete,false,'receipt inspection never completes state recovery');if(r.status>=400){for(const k of ['roundTripComplete','positionAndBooksConfirmed','protectionConfirmed'])assert.equal(body[k],false,'failed inspection cannot confirm '+k)}return{status:r.status,body,headers:r.headers};}
test('signed owner only; private no-store response; exact NUMERIC string scope and no DB writes',async()=>{reset();const r=await request();assert.equal(r.status,200);assert.equal(r.body.code,'ENTRY_RECEIPT_VERIFIED');assert.equal(r.body.roundTripComplete,false);assert.equal(r.body.mayStartSmoke,false);assert.equal(r.body.positionAndBooksConfirmed,false);assert.equal(r.headers.get('cache-control'),'private, no-store');assert.equal(r.headers.get('vary'),'Authorization');assert.deepEqual(calls.auth,[['Bearer fixture-owner',null,null]]);assert.deepEqual(calls.queries[0].filters,[['id',id],['user_id',uid],['mode','TESTNET']]);assert.match(calls.queries[0].select,/entry_qty::text/);assert.equal(calls.creds[0][3].testnetOnly,true);assert.equal(calls.reads[0].scope.expectedQuantity,'0.002');});
test('admin/user/dev headers cannot replace bearer authentication',async()=>{reset();const r=await request('?testId='+id,null,{'x-admin-secret':'fixture-admin','x-user-id':uid,'x-dev-token':'fixture-dev'});assert.equal(r.status,401);assert.equal(calls.queries.length,0);assert.equal(calls.reads.length,0);});
for(const search of ['', '?testId=bad', '?testId='+id+'&mode=LIVE', '?testId='+id+'&orderId=51', '?testId='+id+'&testId='+id, '?testId='+id+'&exit=OTHER'])test('bad/unscoped query blocked before DB: '+search,async()=>{reset();assert.equal((await request(search)).status,400);assert.equal(calls.queries.length,0);});
for(const[name,change,status,code]of [['auth failure',{authThrow:true},503,'AUTH_UNAVAILABLE'],['DB absent',{noDb:true},503,'DATABASE_UNAVAILABLE'],['row not found',{missing:true},404,'NOT_FOUND'],['DB error',{dbError:true},503,'SMOKE_ROW_UNREADABLE'],['DB throw',{dbThrow:true},503,'SMOKE_ROW_UNREADABLE']])test('unavailable is not receipt zero: '+name,async()=>{reset();Object.assign(config,change);const r=await request();assert.equal(r.status,status);assert.equal(r.body.code,code);assert.equal(calls.reads.length,0);assert.equal(JSON.stringify(r.body).includes('fixture-secret'),false);});
for(const[name,value]of [['symbol','ETHUSDT'],['mode','LIVE'],['user_id','foreign'],['connection_id','bad'],['side','BUY'],['entry_qty',null],['entry_qty',.002],['client_order_id','manual'],['entry_order_id','algo:51']])test('unconfirmed stored intent blocks credential/venue reads: '+name,async()=>{reset();config.row={[name]:value};const r=await request();assert.equal(r.status,409);assert.equal(calls.creds.length,0);assert.equal(calls.reads.length,0);});
for(const[name,value]of [['ok',false],['exchange','gate'],['isTestnetRaw',null],['isTestnetRaw','true'],['testnet',false],['key',''],['secret','']])test('unconfirmed raw credentials never reach signer: '+name+String(value),async()=>{reset();config.creds={[name]:value};const r=await request();assert.equal(r.status,409);assert.equal(calls.reads.length,0);});
test('missing close intent is not inferred from UNKNOWN/flat/ACK',async()=>{reset();const r=await request('?testId='+id+'&exit=CLOSE');assert.equal(r.status,409);assert.equal(r.body.code,'EXIT_INTENT_DATA_REQUIRED');assert.equal(calls.creds.length,0);});
test('missing Algo intent is explicit DATA_REQUIRED rather than a guessed namespace',async()=>{reset();config.row={steps:{FILL:{state:'FAIL'}}};const r=await request('?testId='+id+'&exit=STOP_LOSS');assert.equal(r.status,409);assert.equal(r.body.code,'EXIT_INTENT_DATA_REQUIRED');assert.equal(calls.reads.length,0);});
test('stored owned Algo target connects a separate round trip, without smoke authorization',async()=>{reset();const r=await request('?testId='+id+'&exit=STOP_LOSS');assert.equal(r.status,200);assert.equal(r.body.code,'ROUND_TRIP_RECEIPTS_VERIFIED');assert.equal(r.body.roundTripComplete,true);assert.equal(r.body.protectionConfirmed,false);assert.equal(r.body.mayStartSmoke,false);assert.equal(calls.reads[0].exit.algoId,'90071992547409930');assert.equal(r.body.requests,5);});
test('partial evidence stays partial and never complete',async()=>{reset();config.receiptState='PARTIAL';const r=await request();assert.equal(r.body.code,'PARTIAL_RECEIPTS');assert.equal(r.body.evidence.quantity,'0.001');assert.equal(r.body.roundTripComplete,false);});
test('unverified reads return 503, not a synthetic zero fill or PASS',async()=>{reset();config.receiptState='UNVERIFIED';const r=await request();assert.equal(r.status,503);assert.equal(r.body.ok,false);assert.equal(r.body.evidence.quantity,undefined);assert.equal(r.body.mayStartSmoke,false);});
test('provider error details are never returned',async()=>{reset();config.readThrow=true;const r=await request();assert.equal(r.status,503);assert.equal(r.body.code,'RECEIPTS_UNAVAILABLE');assert.equal(JSON.stringify(r.body).includes('fixture-secret'),false);});
test('lost entry ACK uses exact persisted client intent without guessing an order ID',async()=>{reset();config.row={entry_order_id:null};const r=await request();assert.equal(r.status,200);assert.deepEqual(calls.reads[0].target,{kind:'ENTRY'});});
test('changed owned attempt after awaited receipts discards complete proof',async()=>{reset();config.changedRow={entry_order_id:'77'};const r=await request();assert.equal(r.status,409);assert.equal(r.body.code,'READ_SCOPE_CHANGED');assert.equal(r.body.evidence,undefined);});
test('connection no longer matching raw TESTNET owner discards complete proof',async()=>{reset();config.connectionMissing=true;const r=await request();assert.equal(r.status,409);assert.equal(r.body.code,'CONNECTION_SCOPE_CHANGED');assert.equal(r.body.evidence,undefined);});

for (const [field,value] of [['updated_at','2026-12-01T12:00:00Z'],['settle_claimed_at','2026-12-01T12:00:00Z'],['closed_at','2026-12-01T12:00:00Z'],['sl_order_id','51'],['verdict','PASS']]) test('changed persisted '+field+' invalidates readback',async()=>{reset();config.changedRow={[field]:value};const r=await request();assert.equal(r.status,409);assert.equal(r.body.code,'READ_SCOPE_CHANGED');assert.equal(r.body.evidence,undefined);assert.ok(calls.queries[0].select.split(',').includes(field));});

function checkpointRow(state, patch={}) {
  config.createdAt=Date.now()-300000;
  config.row={state,updated_at:new Date(config.createdAt+10000).toISOString(),
    settle_claimed_at:state==='CLOSING'?new Date(config.createdAt+10000).toISOString():null,...patch};
}
for (const state of ['ENTERING','CLOSING']) test('checkpoint API: active '+state+' blocks before credential or signer reads',async()=>{
  reset();checkpointRow(state,{updated_at:new Date(Date.now()-1000).toISOString()});
  const r=await request();assert.equal(r.status,409);assert.equal(r.body.code,'LEASE_ACTIVE');
  assert.equal(calls.creds.length,0);assert.equal(calls.reads.length,0);
});
for (const patch of [{updated_at:null},{closed_at:'2026-12-01T00:00:00Z'},{settle_claimed_at:'bad'}]) test('checkpoint API: invalid persisted checkpoint is blocked '+JSON.stringify(patch),async()=>{
  reset();checkpointRow('CLOSING',patch);const r=await request();assert.equal(r.status,409);
  assert.equal(r.body.code,'CHECKPOINT_UNCONFIRMED');assert.equal(calls.creds.length,0);assert.equal(calls.reads.length,0);
});
test('checkpoint API: stale entry uses interrupted reader and never claims recovery',async()=>{
  reset();checkpointRow('ENTERING');const r=await request();assert.equal(r.status,200);
  assert.equal(r.body.code,'RECONCILE_ONLY');assert.equal(calls.reads[0].kind,'interrupted');
  assert.equal(r.body.checkpoint.state,'ENTERING');assert.equal(r.body.checkpoint.recoveryComplete,false);
  assert.equal(r.body.recoveryComplete,false);assert.equal(r.body.mayStartSmoke,false);assert.equal(r.body.roundTripComplete,false);
});
test('checkpoint API: stale close without exit selection is inspect-only',async()=>{
  reset();checkpointRow('CLOSING');const r=await request();assert.equal(r.body.code,'RECONCILE_ONLY');
  assert.equal(r.body.checkpoint.exitInspectionRequested,false);assert.equal(r.body.checkpoint.missingExitIntent,undefined);assert.equal(r.body.recoveryComplete,false);
});
test('checkpoint API: two receipts for a stale close do not become state recovery',async()=>{
  reset();checkpointRow('CLOSING');config.row.steps={...row().steps,_btcSmokeCloseIntent:{version:1,clientOrderId:'smo-abcdef5678BTCUSDX0',quantity:'0.002',side:'SELL',symbol:'BTCUSDT',reduceOnly:true,recordedAt:new Date(config.createdAt+5000).toISOString(),phase:'SUBMISSION_UNCONFIRMED'}};
  const r=await request('?testId='+id+'&exit=CLOSE');assert.equal(r.status,200);assert.equal(r.body.code,'RECONCILE_ONLY');
  assert.equal(calls.reads[0].kind,'interrupted');assert.equal(r.body.roundTripComplete,true);
  assert.equal(r.body.checkpoint.recoveryComplete,false);assert.equal(r.body.recoveryComplete,false);assert.equal(r.body.positionAndBooksConfirmed,false);
});
for (const [code,status] of [['CHECKPOINT_CHANGED',409],['CHECKPOINT_RECHECK_UNAVAILABLE',503]]) test('checkpoint API: '+code+' never leaks stale receipt proof',async()=>{
  reset();checkpointRow('ENTERING');config.checkpointCode=code;const r=await request();
  assert.equal(r.status,status);assert.equal(r.body.code,code);assert.equal(r.body.evidence,undefined);assert.equal(r.body.mayStartSmoke,false);
});
test('checkpoint API: unverified interrupted receipt remains unavailable',async()=>{
  reset();checkpointRow('ENTERING');config.receiptState='UNVERIFIED';const r=await request();assert.equal(r.status,503);
  assert.equal(r.body.code,'RECEIPTS_UNCONFIRMED');assert.equal(r.body.recoveryComplete,false);assert.equal(r.body.roundTripComplete,false);
});

function ledgerCheckpoint(){
  checkpointRow('ENTERING',{client_order_id:null,entry_order_id:null,entry_qty:null,steps:{PREFLIGHT:{state:'PASS'}}});
  const at=n=>new Date(config.createdAt+n).toISOString();
  return {id:'dd000000-0000-4000-8000-000000000001',user_id:uid,connection_id:cid,
    signal_id:'smoke-test:'+id,exchange:'binance',mode:'TESTNET',symbol:'BTCUSDT',side:'BUY',order_type:'MARKET',
    reduce_only:false,quantity:'0.002',client_order_id:client,status:'SENT',exchange_order_id:null,
    attempt_count:1,created_at:at(1000),sent_at:at(2000),updated_at:at(3000)};
}
test('entry ledger API: lost process metadata is read from the exact persisted order intent',async()=>{
  reset();config.intentRows=[ledgerCheckpoint()];const r=await request();assert.equal(r.status,200);assert.equal(r.body.code,'RECONCILE_ONLY');
  assert.equal(r.body.entryQuantitySource,'PERSISTED_ORDER_INTENT');assert.equal(r.body.expectedEntryQuantity,'0.002');
  assert.equal(r.body.recoveryComplete,false);assert.equal(r.body.mayStartSmoke,false);
  const q=calls.queries.find(x=>x.table==='live_orders');assert.match(q.select,/quantity::text/);
  for(const filter of [['user_id',uid],['connection_id',cid],['mode','TESTNET'],['signal_id','smoke-test:'+id]])assert.ok(q.filters.some(x=>JSON.stringify(x)===JSON.stringify(filter)));
  assert.equal(calls.reads[0].scope.entryClientOrderId,client);assert.equal(calls.reads[0].kind,'interrupted');
});
for(const patch of [{user_id:'foreign'},{connection_id:'foreign'},{signal_id:'smoke-test:foreign'},{exchange:'gate'},{mode:'LIVE'},{symbol:'ETHUSDT'},{side:'SELL'},{order_type:'LIMIT'},{reduce_only:true},{quantity:.002},{quantity:'0'},{quantity:'0.000000001'},{client_order_id:'manual'},{id:'bad'},{status:'INTENT'},{sent_at:null},{attempt_count:0},{exchange_order_id:'algo:51'}])test('entry ledger API: unconfirmed intent blocks signer '+JSON.stringify(patch),async()=>{
  reset();config.intentRows=[{...ledgerCheckpoint(),...patch}];const r=await request();assert.equal(r.status,409);assert.equal(r.body.code,'ENTRY_INTENT_DATA_REQUIRED');assert.equal(calls.creds.length,0);assert.equal(calls.reads.length,0);
});
for(const count of [0,2])test('entry ledger API: '+count+' intent rows cannot identify one submission',async()=>{
  reset();const intent=ledgerCheckpoint();config.intentRows=Array.from({length:count},()=>intent);const r=await request();assert.equal(r.status,409);assert.equal(calls.creds.length,0);
});
test('entry ledger API: a recently updated intent remains active',async()=>{
  reset();config.intentRows=[{...ledgerCheckpoint(),updated_at:new Date(Date.now()-1000).toISOString()}];const r=await request();assert.equal(r.status,409);assert.equal(r.body.code,'LEASE_ACTIVE');assert.equal(calls.creds.length,0);
});
test('entry ledger API: changed persisted intent discards signed receipt proof',async()=>{
  reset();const intent=ledgerCheckpoint();config.intentRows=[intent];config.changedIntentRows=[{...intent,quantity:'0.003'}];const r=await request();assert.equal(r.status,409);assert.equal(r.body.code,'ENTRY_INTENT_CHANGED');assert.equal(r.body.evidence,undefined);
});

for(const state of ['UNKNOWN','CLOSING'])for(const [name,intent]of [
 ['client-only',{clientOrderId:'smo-abcdef5678BTCUSDX0'}],
 ['quantity contradiction',{version:1,clientOrderId:'smo-abcdef5678BTCUSDX0',quantity:'0.004',side:'SELL',symbol:'BTCUSDT',reduceOnly:true,recordedAt:null,phase:'SUBMISSION_UNCONFIRMED'}],
])test('close receipt API rejects '+state+' '+name+' before credentials',async()=>{
 reset();checkpointRow(state);
 config.row.steps={...row().steps,_btcSmokeCloseIntent:{...intent,...(name==='quantity contradiction'?{recordedAt:new Date(config.createdAt+5000).toISOString()}:{})}};
 const r=await request('?testId='+id+'&exit=CLOSE');
 assert.equal(r.status,409);assert.equal(r.body.code,'EXIT_INTENT_DATA_REQUIRED');
 assert.equal(calls.creds.length,0);assert.equal(calls.reads.length,0);
});
