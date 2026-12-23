// Real production close module + canonical SQL. Loopback scratch databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,readdirSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {createServer,request as httpRequest} from 'node:http';
import {createHmac} from 'node:crypto';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {pgTarget,createScratchDb,dropScratchDb,psql,psqlFile,psqlSpawn,restartCluster,restartCommand} from './ten-slot-pg.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'), sourceRoot=process.env.PAPER_CLOSE_SOURCE_ROOT||root;
const require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f}).outputText,f);
const {closePaperPosition}=require(resolve(sourceRoot,'src/lib/engine/paperStore.ts'));
const {computeClose}=require(resolve(root,'src/lib/engine/paperExecution.ts'));
const target=pgTarget(),skip=target.ok?false:target.reason;
const files=readdirSync(resolve(root,'supabase/migrations'));
const ids=[10,25,33,71,72,74,75,81,82,83,84,85,86,87,88];
const migrations=ids.map(id=>resolve(root,'supabase/migrations',files.find(n=>n.startsWith(String(id).padStart(3,'0')+'_'))));
migrations.push(resolve(root,'supabase/migrations',files.find(n=>n.endsWith('_paper_close_snapshot.sql'))));
const lit=v=>v==null?'NULL':"'"+String(typeof v==='object'?JSON.stringify(v):v).replaceAll("'","''")+"'";
const uid='ab000000-0000-0000-0000-000000000017';
function fixture({entryFee=.5,side='LONG',quantity=10,installSnapshot=true}={}){
 const db=createScratchDb(target,'close_snapshot',installSnapshot?migrations:migrations.slice(0,-1)),q=(sql,options)=>psql(target,db,sql,options);
 q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance,started_at) VALUES('${uid}',true,10000,10000,now())`);
 const account=q(`SELECT id FROM paper_accounts WHERE user_id='${uid}'`)[0];
 const opened=JSON.parse(q(`SELECT row_to_json(v) FROM paper_open_position('${uid}','snapshot-entry','manual-partial',NULL,'BTCUSDT','SPOT','${side}',100,100,${quantity},${quantity*100},1,${quantity*100},90,NULL,0,${entryFee},'ISOLATED',clock_timestamp(),'${account}') v`)[0]);
 assert.equal(opened.status,'OPENED');const id=opened.position_id;
 const row=(pid=id)=>JSON.parse(q(`SELECT row_to_json(p) FROM paper_positions p WHERE id='${pid}'`)[0]);
 const money=()=>JSON.parse(q(`SELECT json_build_object('balance',balance,'fees',total_fees,'pnl',total_pnl,'trades',trade_count) FROM paper_accounts WHERE id='${account}'`)[0]);
 const snapshot=(pid=id)=>JSON.parse(q(`SELECT paper_close_snapshot('${pid}')`)[0]);
 const sell=(price=110,fee=.0005)=>JSON.parse(q(`SELECT row_to_json(v) FROM paper_sell_holding('${uid}','${account}','SPOT','BTCUSDT',50,NULL,${price},${fee},'snapshot-partial',clock_timestamp()) v`)[0]);
 const settle=a=>q(`SELECT row_to_json(v) FROM paper_settle_close_checked(${['p_position_id','p_exit_price','p_exit_reason','p_exit_fee','p_gross_pnl','p_realized_pnl','p_pnl_pct','p_event_effective_at','p_expected_snapshot'].map(k=>lit(a[k])).join(',')}) v`);
 function client(beforeSettle=()=>{},targetId=id){return{from(table){assert.equal(table,'paper_positions');return{select(){return this},eq(k,v){assert.equal(k,'id');assert.equal(v,targetId);return this},async maybeSingle(){return{data:row(targetId),error:null}}}},async rpc(name,a){try{
   if(name==='paper_close_snapshot')return{data:snapshot(a.p_position_id),error:null};
   assert.ok(['paper_settle_close_checked','paper_settle_close'].includes(name));beforeSettle();
   const sqlArgs=['p_position_id','p_exit_price','p_exit_reason','p_exit_fee','p_gross_pnl','p_realized_pnl','p_pnl_pct','p_event_effective_at',...(name.endsWith('_checked')?['p_expected_snapshot']:[])];
   const data=JSON.parse(q(`SELECT row_to_json(v) FROM ${name}(${sqlArgs.map(k=>lit(a[k])).join(',')}) v`)[0]);return{data:[data],error:null};
  }catch(e){return{data:null,error:{message:String(e.message)}}}}}}
 const args=(snap,exit=110)=>{const p=snap.position,c=computeClose({side:p.side,fillPrice:Number(p.fill_price),quantity:Number(p.quantity),margin:Number(p.margin),entryFee:Number(p.remaining_entry_fee_basis)},exit,'MANUAL',{feeRatePct:.05});return{p_position_id:id,p_exit_price:c.exitPrice,p_exit_reason:c.exitReason,p_exit_fee:c.exitFee,p_gross_pnl:c.grossPnl,p_realized_pnl:c.realizedPnl,p_pnl_pct:c.pnlPct,p_event_effective_at:new Date().toISOString(),p_expected_snapshot:snap.snapshot}};
 return{db,q,id,account,row,money,snapshot,sell,settle,client,args,cleanup:()=>dropScratchDb(target,db)};
}
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-7,`${a} != ${b}`);
for(const scenario of [{name:'profitable LONG',exit:110,entryFee:.5,fee:.05},{name:'zero entry fee at entry price',exit:100,entryFee:0,fee:.05},{name:'zero price delta and all fees zero',exit:100,entryFee:0,fee:0}])test(`partial sell after close snapshot: ${scenario.name}`,{skip},async()=>{
 const f=fixture(scenario);try{let injected=false;const stale=await closePaperPosition(f.client(()=>{if(!injected){injected=true;assert.equal(f.sell(scenario.exit,scenario.fee/100).out_status,'SOLD')}}),f.id,scenario.exit,'MANUAL',scenario.fee);
 assert.equal(stale.ok,false,'a stale close must not credit its original quantity');assert.match(stale.error,/snapshot_changed/);assert.equal(Number(f.row().quantity),5);assert.equal(f.money().trades,0);
 const retry=await closePaperPosition(f.client(),f.id,scenario.exit,'MANUAL',scenario.fee);assert.equal(retry.ok,true);
 const expected=(scenario.exit-100)*10-scenario.entryFee-scenario.exit*10*scenario.fee/100;
 near(f.money().balance,10000+expected);near(f.money().pnl,expected);near(f.money().fees,scenario.entryFee+scenario.exit*10*scenario.fee/100);assert.equal(f.money().trades,1);
 const before=f.money();const duplicate=await closePaperPosition(f.client(),f.id,scenario.exit,'MANUAL',scenario.fee);assert.equal(duplicate.ok,false);assert.deepEqual(f.money(),before);
 console.log(JSON.stringify({case:scenario.name,staleRejected:true,money:f.money(),expectedBalance:10000+expected}));
 }finally{f.cleanup()}
});
test('account lock wait rechecks snapshot after the partial sell commits',{skip},async()=>{
 const f=fixture();try{const a=f.args(f.snapshot());const holder=psqlSpawn(target,f.db,['BEGIN',`SELECT id FROM paper_accounts WHERE id='${f.account}' FOR UPDATE`,`SELECT pg_sleep(1) /*snapshot-lock-holder*/`,`SELECT * FROM paper_sell_holding('${uid}','${f.account}','SPOT','BTCUSDT',50,NULL,110,.0005,'lock-partial',clock_timestamp())`,'COMMIT']);
 let locked=false;for(let i=0;i<50;i++){locked=f.q("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event='PgSleep' AND query LIKE '%snapshot-lock-holder%')")[0]==='t';if(locked)break;await new Promise(r=>setTimeout(r,10));}assert.ok(locked,'holder must own account lock before close starts');
 assert.throws(()=>f.settle(a),/snapshot_changed/);assert.equal((await holder.done).code,0);assert.equal(f.row().status,'open');assert.equal(Number(f.row().quantity),5);assert.equal(f.money().trades,0);
 assert.equal((await closePaperPosition(f.client(),f.id,110,'MANUAL')).ok,true);near(f.money().balance,10098.95);
 }finally{f.cleanup()}
});
test('exact decimal token rejects a change smaller than JavaScript precision',{skip},()=>{
 const f=fixture();try{f.q(`UPDATE paper_positions SET quantity=.10000000000000000001 WHERE id='${f.id}'`);const snap=f.snapshot();assert.equal(snap.snapshot.quantity,'0.10000000000000000001');
 f.q(`UPDATE paper_positions SET quantity=.10000000000000000002 WHERE id='${f.id}'`);assert.equal(Number(snap.snapshot.quantity),Number(f.row().quantity));assert.throws(()=>f.settle(f.args(snap)),/snapshot_changed/);assert.equal(f.row().status,'open');assert.equal(f.money().trades,0);
 }finally{f.cleanup()}
});
for(const [field,value] of [['remaining_entry_fee_basis','.1'],['margin','500'],['notional','500']])test(`changed ${field} rejects stale money`,{skip},()=>{const f=fixture();try{const a=f.args(f.snapshot());f.q(`UPDATE paper_positions SET ${field}=${value} WHERE id='${f.id}'`);assert.throws(()=>f.settle(a),/snapshot_changed/);assert.equal(f.row().status,'open');assert.equal(f.money().trades,0);}finally{f.cleanup()}});
test('failed money write rolls position and all settlement effects back',{skip},async()=>{
 const f=fixture();try{f.q('ALTER TABLE paper_accounts ADD CONSTRAINT fixture_balance_cap CHECK (balance <= 10000)');const before=f.money(),failed=await closePaperPosition(f.client(),f.id,110,'MANUAL');assert.equal(failed.ok,false);assert.equal(f.row().status,'open');assert.deepEqual(f.money(),before);
 assert.equal(f.q(`SELECT count(*) FROM paper_challenge_cashflows WHERE source_event_id='${f.id}' AND source_event_type='POSITION_CLOSE'`)[0],'0');f.q('ALTER TABLE paper_accounts DROP CONSTRAINT fixture_balance_cap');assert.equal((await closePaperPosition(f.client(),f.id,110,'MANUAL')).ok,true);near(f.money().balance,10098.95);
 }finally{f.cleanup()}
});
test('owner/account mismatch and foreign token cannot settle',{skip},()=>{
 const f=fixture();try{const a=f.args(f.snapshot());a.p_expected_snapshot.user_id='ab000000-0000-0000-0000-000000000099';assert.throws(()=>f.settle(a),/snapshot_changed/);assert.equal(f.money().trades,0);
 assert.throws(()=>f.q(`UPDATE paper_accounts SET user_id='ab000000-0000-0000-0000-000000000099' WHERE id='${f.account}'`),/foreign key constraint/);assert.equal(f.row().status,'open');
 }finally{f.cleanup()}
});
test('anonymous/authenticated cannot call server-only guard; invoker security retained',{skip},()=>{
 const f=fixture();try{for(const role of ['anon','authenticated']){const r=f.q(`SET ROLE ${role}; SELECT paper_close_snapshot('${f.id}')`,{expectError:true});assert.match(r.error,/permission denied/)}
 assert.equal(f.q("SELECT bool_and(NOT prosecdef) FROM pg_proc WHERE proname IN ('paper_close_snapshot','paper_close_snapshot_key','paper_settle_close_checked')")[0],'t');
 assert.equal(f.q("SELECT has_function_privilege('service_role','public.paper_close_snapshot(uuid)','EXECUTE')")[0],'t');
 }finally{f.cleanup()}
});
test('missing expected snapshot is rejected without changing account',{skip},()=>{const f=fixture();try{const a=f.args(f.snapshot());delete a.p_expected_snapshot;assert.throws(()=>f.settle(a),/snapshot_required/);assert.equal(f.money().trades,0);assert.equal(f.row().status,'open')}finally{f.cleanup()}});
test('committed partial sell survives actual PG restart, remaining close settles once',{skip:skip||(!restartCommand()?'TEN_SLOT_PG_RESTART is absent':false)},async()=>{
 const f=fixture();try{f.sell();restartCluster();const r=await closePaperPosition(f.client(),f.id,110,'MANUAL');assert.equal(r.ok,true);near(f.money().balance,10098.95);assert.equal(f.money().trades,1);assert.equal((await closePaperPosition(f.client(),f.id,110,'MANUAL')).ok,false);near(f.money().balance,10098.95);
 }finally{f.cleanup()}
});

for(const [field,value] of [['fill_price','101'],['leverage','2']])test(`immutable ${field} cannot change and a forged token is rejected`,{skip},()=>{const f=fixture();try{const a=f.args(f.snapshot());assert.throws(()=>f.q(`UPDATE paper_positions SET ${field}=${value} WHERE id='${f.id}'`),/원 체결 증거/);a.p_expected_snapshot[field]=value;assert.throws(()=>f.settle(a),/snapshot_changed/);assert.equal(f.row().status,'open');assert.equal(f.money().trades,0);}finally{f.cleanup()}});

test('ten explicit PAPER accounts keep their lot, balance and retry effects separate',{skip},async()=>{
 const f=fixture();try{const accounts=[{account:f.account,id:f.id}];
 for(let i=1;i<10;i++){
 const account=f.q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance,started_at) VALUES('${uid}',false,10000,10000,now()) RETURNING id`)[0];
 const opened=JSON.parse(f.q(`SELECT row_to_json(v) FROM paper_open_position('${uid}','isolated-entry-${i}','independent-test',NULL,'BTCUSDT','SPOT','LONG',100,100,10,1000,1,1000,90,NULL,0,.5,'ISOLATED',clock_timestamp(),'${account}') v`)[0]);assert.equal(opened.status,'OPENED');accounts.push({account,id:opened.position_id});}
 const stale=await closePaperPosition(f.client(()=>f.sell()),f.id,110,'MANUAL');assert.equal(stale.ok,false);
 for(const a of accounts.slice(1)){const r=await closePaperPosition(f.client(()=>{},a.id),a.id,110,'MANUAL');assert.equal(r.ok,true);const duplicate=await closePaperPosition(f.client(()=>{},a.id),a.id,110,'MANUAL');assert.equal(duplicate.ok,false)}
 assert.equal(f.row().status,'open');assert.equal(Number(f.row().quantity),5);assert.equal(f.money().trades,0);
 assert.equal((await closePaperPosition(f.client(),f.id,110,'MANUAL')).ok,true);
 const money=f.q(`SELECT json_build_object('balance',balance,'pnl',total_pnl,'fees',total_fees,'trades',trade_count) FROM paper_accounts WHERE user_id='${uid}'`).map(JSON.parse);
 assert.equal(money.length,10);for(const a of money){near(a.balance,10098.95);near(a.pnl,98.95);near(a.fees,1.05);assert.equal(a.trades,1)}
 // These are ten isolated account fixtures, not ten operating V2 slots/bots.
 }finally{f.cleanup()}
});


