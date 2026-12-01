// Local PostgreSQL + official PostgREST + real supabase-js store. Binance signed
// GETs are synthetic; no production DB, credentials or venue writes are used.
import test from 'node:test';import assert from 'node:assert/strict';
import{registerHooks}from'node:module';import{existsSync,mkdtempSync,writeFileSync,rmSync}from'node:fs';
import{createRequire}from'node:module';import{spawn}from'node:child_process';
import{createServer}from'node:http';import{createHmac}from'node:crypto';import{join,resolve}from'node:path';import{tmpdir}from'node:os';
import{pgTarget,createScratchDb,dropScratchDb,psql}from'./ten-slot-pg.mjs';
registerHooks({resolve(s,c,next){if(s.startsWith('.')&&c.parentURL){const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return next(u.href,c);}return next(s,c);}});
const root=resolve(import.meta.dirname,'..'),require=createRequire(import.meta.url),{createClient}=require('@supabase/supabase-js');
const {reconcileInterruptedBtcSmoke:run,createBtcSmokeRecoveryStore:createStore}=await import('../src/lib/smoke/binanceBtcSmokeRecovery.ts');
const {createBinanceBtcSmokeReadback:createReader}=await import('../src/lib/exchanges/binanceFutures.ts');
const target=pgTarget(),skip=target.ok?(!process.env.PAPER_AUTO_POSTGREST_BIN?'PAPER_AUTO_POSTGREST_BIN absent':false):target.reason;
const lit=x=>"'"+String(typeof x==='object'?JSON.stringify(x):x).replaceAll("'","''")+"'";
const iso=n=>new Date(n).toISOString();
const uid='aa000000-0000-4000-8000-000000000001',cid='cc000000-0000-4000-8000-000000000001',id='abcdef56-7800-4000-8000-000000000001',client='smo-abcdef5678BTCUSDE0';
function scope(at=1000000){return{mode:'TESTNET',isTestnetRaw:true,symbol:'BTCUSDT',userId:uid,connectionId:cid,runId:id,entryClientOrderId:client,entrySide:'BUY',expectedQuantity:'0.002',startedAtMs:100000,observedAtMs:at};}
async function fixture(t,state='ENTERING'){
 const db=createScratchDb(target,'smoke_recovery',[join(root,'supabase/migrations/052_smoke_tests.sql')]);
 const q=sql=>psql(target,db,sql),dir=mkdtempSync(join(tmpdir(),'btc-recovery-http-'));let child;
 const row=()=>JSON.parse(q(`SELECT row_to_json(s) FROM smoke_tests s WHERE id='${id}'`)[0]);
 const steps={FILL:{state:'UNKNOWN',note:'historical evidence preserved'},_binanceBtcAlgo:{stop:null}};
 q(`GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
 INSERT INTO smoke_tests(id,user_id,connection_id,symbol,side,mode,margin_usd,leverage,hold_min,state,client_order_id,entry_order_id,entry_qty,steps,created_at,updated_at,settle_claimed_at,hold_until)
 VALUES('${id}','${uid}','${cid}','BTCUSDT','LONG','TESTNET',20,10,10,'${state}','${client}','51',0.002,${lit(steps)}::jsonb,${lit(iso(100100))},${lit(iso(200000))},${state==='CLOSING'?lit(iso(200000)):'NULL'},${lit(iso(800000))})`);
 const server=createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
 const dbUrl=new URL(target.url);dbUrl.pathname='/'+db;const secret='local-smoke-recovery-fixture-secret-at-least32';
 writeFileSync(join(dir,'rest.conf'),`db-uri = "${dbUrl}"\ndb-schemas = "public"\ndb-anon-role = "anon"\njwt-secret = "${secret}"\nserver-host = "127.0.0.1"\nserver-port = ${port}\n`);
 child=spawn(process.env.PAPER_AUTO_POSTGREST_BIN,[join(dir,'rest.conf')],{stdio:'ignore'});
 const native=globalThis.fetch;let venueGets=0,partial=false;
 globalThis.fetch=async(address,init)=>{
  const u=new URL(address);
  if(u.hostname==='demo-fapi.binance.com'){
   assert.equal(init.method,'GET');assert.equal(init.body,undefined);assert.equal(init.headers['X-MBX-APIKEY'],'fixture-key');
   const sig=u.searchParams.get('signature');u.searchParams.delete('signature');assert.equal(sig,createHmac('sha256','fixture-secret').update(u.searchParams.toString()).digest('hex'));venueGets++;
   const exit=u.searchParams.get('orderId')==='61'||u.searchParams.get('origClientOrderId')==='smo-abcdef5678BTCUSDX0';
   if(u.pathname==='/fapi/v1/order')return Response.json({orderId:exit?'61':'51',clientOrderId:exit?'smo-abcdef5678BTCUSDX0':client,symbol:'BTCUSDT',side:exit?'SELL':'BUY',positionSide:'BOTH',reduceOnly:exit,status:partial?'PARTIALLY_FILLED':'FILLED',executedQty:partial?'0.001':'0.002',time:exit?300000:100200,updateTime:exit?300500:100500});
   if(u.pathname==='/fapi/v1/userTrades')return Response.json([{id:exit?'62':'52',orderId:exit?'61':'51',symbol:'BTCUSDT',side:exit?'SELL':'BUY',positionSide:'BOTH',buyer:!exit,qty:partial?'0.001':'0.002',price:'62000',time:exit?300200:100300}]);
   throw Error('unexpected signed venue read');
  }
  assert.equal(u.hostname,'127.0.0.1','all nonfixture network must stay loopback');return native(address,init);
 };
 t.after(async()=>{globalThis.fetch=native;if(child?.exitCode===null){child.kill('SIGTERM');await new Promise(r=>child.once('close',r));}rmSync(dir,{recursive:true,force:true});dropScratchDb(target,db);});
 let ready=false;for(let i=0;i<200;i++){try{if((await fetch(`http://127.0.0.1:${port}/`)).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,30));}assert.ok(ready,'local PostgREST ready');
 const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),jwtFor=role=>{const c=b64({alg:'HS256',typ:'JWT'})+'.'+b64({role,exp:Math.floor(Date.now()/1000)+600});return c+'.'+createHmac('sha256',secret).update(c).digest('base64url')};
 const jwt=jwtFor('service_role'),url=`http://127.0.0.1:${port}`;
 const sbFor=role=>createClient(url,jwtFor(role),{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:(u,o)=>fetch(String(u).replace('/rest/v1',''),o)}});
 const sb=sbFor('service_role'),s=scope(),store=createStore(sb,s),reader=await createReader('fixture-key','fixture-secret',s);
 const opts={token:'fixture-pg-recovery-000001',now:()=>s.observedAtMs};
 return{db,q,row,s,sb,sbFor,store,reader,opts,url,jwt,gets:()=>venueGets,setPartial:()=>partial=true};
}
test('PG/HTTP concurrent stale claims perform one inspection and preserve historical/exposure state',{skip},async t=>{
 const f=await fixture(t);const r=await Promise.all([run(f.s,f.store,f.reader,f.opts),run(f.s,createStore(f.sb,f.s),f.reader,{...f.opts,token:'fixture-pg-recovery-000002'})]);
 assert.equal(r.filter(x=>x.code==='RECONCILE_ONLY').length,1);assert.equal(r.filter(x=>x.code==='CLAIM_LOST').length,1);assert.equal(f.gets(),2);
 const saved=f.row();assert.equal(saved.state,'ENTERING');assert.equal(saved.verdict,null);assert.equal(saved.closed_at,null);assert.equal(saved.entry_qty,.002);assert.equal(saved.steps.FILL.state,'UNKNOWN');assert.equal(saved.steps._btcSmokeRecovery.phase,'OBSERVED');assert.equal(saved.steps._btcSmokeRecovery.recoveryComplete,false);
 const winner=saved.steps._btcSmokeRecovery.token;assert.equal((await run(f.s,f.store,f.reader,{...f.opts,token:winner})).code,'ALREADY_RECORDED');assert.equal(f.gets(),2);
 assert.equal((await run({...f.s,expectedQuantity:'0.001'},f.store,f.reader,{...f.opts,token:winner})).code,'TOKEN_INTENT_MISMATCH');assert.equal(f.gets(),2);
});
test('PG/HTTP compare-and-swap does not overwrite a protection/deadline change during GETs',{skip},async t=>{
 const f=await fixture(t),read=f.reader.inspect;f.reader.inspect=async(...a)=>{const r=await read(...a);f.q(`UPDATE smoke_tests SET hold_min=5,steps=jsonb_set(steps,'{STOP}','{"state":"FAIL"}') WHERE id='${id}'`);return r};
 assert.equal((await run(f.s,f.store,f.reader,f.opts)).code,'CLAIM_LOST');const s=f.row();assert.equal(s.hold_min,5);assert.equal(s.steps.STOP.state,'FAIL');assert.equal(s.steps._btcSmokeRecovery.phase,'READING');
});
test('PG/HTTP native protection ID edit invalidates metadata completion CAS',{skip},async t=>{const f=await fixture(t),read=f.reader.inspect;f.reader.inspect=async(...a)=>{const r=await read(...a);f.q(`UPDATE smoke_tests SET sl_order_id='71' WHERE id='${id}'`);return r};assert.equal((await run(f.s,f.store,f.reader,f.opts)).code,'CLAIM_LOST');assert.equal(f.row().sl_order_id,'71');assert.equal(f.row().steps._btcSmokeRecovery.phase,'READING');});
test('PG/HTTP ordinary CANCEL_NOW execution claim wins over receipt inspection metadata',{skip},async t=>{const f=await fixture(t),read=f.reader.inspect;f.reader.inspect=async(...a)=>{const claim=await f.sb.from('smoke_tests').update({state:'CLOSING',settle_claimed_at:iso(1000001)}).eq('id',id).in('state',['PREFLIGHT','ENTERING','HOLDING']).is('settle_claimed_at',null).select('id');assert.equal(claim.error,null);assert.equal(claim.data.length,1);return read(...a)};assert.equal((await run(f.s,f.store,f.reader,f.opts)).code,'CLAIM_LOST');const r=f.row();assert.equal(r.state,'CLOSING');assert.equal(Date.parse(r.settle_claimed_at),1000001);assert.equal(r.steps._btcSmokeRecovery.phase,'READING');});
test('PG/HTTP partial receipt is persisted as partial without rewriting FILL or quantity',{skip},async t=>{const f=await fixture(t);f.setPartial();const r=await run(f.s,f.store,f.reader,f.opts);assert.equal(r.code,'RECONCILE_ONLY');const s=f.row();assert.equal(s.steps._btcSmokeRecovery.entry.state,'PARTIAL');assert.equal(s.steps._btcSmokeRecovery.entry.quantity,'0.001');assert.equal(s.entry_qty,.002);assert.equal(s.steps.FILL.state,'UNKNOWN');assert.equal(s.state,'ENTERING');});
test('PG/HTTP owner filters and existing RLS forbid foreign and unprivileged recovery',{skip},async t=>{
 const f=await fixture(t),before=f.row(),foreign={...f.s,userId:'bb000000-0000-4000-8000-000000000001'};
 assert.equal((await run(foreign,createStore(f.sb,foreign),f.reader,f.opts)).code,'CHECKPOINT_UNREADABLE');
 for(const role of ['anon','authenticated'])assert.equal((await run(f.s,createStore(f.sbFor(role),f.s),f.reader,f.opts)).code,'CHECKPOINT_UNREADABLE');
 assert.deepEqual(f.row(),before);assert.equal(f.gets(),0);
});
test('PG/HTTP ambiguous claim commit and ambiguous observation commit never replay effects',{skip},async t=>{
 const f=await fixture(t),cas=f.store.compareAndSwap;let writes=0;f.store.compareAndSwap=async(...a)=>{const r=await cas(...a);writes++;throw Error('fixture lost reply')};
 assert.equal((await run(f.s,f.store,f.reader,f.opts)).code,'CLAIM_UNCONFIRMED');assert.equal(f.row().steps._btcSmokeRecovery.phase,'READING');assert.equal(f.gets(),0);
 f.store.compareAndSwap=cas;const s=scope(1120001),fresh=createStore(f.sb,s),reader=await createReader('fixture-key','fixture-secret',s),opts={token:'fixture-pg-recovery-000003',now:()=>s.observedAtMs};
 const real=fresh.compareAndSwap;let n=0;fresh.compareAndSwap=async(...a)=>{const r=await real(...a);if(++n===2)throw Error('fixture lost observation reply');return r};
 assert.equal((await run(s,fresh,reader,opts)).code,'OBSERVATION_UNCONFIRMED');assert.equal(f.row().steps._btcSmokeRecovery.phase,'OBSERVED');fresh.compareAndSwap=real;
 assert.equal((await run(s,fresh,reader,opts)).code,'ALREADY_RECORDED');assert.equal(f.gets(),2);assert.equal(writes,1);
});
test('PG/HTTP CLOSING exact entry+exit receipts remain observation only, never PASS',{skip},async t=>{
 const f=await fixture(t,'CLOSING');f.q(`UPDATE smoke_tests SET steps=jsonb_set(steps,'{_btcSmokeCloseIntent}','{"clientOrderId":"smo-abcdef5678BTCUSDX0","orderId":"61"}') WHERE id='${id}'`);
 const r=await run(f.s,f.store,f.reader,{...f.opts,exit:{kind:'EXIT',orderId:'61',clientOrderId:'smo-abcdef5678BTCUSDX0'}});assert.equal(r.code,'RECONCILE_ONLY');assert.equal(r.phase,'OBSERVED');
 const saved=f.row();assert.equal(saved.state,'CLOSING');assert.equal(saved.verdict,null);assert.equal(saved.closed_at,null);assert.equal(saved.steps._btcSmokeRecovery.roundTrip,'VERIFIED');assert.equal(saved.steps._btcSmokeRecovery.exit.fills[0].tradeId,'62');assert.equal(saved.steps._btcSmokeRecovery.executionAllowed,false);assert.equal(f.gets(),4);
});
test('PG/HTTP store whitelists metadata and cannot write PASS or FILL from extra patch fields',{skip},async t=>{
 const f=await fixture(t),old=await f.store.load(),at=iso(1000000),marker={version:1,token:'fixture-pg-recovery-000005',sourceState:'ENTERING',phase:'READING',recoveryComplete:false,executionAllowed:false};
 await f.store.compareAndSwap(old,{state:'PASS',verdict:'PASS',closed_at:at,steps:{FILL:{state:'PASS'},_btcSmokeRecovery:marker},settle_claimed_at:at,updated_at:at});
 const saved=f.row();assert.equal(saved.state,'ENTERING');assert.equal(saved.verdict,null);assert.equal(saved.closed_at,null);assert.equal(saved.steps.FILL.state,'UNKNOWN');assert.equal(saved.settle_claimed_at,null);
});
test('PG/HTTP SIGKILL after persisted claim resumes in a new Node process after lease, without orders',{skip,timeout:20000},async t=>{
 const f=await fixture(t);
 const childPrelude=`import {registerHooks,createRequire} from 'node:module';import{existsSync}from'node:fs';registerHooks({resolve(s,c,n){if(s.startsWith('.')&&c.parentURL){const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return n(u.href,c)}return n(s,c)}});const require=createRequire(${JSON.stringify(root+'/package.json')});const{createClient}=require('@supabase/supabase-js');const{reconcileInterruptedBtcSmoke:run,createBtcSmokeRecoveryStore:createStore}=await import(${JSON.stringify('file://'+root+'/src/lib/smoke/binanceBtcSmokeRecovery.ts')});const sb=createClient(${JSON.stringify(f.url)},${JSON.stringify(f.jwt)},{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:(u,o)=>fetch(String(u).replace('/rest/v1',''),o)}});`;
 const first=childPrelude+`const s=${JSON.stringify(f.s)},store=createStore(sb,s);await run(s,store,{async inspect(){console.log('PERSISTED_CLAIM');await new Promise(()=>{setInterval(()=>{},1000)})},async roundTrip(){throw Error('no exit')}},{token:'fixture-pg-crash-0000001',now:()=>s.observedAtMs});`;
 const child=spawn(process.execPath,['--input-type=module','-e',first],{stdio:['ignore','pipe','pipe']});let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);
 const closed=new Promise(r=>child.once('close',r));t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await closed;}});
 for(let i=0;i<200&&!out.includes('PERSISTED_CLAIM');i++){if(child.exitCode!==null)break;await new Promise(r=>setTimeout(r,20));}assert.ok(out.includes('PERSISTED_CLAIM'),err);assert.equal(child.exitCode,null);
 child.kill('SIGKILL');await closed;assert.equal(f.row().steps._btcSmokeRecovery.phase,'READING');assert.equal(f.row().state,'ENTERING');
 const blocked=await run(f.s,f.store,f.reader,{...f.opts,token:'fixture-pg-recovery-000007'});assert.equal(blocked.code,'LEASE_ACTIVE');assert.equal(f.gets(),0);
 const s=scope(1120001);const raw=await f.reader.inspect({kind:'ENTRY',orderId:'51'});assert.equal(f.gets(),2);
 const second=childPrelude+`const s=${JSON.stringify(s)},reader={async inspect(){return ${JSON.stringify(raw)}},async roundTrip(){throw Error('no exit')}};const r=await run(s,createStore(sb,s),reader,{token:'fixture-pg-restart-000002',now:()=>s.observedAtMs});console.log(JSON.stringify(r));`;
 const next=spawn(process.execPath,['--input-type=module','-e',second],{stdio:['ignore','pipe','pipe']});let result='',errors='';next.stdout.on('data',d=>result+=d);next.stderr.on('data',d=>errors+=d);const code=await new Promise(r=>next.once('close',r));assert.equal(code,0,errors);assert.equal(JSON.parse(result.trim()).code,'RECONCILE_ONLY');
 assert.equal(f.row().steps._btcSmokeRecovery.token,'fixture-pg-restart-000002');assert.equal(f.row().state,'ENTERING');assert.equal(f.row().steps.FILL.state,'UNKNOWN');
 console.log(JSON.stringify({actualPostgres:true,actualPostgrest:true,supabaseJs:true,sigkillAfterCommittedClaim:true,newNodeProcessResumed:true,syntheticTradeReceipts:true,venueWrites:0,productionWrites:0,operationalStateRecoveryComplete:false}));
});
