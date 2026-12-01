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
registerHooks({resolve(s,c,next){if(s.startsWith('.')&&c.parentURL){const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return next(u.href,c);}return next(s,c);}});
const {recordBtcSmokeCloseIntent:record,saveBtcSmokeCloseOutcome:finish}=await import('../../src/lib/smoke/binanceBtcSmokeCloseIntent.ts');
const target=pgTarget();assert.ok(target.ok,target.reason);assert.ok(process.env.PAPER_AUTO_POSTGREST_BIN);
const root=resolve(import.meta.dirname,'../..'),db=createScratchDb(target,'btc_close_intent',[join(root,'supabase/migrations/052_smoke_tests.sql')]);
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
 let saved=await read();let r=await record(local,saved,x.at,payload(),saved.steps);assert.equal(r.code,'CLOSE_INTENT_ALREADY_RECORDED');pass('restart with saved intent cannot replay');
 x=await reset();q(`UPDATE smoke_tests SET entry_qty=0.003 WHERE id='${id}'`);r=await record(local,x.row,x.at,payload(),x.row.steps);assert.equal(r.ok,false);assert.equal((await read()).steps._btcSmokeCloseIntent,undefined);pass('changed quantity rejects old snapshot');
 x=await reset();r=await record(local,x.row,new Date(Date.now()-120001).toISOString(),payload(),x.row.steps);assert.equal(r.ok,false);pass('expired claim rejected');
 x=await reset();q('REVOKE UPDATE ON smoke_tests FROM service_role');r=await record(local,x.row,x.at,payload(),x.row.steps);assert.equal(r.ok,false);assert.equal((await read()).steps._btcSmokeCloseIntent,undefined);q('GRANT UPDATE ON smoke_tests TO service_role');pass('actual SQL permission error does not commit intent');
 x=await reset();r=await record(local,x.row,x.at,payload(),x.row.steps);assert.equal(r.ok,true);assert.equal(await finish(local,r.fence,{state:'FAIL',verdict:'UNKNOWN',closed_at:new Date().toISOString(),steps:r.fence.steps}),true);assert.equal((await read()).verdict,'UNKNOWN');pass('fenced outcome persists without fill claim');
 x=await reset();r=await record(local,x.row,x.at,payload(),x.row.steps);q(`UPDATE smoke_tests SET settle_claimed_at=now()+interval '1 second' WHERE id='${id}'`);assert.equal(await finish(local,r.fence,{state:'PASS',steps:r.fence.steps}),false);assert.equal((await read()).state,'CLOSING');pass('new claim prevents stale outcome overwrite');
 x=await reset();const p=payload();p.quantity=.004;r=await record(local,x.row,x.at,p,x.row.steps);assert.equal(r.ok,false);assert.equal((await read()).steps._btcSmokeCloseIntent,undefined);pass('larger prepared quantity cannot be journaled');
 const evidence={cases:results.length,results,realLoopbackPostgres:true,realPostgrestSdk:true,authSynthetic:true,venueCalls:0,productionCalls:0};
 writeFileSync(process.env.CLOSE_INTENT_EVIDENCE||join(tmpdir(),'btc-smoke-close-intent-evidence.json'),JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence));
}finally{rest.kill('SIGTERM');await new Promise(r=>rest.exitCode!==null?r():rest.once('exit',r));dropScratchDb(target,db);rmSync(dir,{recursive:true,force:true});}
