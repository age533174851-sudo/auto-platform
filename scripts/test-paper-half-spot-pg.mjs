import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,readdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {createHmac} from 'node:crypto';
import {resolve,dirname,basename,join} from 'node:path';
import {preparePaperHalfMigration} from './lib/paper-half-policy-replay.mjs';
import {checksumOf,readMigrationFiles} from './gen-migration-manifest.mjs';
import {pgTarget,createScratchDb,dropScratchDb,psql,psqlSpawn,restartCommand,restartCluster} from './ten-slot-pg.mjs';
const root=resolve(import.meta.dirname,'..'),require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f}).outputText,f);
const {runHalfSpotPaper:run,openHalfSpotPaper:entry,PAPER_HALF_SPOT_V1:P}=require('../src/lib/engine/paperHalfSpot.ts');
const {closePaperPosition}=require('../src/lib/engine/paperStore.ts');
const target=pgTarget(),skip=target.ok?false:target.reason;
const files=readdirSync(root+'/supabase/migrations'),ids=[10,25,33,71,72,74,75,81,82,83,84,85,86,87,88];
const migrations=ids.map(i=>root+'/supabase/migrations/'+files.find(n=>n.startsWith(String(i).padStart(3,'0')+'_')));
for(const name of ['paper_close_snapshot.sql','paper_half_spot_execution.sql'])migrations.push(root+'/supabase/migrations/'+files.find(n=>n.endsWith(name)));
const lit=x=>x==null?'NULL':"'"+String(typeof x==='object'?JSON.stringify(x):x).replaceAll("'","''")+"'";
const uid='ac000000-0000-0000-0000-000000000018';
function fixture(){
 const db=createScratchDb(target,'half_spot',migrations),q=sql=>psql(target,db,sql);
 const account=q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance) VALUES('${uid}',false,20000,20000) RETURNING id`)[0];
 const open=(strategy=P.id,symbol='BTCUSDT',qty=10,accountId=account)=>strategy===P.id
  ?JSON.parse(q(`SELECT paper_half_spot_open('${uid}','${accountId}','entry-'||gen_random_uuid(),'${symbol}',${qty},100,90,clock_timestamp())`)[0]).positionId
  :JSON.parse(q(`SELECT row_to_json(v) FROM paper_open_position('${uid}','sig-'||gen_random_uuid(),'${strategy}',NULL,'${symbol}','SPOT','LONG',100,100,${qty},${qty*100},1,${qty*100},90,NULL,0,.5,'ISOLATED',clock_timestamp(),'${accountId}')v`)[0]).position_id;
 const id=open(),scope={userId:uid,accountId:account,positionId:id},at=new Date().toISOString();
 const quote=(price=110)=>({price:String(price),at});
 const row=()=>JSON.parse(q(`SELECT row_to_json(p) FROM paper_positions p WHERE id='${id}'`)[0]);
 const plan=()=>JSON.parse(q(`SELECT row_to_json(p) FROM paper_half_spot_plans p WHERE position_id='${id}'`)[0]||'null');
 const money=()=>JSON.parse(q(`SELECT json_build_object('balance',balance,'pnl',total_pnl,'fees',total_fees,'trades',trade_count,'wins',win_count) FROM paper_accounts WHERE id='${account}'`)[0]);
 const call=(action,extra={})=>JSON.parse(q(`SELECT paper_half_spot_step(${[uid,account,id,action,'110',at,extra.quantity??null,extra.receipt??null].map((v,i)=>lit(({0:extra.user,1:extra.account,2:extra.position,4:extra.price,5:extra.at})[i]??v)).join(',')})`)[0]);
 const client={from(table){assert.equal(table,'paper_positions');return{select(){return this},eq(){return this},async maybeSingle(){return{data:row(),error:null}}}},async rpc(name,a){try{
   if(name==='paper_half_spot_step')return{data:call(a.p_action,{user:a.p_user,account:a.p_account,position:a.p_position,price:a.p_price,at:a.p_at,quantity:a.p_quantity,receipt:a.p_receipt}),error:null};
   if(name==='paper_half_spot_open')return{data:JSON.parse(q(`SELECT paper_half_spot_open(${['p_user','p_account','p_receipt','p_symbol','p_quantity','p_price','p_stop','p_at'].map(k=>lit(a[k])).join(',')})`)[0]),error:null};
   if(name==='paper_close_snapshot')return{data:JSON.parse(q(`SELECT paper_close_snapshot('${id}')`)[0]),error:null};
   assert.equal(name,'paper_settle_close_checked');const keys=['p_position_id','p_exit_price','p_exit_reason','p_exit_fee','p_gross_pnl','p_realized_pnl','p_pnl_pct','p_event_effective_at','p_expected_snapshot'];
   return{data:[JSON.parse(q(`SELECT row_to_json(v) FROM paper_settle_close_checked(${keys.map(k=>lit(a[k])).join(',')})v`)[0])],error:null};
 }catch(e){return{data:null,error:{message:String(e.message)}}}}};
 let serial=0;
 const broker=(quantity,price=110)=>({mode:'PAPER',async fill(r){return{mode:'PAPER',requestId:r.requestId,receiptId:'receipt-'+(++serial),quantity:String(quantity??r.quantity),price:String(price),at:new Date().toISOString()};}});
 return{q,db,id,account,scope,at,quote,row,plan,money,call,client,broker,open,cleanup:()=>dropScratchDb(target,db)};
}
function replaySql(){
 const path=migrations.at(-1),execution=preparePaperHalfMigration({name:basename(path),sql:readFileSync(path,'utf8')},dirname(path));
 try{return readFileSync(execution.path,'utf8');}finally{execution.cleanup();}
}
test('migration retry preserves a recorded partial fill, receipt, cash and service-only access',{skip},()=>{const f=fixture();try{
 f.call('FILL',{quantity:1,receipt:'migration-retry'});
 const before={money:f.money(),row:f.row(),plan:f.plan()};
 const sql=replaySql();
 f.q(sql);f.q(sql);
 assert.deepEqual({money:f.money(),row:f.row(),plan:f.plan()},before);
 assert.equal(f.call('FILL',{quantity:1,receipt:'migration-retry'}).code,'REPLAYED');
 assert.deepEqual(f.money(),before.money);
 // Exercise the actual deployment entry point with synthetic ledger metadata:
 // all other files are marked applied; this existing policy's file is FAILED.
 f.q(readFileSync(root+'/supabase/migrations/000_schema_migrations.sql','utf8'));
 for(const file of readMigrationFiles().filter(x=>/^\d+_/.test(x.name))){
  const failed=file.name===basename(migrations.at(-1));
  f.q(`INSERT INTO schema_migrations(filename,checksum,status,verified,applied_by)
   VALUES(${lit(file.name)},${lit(checksumOf(file.sql))},'${failed?'FAILED':'APPLIED'}',${!failed},'fixture')
   ON CONFLICT(filename) DO UPDATE SET checksum=EXCLUDED.checksum,status=EXCLUDED.status,verified=EXCLUDED.verified`);
 }
 const dir=mkdtempSync(resolve(tmpdir(),'half-migration-runner-')),report=join(dir,'report.json');
 try{
  const url=new URL(target.url);url.pathname='/'+f.db;
  const env={...process.env,SUPABASE_DB_URL:url.toString(),GITHUB_OUTPUT:'',GITHUB_STEP_SUMMARY:'',
   GITHUB_ACTIONS:'',GITHUB_RUN_ID:'',GITHUB_SHA:'f'.repeat(40),MIGRATION_REPORT_PATH:report,
   PATH:dirname(process.env.TEN_SLOT_PSQL||'/usr/bin/psql')+':'+process.env.PATH};
  try{execFileSync(process.execPath,['scripts/apply-migrations.mjs','--apply'],{cwd:root,env,stdio:'pipe'});}
  catch(error){const failed=JSON.parse(readFileSync(report,'utf8'));assert.fail(JSON.stringify({code:failed.code,failed:failed.failed}));}
  const result=JSON.parse(readFileSync(report,'utf8'));
  assert.equal(result.ok,true);assert.equal(result.verified.length,1);assert.equal(result.verified[0].policyReplay,true);
  assert.equal(f.q(`SELECT status||':'||verified::text||':'||checksum FROM schema_migrations
   WHERE filename='20261130123620_paper_half_spot_execution.sql'`)[0],'APPLIED:true:a5091b7f962149ca');
  assert.deepEqual({money:f.money(),row:f.row(),plan:f.plan()},before);
 }finally{rmSync(dir,{recursive:true,force:true});}
 assert.equal(f.q(`SELECT count(*) FROM pg_policies WHERE schemaname='public'
   AND tablename='paper_half_spot_plans' AND policyname='paper_half_spot_service'
   AND roles=ARRAY['service_role']::name[] AND cmd='ALL' AND permissive='PERMISSIVE'
   AND qual='true' AND with_check='true'`)[0],'1');
 for(const role of ['anon','authenticated']){
  assert.equal(f.q(`SELECT has_table_privilege('${role}','public.paper_half_spot_plans','SELECT')`)[0],'f');
  assert.equal(f.q(`SELECT has_function_privilege('${role}',
   'public.paper_half_spot_step(uuid,uuid,uuid,text,numeric,timestamptz,numeric,text)','EXECUTE')`)[0],'f');
 }
}finally{f.cleanup()}});
for(const [name,definition] of [
 ['role','FOR ALL TO authenticated USING (true) WITH CHECK (true)'],
 ['command','FOR SELECT TO service_role USING (true)'],
 ['using','FOR ALL TO service_role USING (false) WITH CHECK (true)'],
 ['with check','FOR ALL TO service_role USING (true) WITH CHECK (false)'],
 ['restrictive','AS RESTRICTIVE FOR ALL TO service_role USING (true) WITH CHECK (true)'],
])test('migration retry rejects a different existing policy: '+name,{skip},()=>{const f=fixture();try{
 f.q(`DROP POLICY paper_half_spot_service ON public.paper_half_spot_plans;
   CREATE POLICY paper_half_spot_service ON public.paper_half_spot_plans ${definition}`);
 const before=f.q(`SELECT row_to_json(p) FROM pg_policies p WHERE schemaname='public'
   AND tablename='paper_half_spot_plans' AND policyname='paper_half_spot_service'`);
 assert.throws(()=>f.q(replaySql()),/PAPER_HALF_SPOT_POLICY_MISMATCH/);
 assert.deepEqual(f.q(`SELECT row_to_json(p) FROM pg_policies p WHERE schemaname='public'
   AND tablename='paper_half_spot_plans' AND policyname='paper_half_spot_service'`),before);
}finally{f.cleanup()}});
test('target quote and unfilled broker do not sell or move the stop',{skip},async()=>{const f=fixture();try{
 const before=f.money();assert.equal((await run(f.client,f.scope,f.quote(109),f.broker())).code,'WAIT_TARGET');
 const none={mode:'PAPER',async fill(){return null;}};assert.equal((await run(f.client,f.scope,f.quote(),none)).code,'UNFILLED');
 assert.deepEqual(f.money(),before);assert.equal(f.row().quantity,10);assert.equal(f.row().stop_loss,90);assert.equal(f.plan().filled,0);
}finally{f.cleanup()}});
test('entry and original R are atomic, cost-bounded and not inferred from a later stop edit',{skip},async()=>{const f=fixture();try{
 f.q(`UPDATE paper_positions SET stop_loss=95 WHERE id='${f.id}'`);assert.equal(f.call('EVALUATE',{price:109}).code,'WAIT_TARGET');assert.equal(f.plan().initial_stop,90);assert.equal(f.plan().target_price,110);
 const account=f.q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance) VALUES('${uid}',false,20000,20000) RETURNING id`)[0];
 const scope={userId:uid,accountId:account};const fill={mode:'PAPER',receiptId:'entry-retry',symbol:'BTCUSDT',quantity:'10',price:'100',at:new Date().toISOString()};
 const first=await entry(f.client,scope,fill,'90');assert.equal(first.code,'OPENED');const balance=f.q(`SELECT balance FROM paper_accounts WHERE id='${account}'`)[0];
 assert.equal((await entry(f.client,scope,fill,'90')).code,'DUPLICATE');assert.equal(f.q(`SELECT balance FROM paper_accounts WHERE id='${account}'`)[0],balance);
 assert.equal((await entry(f.client,scope,{...fill,quantity:'11'},'90')).code,'ENTRY_NOT_RECORDED');
 const poor=f.q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance) VALUES('${uid}',false,10000,10000) RETURNING id`)[0];
 const risk=await entry(f.client,{userId:uid,accountId:poor},fill,'90');assert.equal(risk.code,'ENTRY_NOT_RECORDED');assert.match(risk.reason,/RISK_LIMIT/);
 assert.equal(f.q(`SELECT balance FROM paper_accounts WHERE id='${poor}'`)[0],'10000');assert.equal(f.q(`SELECT count(*) FROM paper_positions WHERE paper_account_id='${poor}'`)[0],'0');
}finally{f.cleanup()}});
test('failure saving the initial plan rolls entry and its fee back together',{skip},async()=>{const f=fixture();try{
 const account=f.q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance) VALUES('${uid}',false,20000,20000) RETURNING id`)[0];
 f.q(`ALTER TABLE paper_half_spot_plans ADD CONSTRAINT fixture_plan_reject CHECK (paper_account_id<>'${account}')`);
 const r=await entry(f.client,{userId:uid,accountId:account},{mode:'PAPER',receiptId:'failed-plan',symbol:'BTCUSDT',quantity:'10',price:'100',at:new Date().toISOString()},'90');
 assert.equal(r.code,'ENTRY_NOT_RECORDED');assert.equal(f.q(`SELECT balance FROM paper_accounts WHERE id='${account}'`)[0],'20000');assert.equal(f.q(`SELECT count(*) FROM paper_positions WHERE paper_account_id='${account}'`)[0],'0');
}finally{f.cleanup()}});
test('partial1 then remaining4 settles actual half and protects only remaining5',{skip},async()=>{const f=fixture();try{
 assert.equal((await run(f.client,f.scope,f.quote(),f.broker(1))).code,'PARTIAL');assert.equal(f.row().quantity,9);assert.equal(f.row().stop_loss,90);
 const out=await run(f.client,f.scope,f.quote(),f.broker(4));assert.equal(out.code,'PAPER_STOP_UPDATED');assert.equal(f.plan().filled,5);assert.equal(f.row().quantity,5);
 assert.ok(f.row().stop_loss>100.1);assert.equal(f.money().trades,0);assert.equal(f.money().pnl,49.475);
 const once=f.money();assert.equal((await run(f.client,f.scope,f.quote(),f.broker())).code,'PAPER_STOP_UPDATED');assert.deepEqual(f.money(),once);
 assert.equal((await closePaperPosition(f.client,f.id,110,'MANUAL')).ok,true);
 assert.equal(f.money().balance,20098.95);assert.equal(f.money().pnl,98.95);assert.equal(f.money().fees,1.05);assert.equal(f.money().trades,1);assert.equal(f.money().wins,1);
}finally{f.cleanup()}});
test('duplicate receipt replays, changed quantity/price/time conflicts',{skip},()=>{const f=fixture();try{
 f.call('FILL',{quantity:2,receipt:'stable'});const before=f.money();assert.equal(f.call('FILL',{quantity:2,receipt:'stable'}).code,'REPLAYED');assert.deepEqual(f.money(),before);
 for(const extra of [{quantity:3},{price:111},{at:new Date(Date.parse(f.at)-1000).toISOString()}])assert.throws(()=>f.call('FILL',{quantity:2,receipt:'stable',...extra}),/RECEIPT_CONFLICT/);
 assert.deepEqual(f.money(),before);assert.equal(f.row().quantity,8);
}finally{f.cleanup()}});
test('over-half, zero and pre-target reports cannot change the ledger',{skip},()=>{const f=fixture();try{
 const before=f.money();for(const quantity of [0,-1,6,'NaN','Infinity'])assert.throws(()=>f.call('FILL',{quantity,receipt:'bad'}),/HALF_FILL_QUANTITY_REQUIRED/);
 assert.throws(()=>f.call('FILL',{quantity:1,price:109,receipt:'early'}),/ONE_R_NOT_REACHED/);assert.deepEqual(f.money(),before);assert.equal(f.row().quantity,10);
}finally{f.cleanup()}});
test('foreign account, manual strategy and mixed holdings are refused',{skip},()=>{const f=fixture();try{
 assert.throws(()=>f.call('EVALUATE',{user:'ac000000-0000-0000-0000-000000000099'}),/INDEPENDENT_ACCOUNT_REQUIRED/);
 f.q(`UPDATE paper_positions SET strategy_id='manual' WHERE id='${f.id}'`);assert.throws(()=>f.call('EVALUATE'),/EXACT_OWNED_PAPER_POSITION_REQUIRED/);
 f.q(`UPDATE paper_positions SET strategy_id='${P.id}' WHERE id='${f.id}'`);f.open('manual');const before=f.money();assert.throws(()=>f.call('FILL',{quantity:5,receipt:'mixed'}),/MIXED_HOLDING_REFUSED/);assert.deepEqual(f.money(),before);
}finally{f.cleanup()}});
test('a manual other-symbol holding is not changed by the owned PAPER half exit',{skip},async()=>{const f=fixture();try{
 const manual=f.open('manual','ETHUSDT');const before=f.q(`SELECT row_to_json(p) FROM paper_positions p WHERE id='${manual}'`)[0];
 assert.equal((await run(f.client,f.scope,f.quote(),f.broker(5))).code,'PAPER_STOP_UPDATED');
 assert.equal(f.q(`SELECT row_to_json(p) FROM paper_positions p WHERE id='${manual}'`)[0],before);
}finally{f.cleanup()}});
test('failed protection keeps half settlement and original stop for safe retry',{skip},async()=>{const f=fixture();try{
 f.q(`CREATE FUNCTION reject_half_stop() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.stop_loss>OLD.stop_loss THEN RAISE EXCEPTION 'fixture protection failure'; END IF; RETURN NEW; END$$; CREATE TRIGGER reject_half_stop BEFORE UPDATE ON paper_positions FOR EACH ROW EXECUTE FUNCTION reject_half_stop()`);
 const r=await run(f.client,f.scope,f.quote(),f.broker(5));assert.equal(r.code,'PROTECTION_FAILED');assert.equal(r.halfFillRecorded,true);assert.equal(f.plan().filled,5);assert.equal(f.plan().stop_updated,false);assert.equal(f.row().quantity,5);assert.equal(f.row().stop_loss,90);
 const once=f.money();f.q('DROP TRIGGER reject_half_stop ON paper_positions');assert.equal((await run(f.client,f.scope,f.quote(),f.broker())).code,'PAPER_STOP_UPDATED');assert.deepEqual(f.money(),once);
}finally{f.cleanup()}});
test('unsafe break-even price asks for exit instead of moving stop above market',{skip},()=>{const f=fixture();try{f.call('FILL',{quantity:5,receipt:'half'});assert.equal(f.call('PROTECT',{price:100}).code,'EXIT_REQUIRED');assert.equal(f.row().stop_loss,90);assert.equal(f.plan().stop_updated,false);}finally{f.cleanup()}});
test('a later manual stop change is visible and not overwritten or called protected',{skip},async()=>{const f=fixture();try{
 assert.equal((await run(f.client,f.scope,f.quote(),f.broker(5))).code,'PAPER_STOP_UPDATED');f.q(`UPDATE paper_positions SET stop_loss=95 WHERE id='${f.id}'`);
 const once=f.money();assert.equal((await run(f.client,f.scope,f.quote(),f.broker())).code,'PROTECTION_CHANGED');assert.equal(f.row().stop_loss,95);assert.deepEqual(f.money(),once);
}finally{f.cleanup()}});
test('stale or future prices fail closed and ordinary authenticated clients have no write access',{skip},()=>{const f=fixture();try{
 for(const at of [new Date(Date.now()-61000).toISOString(),new Date(Date.now()+61000).toISOString()])assert.throws(()=>f.call('EVALUATE',{at}),/FRESH_PRICE_REQUIRED/);
 assert.throws(()=>f.q(`SET ROLE authenticated; SELECT paper_half_spot_step('${uid}','${f.account}','${f.id}','EVALUATE',110,clock_timestamp())`),/permission denied/);
 assert.throws(()=>f.q('SET ROLE authenticated; SELECT * FROM paper_half_spot_plans'),/permission denied/);
}finally{f.cleanup()}});
test('committed partial fill survives actual database restart',{skip:skip||(!restartCommand()?'TEN_SLOT_PG_RESTART absent':false)},async()=>{const f=fixture();try{
 f.call('FILL',{quantity:1,receipt:'before-restart'});restartCluster();assert.equal(f.plan().filled,1);assert.equal(f.row().quantity,9);
 const after=await run(f.client,f.scope,{price:'110',at:new Date().toISOString()},f.broker(4));assert.equal(after.code,'PAPER_STOP_UPDATED');assert.equal(f.plan().filled,5);
}finally{f.cleanup()}});
test('two real database sessions with the same receipt settle once under the account lock',{skip},async()=>{const f=fixture();try{
 const sql=`SELECT paper_half_spot_step('${uid}','${f.account}','${f.id}','FILL',110,'${f.at}',5,'concurrent')`;
 const a=psqlSpawn(target,f.db,[sql]),b=psqlSpawn(target,f.db,[sql]);
 const both=await Promise.all([a.done,b.done]);assert.ok(both.every(x=>x.code===0),JSON.stringify(both));
 assert.equal(f.plan().filled,5);assert.equal(f.row().quantity,5);assert.equal(f.money().pnl,49.475);
 assert.equal(f.q(`SELECT count(*) FROM paper_sell_events WHERE paper_account_id='${f.account}'`)[0],'1');
}finally{f.cleanup()}});
test('checked full close refuses its earlier snapshot after a half receipt settles',{skip},async()=>{const f=fixture();try{
 const proxy={...f.client,async rpc(name,a){if(name==='paper_settle_close_checked')f.call('FILL',{quantity:5,receipt:'interleaved'});return f.client.rpc(name,a);}};
 const stale=await closePaperPosition(proxy,f.id,110,'MANUAL');assert.equal(stale.ok,false);assert.match(stale.error,/snapshot_changed/);
 assert.equal(f.row().quantity,5);assert.equal(f.row().status,'open');assert.equal(f.money().pnl,49.475);
 assert.equal((await closePaperPosition(f.client,f.id,110,'MANUAL')).ok,true);assert.equal(f.money().balance,20098.95);
}finally{f.cleanup()}});
test('ten independent accounts execute their own half and protection, without crossing slots',{skip},async()=>{const f=fixture();try{
 const scopes=[f.scope];for(let i=1;i<10;i++){const account=f.q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance) VALUES('${uid}',false,20000,20000) RETURNING id`)[0];scopes.push({userId:uid,accountId:account,positionId:f.open(P.id,'BTCUSDT',10,account)});}
 for(const scope of scopes){const r=await run(f.client,scope,{price:'110',at:new Date().toISOString()},f.broker(5));assert.equal(r.code,'PAPER_STOP_UPDATED');}
 assert.equal(f.q('SELECT count(*) FROM paper_half_spot_plans WHERE filled=target AND stop_updated')[0],'10');
 assert.equal(f.q('SELECT count(*) FROM paper_positions WHERE quantity=5 AND stop_loss>100')[0],'10');
 assert.equal(f.q('SELECT count(*) FROM paper_accounts WHERE total_pnl=49.475 AND trade_count=0')[0],'10');
}finally{f.cleanup()}});
test('actual supabase-js -> official PostgREST -> canonical PAPER money ledger',
 {skip:skip||(!process.env.PAPER_AUTO_POSTGREST_BIN?'PAPER_AUTO_POSTGREST_BIN absent':false)},async()=>{
 const f=fixture(),dir=mkdtempSync(resolve(tmpdir(),'half-http-'));let child;
 try{
  f.q('GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role');
  const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const port=s.address().port;await new Promise(r=>s.close(r));
  const url=new URL(target.url);url.pathname='/'+f.db;const secret='offline-paper-half-spot-fixture-jwt-secret-32';
  writeFileSync(resolve(dir,'pgrst.conf'),`db-uri = "${url}"\ndb-schemas = "public"\ndb-anon-role = "anon"\njwt-secret = "${secret}"\nserver-host = "127.0.0.1"\nserver-port = ${port}\n`);
  child=spawn(process.env.PAPER_AUTO_POSTGREST_BIN,[resolve(dir,'pgrst.conf')],{stdio:'ignore'});
  let ready=false;for(let i=0;i<200;i++){try{if((await fetch(`http://127.0.0.1:${port}/`)).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,30))}assert.ok(ready);
  const b64=v=>Buffer.from(JSON.stringify(v)).toString('base64url'),unsigned=b64({alg:'HS256',typ:'JWT'})+'.'+b64({role:'service_role',exp:Math.floor(Date.now()/1000)+600});
  const jwt=unsigned+'.'+createHmac('sha256',secret).update(unsigned).digest('base64url');
  const sb=require('@supabase/supabase-js').createClient(`http://127.0.0.1:${port}`,jwt,{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:(u,o)=>fetch(String(u).replace('/rest/v1',''),o)}});
  const account=f.q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance) VALUES('${uid}',false,20000,20000) RETURNING id`)[0];
  const opened=await entry(sb,{userId:uid,accountId:account},{mode:'PAPER',receiptId:'http-entry',symbol:'BTCUSDT',quantity:'10',price:'100',at:new Date().toISOString()},'90');assert.equal(opened.code,'OPENED');
  const scope={userId:uid,accountId:account,positionId:opened.positionId};let serial=0;
  const broker=quantity=>({mode:'PAPER',async fill(r){return{mode:'PAPER',requestId:r.requestId,receiptId:'http-'+(++serial),quantity,price:'110',at:new Date().toISOString()}}});
  assert.equal((await run(sb,scope,{price:'110',at:new Date().toISOString()},broker('1'))).code,'PARTIAL');
  assert.equal((await run(sb,scope,{price:'110',at:new Date().toISOString()},broker('4'))).code,'PAPER_STOP_UPDATED');
  assert.equal(f.q(`SELECT quantity=5 FROM paper_positions WHERE id='${opened.positionId}'`)[0],'t');
  assert.equal((await closePaperPosition(sb,opened.positionId,110,'MANUAL')).ok,true);
  const money=JSON.parse(f.q(`SELECT json_build_object('balance',balance,'pnl',total_pnl,'fees',total_fees,'trades',trade_count) FROM paper_accounts WHERE id='${account}'`)[0]);assert.equal(money.balance,20098.95);
  console.log(JSON.stringify({actualHttp:true,canonicalPaperLedger:true,syntheticAuthAndFills:true,entry:true,halfFilled:5,remainingClosed:5,money,venueOrders:0,productionWrites:0}));
 }finally{if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(r=>child.once('close',r))}rmSync(dir,{recursive:true,force:true});f.cleanup()}
});