async function openPostgrest(f,{injectPartial=false}={}) {
 const dir=mkdtempSync(resolve(tmpdir(),'close-http-'));let child,proxy,injected=false;
 const close=async()=>{if(proxy)await new Promise(r=>proxy.close(r));if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(r=>child.once('close',r))}rmSync(dir,{recursive:true,force:true})};
 try {
  f.q('GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role');
  const portServer=createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r=>portServer.close(r));
  const url=new URL(target.url);url.pathname='/'+f.db;
  const secret='local-synthetic-paper-snapshot-jwt-secret-at-least-32-chars';
  const config=resolve(dir,'postgrest.conf');writeFileSync(config,`db-uri = "${url}"\ndb-schemas = "public"\ndb-anon-role = "anon"\njwt-secret = "${secret}"\ndb-channel-enabled = true\nserver-host = "127.0.0.1"\nserver-port = ${port}\n`);
  let log='';child=spawn(process.env.PAPER_AUTO_POSTGREST_BIN,[config],{stdio:['ignore','pipe','pipe']});child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
  let ready=false;for(let i=0;i<200;i++){try{const r=await fetch(`http://127.0.0.1:${port}/`);if(r.ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,50))}assert.ok(ready,log.slice(-1000));
  proxy=createServer((req,res)=>{if(injectPartial&&req.method==='POST'&&req.url.includes('paper_settle_close_checked')&&!injected){injected=true;f.sell()}
   const upstream=httpRequest({hostname:'127.0.0.1',port,path:req.url.replace(/^\/rest\/v1/,''),method:req.method,headers:{...req.headers,host:`127.0.0.1:${port}`}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res)});upstream.on('error',e=>{res.writeHead(502);res.end(String(e))});req.pipe(upstream)});
  await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
  const b64=v=>Buffer.from(JSON.stringify(v)).toString('base64url'),unsigned=b64({alg:'HS256',typ:'JWT'})+'.'+b64({role:'service_role',exp:Math.floor(Date.now()/1000)+600});const jwt=unsigned+'.'+createHmac('sha256',secret).update(unsigned).digest('base64url');
  const {createClient}=require('@supabase/supabase-js');const sb=createClient(`http://127.0.0.1:${proxy.address().port}`,jwt,{auth:{persistSession:false,autoRefreshToken:false}});
  return{sb,close,wasInjected:()=>injected};
 }catch(e){await close();throw e}
}
const httpSkip=skip||(!process.env.PAPER_AUTO_POSTGREST_BIN?'PAPER_AUTO_POSTGREST_BIN is absent':false);
test('actual supabase-js -> PostgREST -> PG rejects stale close and retries the remaining lot',{skip:httpSkip},async()=>{
 const f=fixture();let api;try{
  api=await openPostgrest(f,{injectPartial:true});const sb=api.sb;
  const rejected=await closePaperPosition(sb,f.id,110,'MANUAL');assert.equal(rejected.ok,false);assert.match(rejected.error,/snapshot_changed/);assert.equal(api.wasInjected(),true);assert.equal(Number(f.row().quantity),5);
  const retried=await closePaperPosition(sb,f.id,110,'MANUAL');assert.equal(retried.ok,true);near(f.money().balance,10098.95);near(f.money().pnl,98.95);near(f.money().fees,1.05);assert.equal(f.money().trades,1);
  const before=f.money();assert.equal((await closePaperPosition(sb,f.id,110,'MANUAL')).ok,false);assert.deepEqual(f.money(),before);
  console.log(JSON.stringify({actualHttp:true,fixtureAuth:true,staleRejected:true,remainingClosed:true,money:f.money(),productionWrites:0}));
 }finally{await api?.close();f.cleanup()}
});
test('migration-first rollout refreshes an already running PostgREST cache before new code closes',{skip:httpSkip},async()=>{
 const f=fixture({installSnapshot:false});let api;try{
  api=await openPostgrest(f);const before=f.money();
  const unavailable=await closePaperPosition(api.sb,f.id,110,'MANUAL');assert.equal(unavailable.ok,false);assert.match(unavailable.error,/paper_close_snapshot/);assert.equal(f.row().status,'open');assert.deepEqual(f.money(),before);
  psqlFile(target,f.db,migrations.at(-1));assert.deepEqual(f.money(),before,'function installation must not change money');
  let available=false;for(let i=0;i<60;i++){const r=await api.sb.rpc('paper_close_snapshot',{p_position_id:f.id});if(!r.error&&r.data?.snapshot){available=true;break}await new Promise(r=>setTimeout(r,50))}
  assert.equal(available,true,'catalog presence alone is not an HTTP schema cache readback');
  assert.equal((await closePaperPosition(api.sb,f.id,110,'MANUAL')).ok,true);near(f.money().balance,10098.95);near(f.money().pnl,98.95);assert.equal(f.money().trades,1);
  console.log(JSON.stringify({rollingInstallation:true,missingMigrationNoMoneyWrite:true,postgrestAlreadyRunning:true,httpReadback:true,money:f.money()}));
 }finally{await api?.close();f.cleanup()}
});
