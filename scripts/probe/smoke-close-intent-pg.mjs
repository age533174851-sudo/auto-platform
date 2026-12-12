// Real loopback PostgreSQL/PostgREST CAS; no venue transport or production auth.
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {existsSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {createHmac,randomBytes} from 'node:crypto';
import {createClient} from '@supabase/supabase-js';
import {pgTarget,createScratchDb,dropScratchDb,psql} from '../ten-slot-pg.mjs';
// Only venue/auth boundaries are synthetic. settleAttempt and the ledger writer
// below run unchanged against the real SDK and scratch PostgreSQL tables.
const mock=code=>'data:text/javascript,'+encodeURIComponent(code);
registerHooks({resolve(s,c,next){
 if(c.parentURL?.endsWith('/smoke/settleAttempt.ts')){
  if(s==='../exchanges/loadCreds')return next(mock('export async function loadFuturesCreds(){return {ok:true,exchange:"binance",testnet:true,isTestnetRaw:true,key:"fixture-key",secret:"fixture-secret"}}'),c);
  if(s==='../engine/venuePositionOps')return next(mock(`
   const state=()=>globalThis.__btcLegacyPg;
   export async function readOpenPosition(){const s=state();s.calls.push('POSITION_GET');return {ok:true,found:s.qty!==0,qty:s.qty,side:s.qty===0?null:'LONG'}}
   export async function closeSymbolPosition(){const s=state();s.calls.push(s.qty===0?'ALREADY_FLAT':'CLOSE_ACK');if(s.qty===0)return {attempted:false,ok:true};s.qty=0;return {attempted:true,ok:true,exchangeOrderId:'99'}}
   export async function readProtectiveOrders(){state().calls.push('REGULAR_GET');return []}
   export async function readAllOpenOrdersForSmoke(){const s=state();s.calls.push('BOTH_BOOKS');await s.beforeBothBooks?.();return []}
   export async function cancelExact(){throw Error('No cancellation permitted in legacy flat fixture')}
  `),c);
 }
 if(s.startsWith('.')&&c.parentURL){const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return next(u.href,c);}return next(s,c);
}});
const {recordBtcSmokeCloseIntent:record,saveBtcSmokeCloseOutcome:finish}=await import('../../src/lib/smoke/binanceBtcSmokeCloseIntent.ts');
const {settleAttempt}=await import('../../src/lib/smoke/settleAttempt.ts');
const {btcSmokeSavedExitTarget}=await import('../../src/lib/smoke/binanceBtcSmokeCheckpoint.ts');
const target=pgTarget();assert.ok(target.ok,target.reason);assert.ok(process.env.PAPER_AUTO_POSTGREST_BIN);
const root=resolve(import.meta.dirname,'../..'),db=createScratchDb(target,'btc_close_intent',[join(root,'supabase/migrations/052_smoke_tests.sql'),join(root,'supabase/migrations/053_smoke_runs.sql'),join(root,'supabase/migrations/056_ledger_events.sql')]);
const q=sql=>psql(target,db,sql),dir=mkdtempSync(join(tmpdir(),'btc-close-journal-'));
const uid='00000000-0000-4000-8000-000000000001',cid='cc000000-0000-4000-8000-000000000001',id='abcdef56-7800-4000-8000-000000000001';
const client='smo-abcdef5678BTCUSDX0',secret=randomBytes(32).toString('hex'),b64=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
const claims=b64({alg:'HS256',typ:'JWT'})+'.'+b64({role:'service_role',exp:Math.floor(Date.now()/1000)+3600});
const token=claims+'.'+createHmac('sha256',secret).update(claims).digest('base64url');
let port;for(;;){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));port=s.address().port;await new Promise(r=>s.close(r));if(![22,8000,8001,8080,8081,8082,8083,8085,9222,31460,50002].includes(port))break;}
const url=new URL(target.url);url.pathname='/'+db;
writeFileSync(join(dir,'rest.conf'),`db-uri = "${url}"\ndb-schemas = "public"\ndb-anon-role = "anon"\njwt-secret = "${secret}"\nserver-host = "127.0.0.1"\nserver-port = ${port}\n`);
q('GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role');
const rest=spawn(process.env.PAPER_AUTO_POSTGREST_BIN,[join(dir,'rest.conf')],{stdio:'ignore'});
// supabase-js normally prefixes /rest/v1; this direct fixture has no gateway.
const realFetch=globalThis.fetch;const local=createClient(`http://127.0.0.1:${port}`,token,{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:(input,init)=>{const u=new URL(String(input));assert.equal(u.hostname,'127.0.0.1');u.pathname=u.pathname.replace(/^\/rest\/v1/,'');return realFetch(u,init);}}});
const fields='id,user_id,connection_id,symbol,side,mode,state,client_order_id,entry_order_id,entry_qty::text,created_at,updated_at,settle_claimed_at,closed_at,entry_avg_price,margin_usd,leverage,sl_order_id,tp_order_id,sl_trigger,tp_trigger,verdict,reason,hold_min,hold_until,steps';
const read=async()=>{const r=await local.from('smoke_tests').select(fields).eq('id',id).single();assert.equal(r.error,null);return r.data;};
async function reset(){const at=new Date().toISOString();q(`TRUNCATE smoke_tests; INSERT INTO smoke_tests(id,user_id,connection_id,symbol,side,mode,margin_usd,leverage,hold_min,state,verdict,client_order_id,entry_order_id,entry_qty,created_at,updated_at,settle_claimed_at,steps) VALUES('${id}','${uid}','${cid}','BTCUSDT','LONG','TESTNET',20,10,1,'CLOSING','UNKNOWN','smo-abcdef5678BTCUSDE0','90071992547409931',0.002,now()-interval '1 minute',now()-interval '30 seconds','${at}','{"_binanceBtcAlgo":{}}');`);return{at,row:await read()};}
const payload=()=>({venue:'binance',symbol:'BTCUSDT',positionSide:'LONG',quantity:.002,orderSide:'SELL',reduceOnly:true,observedQty:.002,clientOrderId:client,positionMode:'ONE_WAY',inner:{symbol:'BTCUSDT',side:'SELL',quantity:.002,fullClose:true,observedQty:.002,observedSide:'LONG',clientOrderId:client,reason:'fixture'}});
const results=[];function pass(name){results.push(name);}
try{
 for(let i=0;i<100;i++){try{const ready=await local.from('smoke_tests').select('id').limit(1);assert.equal(ready.error,null);break;}catch{if(i===99)throw Error('local PostgREST unavailable');await new Promise(r=>setTimeout(r,50));}}
 let x=await reset();let pair=await Promise.all([record(local,x.row,x.at,payload(),x.row.steps),record(local,x.row,x.at,payload(),x.row.steps)]);
 assert.equal(pair.filter(r=>r.ok).length,1);assert.equal((await read()).steps._btcSmokeCloseIntent.quantity,'0.002');pass('two concurrent intents commit once');
 for(const field of ['settle_claimed_at','updated_at']){
  const micro=await reset();
  q(`UPDATE smoke_tests SET ${field}=date_trunc('milliseconds',${field}) WHERE id='${id}'`);
  const original=await read();
  q(`UPDATE smoke_tests SET ${field}=${field}+interval '1 microsecond' WHERE id='${id}'`);
  const changed=await record(local,original,micro.at,payload(),original.steps);
  assert.equal(changed.code,'CLOSE_CLAIM_CHANGED');
  assert.equal((await read()).steps._btcSmokeCloseIntent,undefined);
  pass('one-microsecond '+field+' write rejects stale close intent');
 }
 // Restore the successful first journal used by the receipt/restart checks.
 x=await reset();pair=await Promise.all([record(local,x.row,x.at,payload(),x.row.steps),record(local,x.row,x.at,payload(),x.row.steps)]);
 assert.equal(pair.filter(r=>r.ok).length,1);
 const currentJournal=await read();
 const receiptScope={mode:'TESTNET',isTestnetRaw:true,symbol:'BTCUSDT',userId:uid,connectionId:cid,runId:id,entryClientOrderId:currentJournal.client_order_id,entrySide:'BUY',expectedQuantity:currentJournal.entry_qty,startedAtMs:Date.parse(currentJournal.created_at),observedAtMs:Date.now()};
 assert.deepEqual(btcSmokeSavedExitTarget(receiptScope,currentJournal.steps,{kind:'EXIT',clientOrderId:client}),{kind:'EXIT',clientOrderId:client});
 pass('actual v1 close journal remains eligible for read-only receipt inspection');

 let saved=await read();let r=await record(local,saved,x.at,payload(),saved.steps);assert.equal(r.code,'CLOSE_INTENT_ALREADY_RECORDED');pass('restart with saved intent cannot replay');
 x=await reset();q(`UPDATE smoke_tests SET entry_qty=0.003 WHERE id='${id}'`);r=await record(local,x.row,x.at,payload(),x.row.steps);assert.equal(r.ok,false);assert.equal((await read()).steps._btcSmokeCloseIntent,undefined);pass('changed quantity rejects old snapshot');
 x=await reset();r=await record(local,x.row,new Date(Date.now()-120001).toISOString(),payload(),x.row.steps);assert.equal(r.ok,false);pass('expired claim rejected');
 x=await reset();q('REVOKE UPDATE ON smoke_tests FROM service_role');r=await record(local,x.row,x.at,payload(),x.row.steps);assert.equal(r.ok,false);assert.equal((await read()).steps._btcSmokeCloseIntent,undefined);q('GRANT UPDATE ON smoke_tests TO service_role');pass('actual SQL permission error does not commit intent');
 x=await reset();r=await record(local,x.row,x.at,payload(),x.row.steps);assert.equal(r.ok,true);assert.equal(await finish(local,r.fence,{state:'FAIL',verdict:'UNKNOWN',closed_at:new Date().toISOString(),steps:r.fence.steps}),true);assert.equal((await read()).verdict,'UNKNOWN');pass('fenced outcome persists without fill claim');
 x=await reset();r=await record(local,x.row,x.at,payload(),x.row.steps);q(`UPDATE smoke_tests SET settle_claimed_at=now()+interval '1 second' WHERE id='${id}'`);assert.equal(await finish(local,r.fence,{state:'PASS',steps:r.fence.steps}),false);assert.equal((await read()).state,'CLOSING');pass('new claim prevents stale outcome overwrite');
 x=await reset();const p=payload();p.quantity=.004;r=await record(local,x.row,x.at,p,x.row.steps);assert.equal(r.ok,false);assert.equal((await read()).steps._btcSmokeCloseIntent,undefined);pass('larger prepared quantity cannot be journaled');
 // Legacy rows have no Algo marker. Use the actual ledger writer here: a
 // spy alone cannot prove whether the false event reaches PostgreSQL.
 const legacy=[];
 for(const cancel of [false,true])for(const alreadyFlat of [false,true]){
  x=await reset();q(`TRUNCATE ledger_events; UPDATE smoke_tests SET steps='{"PREFLIGHT":{"state":"PASS"},"ENTRY":{"state":"PASS"},"FILL":{"state":"PASS"},"STOP":{"state":"PASS"},"TAKE_PROFIT":{"state":"PASS"}}'::jsonb WHERE id='${id}'`);
  const fixture={qty:alreadyFlat?0:.002,calls:[]};globalThis.__btcLegacyPg=fixture;
  const input=await read();if(!cancel)input.state='HOLDING'; // scheduled caller passes its pre-claim snapshot
  const result=await settleAttempt(local,input,{cancel,claimedAt:x.at}),stored=await read();
  const fills=JSON.parse(q("SELECT coalesce(jsonb_agg(jsonb_build_object('kind',kind,'source',source,'quantity',quantity::text,'venueOrderId',venue_order_id)),'[]'::jsonb) FROM ledger_events")[0]);
  const ok=fills.length===0&&stored.steps._closeFill?.state==='UNVERIFIED'&&stored.steps.CLOSE?.state==='UNKNOWN'&&result.verdict!=='PASS'
   &&(cancel?result.verdict==='CANCELLED'&&result.completion?.ok===true:result.verdict==='UNKNOWN');
  legacy.push({cancel,alreadyFlat,ok,fillRows:fills.length,fills,closeState:stored.steps.CLOSE?.state,verdict:result.verdict,calls:fixture.calls});
  if(ok)pass('legacy '+(cancel?'cancel':'scheduled')+' '+(alreadyFlat?'flat':'ACK then flat')+' keeps actual ledger free of unverified fills');
 }
 const outcomeFailures=[];
 for(const cancel of [false,true])for(const fault of ['write_denied','claim_lost']){
  x=await reset();q(`TRUNCATE ledger_events; UPDATE smoke_tests SET steps='{"PREFLIGHT":{"state":"PASS"},"ENTRY":{"state":"PASS"},"FILL":{"state":"PASS"},"STOP":{"state":"PASS"},"TAKE_PROFIT":{"state":"PASS"}}'::jsonb WHERE id='${id}'`);
  const fixture={qty:0,calls:[],beforeBothBooks:fault==='claim_lost'?()=>q(`UPDATE smoke_tests SET settle_claimed_at=now()+interval '1 second' WHERE id='${id}'`):undefined};
  globalThis.__btcLegacyPg=fixture;
  if(fault==='write_denied')q('REVOKE UPDATE ON smoke_tests FROM service_role');
  let result;
  try{const input=await read();if(!cancel)input.state='HOLDING';result=await settleAttempt(local,input,{cancel,claimedAt:x.at});}
  finally{if(fault==='write_denied')q('GRANT UPDATE ON smoke_tests TO service_role');}
  const stored=await read(),fillRows=Number(q('SELECT count(*) FROM ledger_events')[0]);
  const ok=result.verdict==='UNKNOWN'&&result.reason==='BTC_CLOSE_OUTCOME_UNCONFIRMED'&&(cancel?result.completion?.ok===false:result.completion===null)&&stored.state==='CLOSING'&&fillRows===0&&!fixture.calls.includes('CLOSE_ACK');
  outcomeFailures.push({cancel,fault,ok,verdict:result.verdict,reason:result.reason,completionOk:result.completion?.ok,storedState:stored.state,originalClaim:x.at,storedClaim:stored.settle_claimed_at,fillRows,calls:fixture.calls});
  if(ok)pass('legacy '+(cancel?'cancel':'scheduled')+' '+fault+' cannot report a saved outcome or overwrite another claim');
 }
 const evidence={cases:results.length,results,realLoopbackPostgres:true,realPostgrestSdk:true,actualLedgerWriter:true,legacySettlementCases:legacy,legacyOutcomeFailures:outcomeFailures,authSynthetic:true,venueCalls:0,productionCalls:0};
 writeFileSync(process.env.CLOSE_INTENT_EVIDENCE||join(tmpdir(),'btc-smoke-close-intent-evidence.json'),JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence));
 assert.equal(legacy.filter(x=>!x.ok).length,0,'legacy settlement must persist uncertainty without creating FILL receipts');
 assert.equal(outcomeFailures.filter(x=>!x.ok).length,0,'legacy outcome needs an acknowledged owned state write');
}finally{delete globalThis.__btcLegacyPg;rest.kill('SIGTERM');await new Promise(r=>rest.exitCode!==null?r():rest.once('exit',r));dropScratchDb(target,db);rmSync(dir,{recursive:true,force:true});}
