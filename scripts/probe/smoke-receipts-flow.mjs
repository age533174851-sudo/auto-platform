// Production Next GET -> owner auth fixture -> real supabase-js/PostgREST/PG ->
// actual signer -> synthetic Binance GETs. Never connects to production data.
import assert from 'node:assert/strict';
import {createServer,request as proxyRequest} from 'node:http';
import {spawn} from 'node:child_process';
import {createCipheriv,createHmac,randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync,openSync} from 'node:fs';
import {join,resolve} from 'node:path';import{tmpdir}from'node:os';
import {pgTarget,createScratchDb,dropScratchDb,psql,psqlFile} from '../ten-slot-pg.mjs';
import {probeSession} from './lib/auth.mjs';
const root=resolve(import.meta.dirname,'../..'),target=pgTarget();assert.ok(target.ok,target.reason);assert.ok(process.env.PAPER_AUTO_POSTGREST_BIN);
const dir=mkdtempSync(join(tmpdir(),'btc-receipts-api-')),db=createScratchDb(target,'btc_receipts_api',[join(root,'supabase/migrations/052_smoke_tests.sql')]);
const q=sql=>psql(target,db,sql),lit=v=>"'"+String(typeof v==='object'?JSON.stringify(v):v).replaceAll("'","''")+"'";
const session=probeSession(),uid=session.user.id,other='00000000-0000-4000-8000-000000000002',cid='cc000000-0000-4000-8000-000000000001',foreignCid='cc000000-0000-4000-8000-000000000002',id='abcdef56-7800-4000-8000-000000000001';
const ids={entry:'90071992547409931',exit:'90071992547409940',algo:'90071992547409930'},client='smo-abcdef5678BTCUSDE0',baseMs=Date.now()-300000;
q(`CREATE TABLE auth.users(id uuid PRIMARY KEY);INSERT INTO auth.users VALUES('${uid}'),('${other}')`);
for(const f of ['004_exchange_connections.sql','063_exchange_connections_drift.sql','012_live_orders.sql'])psqlFile(target,db,join(root,'supabase/migrations',f));
const encryption=randomBytes(32).toString('hex'),key=createHmac('sha256','traigo-key-derivation').update(encryption).digest(),iv=randomBytes(16),cipher=createCipheriv('aes-256-gcm',key,iv),encrypted=Buffer.concat([cipher.update('fixture-secret'),cipher.final()]),enc=[iv,cipher.getAuthTag(),encrypted].map(x=>x.toString('hex')).join(':');
const spec={clientAlgoId:'smo-abcdef5678BTCUSDS0',kind:'STOP_MARKET',closeSide:'SELL',trigger:61000};
const steps={FILL:{state:'FAIL',note:'historical UNKNOWN must remain unchanged'},_binanceBtcAlgo:{stopSpec:spec,stop:{...spec,algoId:ids.algo}},_btcSmokeCloseIntent:{version:1,clientOrderId:'smo-abcdef5678BTCUSDX0',orderId:ids.exit,quantity:'0.002',side:'SELL',symbol:'BTCUSDT',reduceOnly:true,recordedAt:new Date(baseMs+4500).toISOString(),phase:'SUBMISSION_UNCONFIRMED'}};
q(`GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
 INSERT INTO exchange_connections(id,user_id,exchange_id,api_key,api_secret_enc,is_testnet) VALUES('${cid}','${uid}','binance','fixture-key',${lit(enc)},true),('${foreignCid}','${other}','binance','foreign-fixture-key',${lit(enc)},true);
 INSERT INTO smoke_tests(id,user_id,connection_id,symbol,side,mode,margin_usd,leverage,hold_min,state,verdict,client_order_id,entry_order_id,entry_qty,created_at,updated_at,steps)
 VALUES('${id}','${uid}','${cid}','BTCUSDT','LONG','TESTNET',20,10,10,'UNKNOWN','UNKNOWN','${client}','${ids.entry}',0.002,${lit(new Date(baseMs).toISOString())},${lit(new Date(baseMs).toISOString())},${lit(steps)}::jsonb)`);
const reserved=new Set([22,8000,8001,8080,8081,8082,8083,8085,9222,31460,50002]);
async function port(){for(;;){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));if(!reserved.has(p)){reserved.add(p);return p}}}
const restPort=await port(),gatewayPort=await port(),webPort=await port(),secret=randomBytes(32).toString('hex'),b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),claims=b64({alg:'HS256',typ:'JWT'})+'.'+b64({role:'service_role',exp:Math.floor(Date.now()/1000)+3600}),jwt=claims+'.'+createHmac('sha256',secret).update(claims).digest('base64url');
const dbUrl=new URL(target.url);dbUrl.pathname='/'+db;writeFileSync(join(dir,'rest.conf'),`db-uri = "${dbUrl}"\ndb-schemas = "public"\ndb-anon-role = "anon"\njwt-secret = "${secret}"\nserver-host = "127.0.0.1"\nserver-port = ${restPort}\n`);
const control=join(dir,'control.json'),callsFile=join(dir,'venue.jsonl'),barrier=join(dir,'hold');writeFileSync(callsFile,'');writeFileSync(control,JSON.stringify({mode:'full',baseMs,ids}));
const preload=join(dir,'fixture.cjs');
writeFileSync(preload,`// Test-only build cache policy; leaves source/runtime decisions intact.
const config=require(${JSON.stringify(join(root,'next.config.js'))}),previous=config.webpack;
config.webpack=(input,context)=>{const output=previous?previous(input,context):input;output.cache=false;return output;};
const fs=require('node:fs'),crypto=require('node:crypto'),assert=require('node:assert/strict'),original=fetch;
globalThis.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url||String(input));
if(u.hostname==='demo-fapi.binance.com'){
 const method=init?.method||input.method||'GET',headers=new Headers(init?.headers||input.headers);assert.equal(method,'GET');assert.ok(!init?.body);assert.equal(headers.get('X-MBX-APIKEY'),'fixture-key');
 const signature=u.searchParams.get('signature');u.searchParams.delete('signature');assert.equal(signature,crypto.createHmac('sha256','fixture-secret').update(u.searchParams.toString()).digest('hex'));
 const c=JSON.parse(fs.readFileSync(${JSON.stringify(control)},'utf8')),p=Object.fromEntries(u.searchParams);fs.appendFileSync(${JSON.stringify(callsFile)},JSON.stringify({method,path:u.pathname,orderId:p.orderId,algoId:p.algoId,origClientOrderId:p.origClientOrderId})+'\\n');
 for(let n=0;fs.existsSync(${JSON.stringify(barrier)})&&n<1000;n++)await new Promise(r=>setTimeout(r,10));
 if(c.mode==='http403')return Response.json({code:-2015,msg:'fixture-secret signature deliberately hidden'},{status:403});
 if(c.mode==='missingOrder'&&u.pathname==='/fapi/v1/order')return Response.json({code:-2013},{status:404});
 const x=p.orderId===c.ids.exit||p.origClientOrderId==='smo-abcdef5678BTCUSDX0',partial=c.mode===(x?'partialExit':'partialEntry'),t=c.baseMs;let data;
 if(u.pathname==='/fapi/v1/algoOrder')data={algoId:c.ids.algo,clientAlgoId:'smo-abcdef5678BTCUSDS0',algoType:'CONDITIONAL',orderType:'STOP_MARKET',symbol:'BTCUSDT',side:'SELL',positionSide:'BOTH',closePosition:true,triggerTime:t+5000,actualOrderId:c.ids.exit};
 else if(u.pathname==='/fapi/v1/order')data={orderId:x?c.ids.exit:c.ids.entry,clientOrderId:x?'smo-abcdef5678BTCUSDX0':'smo-abcdef5678BTCUSDE0',symbol:'BTCUSDT',side:x?'SELL':'BUY',positionSide:'BOTH',reduceOnly:x,status:partial?'PARTIALLY_FILLED':'FILLED',executedQty:partial?'0.001':'0.002',time:t+(x?5000:1000),updateTime:t+(x?5400:1400)};
 else if(u.pathname==='/fapi/v1/userTrades')data=c.mode==='emptyTrades'?[]:[{id:x?'90071992547409942':'90071992547409941',orderId:c.mode==='foreignTrade'?'77':x?c.ids.exit:c.ids.entry,symbol:'BTCUSDT',side:x?'SELL':'BUY',positionSide:'BOTH',buyer:!x,qty:partial?'0.001':'0.002',price:'62000',time:t+(x?5200:1200)}];
 else throw Error('unexpected venue GET');
 return new Response(JSON.stringify(data).replace(/"(orderId|id|algoId)":"(\\d{17,20})"/g,'"$1":$2'),{headers:{'content-type':'application/json'}});
}
if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw Error('External network blocked in receipt fixture');return original(input,init);};`);
let rest,web,gateway;const trace=[],results=[];
const mode=value=>{writeFileSync(control,JSON.stringify({mode:value,baseMs,ids}));writeFileSync(callsFile,'');};
const venue=()=>readFileSync(callsFile,'utf8').split('\n').filter(Boolean).map(JSON.parse);
const snapshot=()=>q("SELECT md5((SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY id)::text,'[]') FROM smoke_tests s)||(SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY id)::text,'[]') FROM live_orders o))")[0];
async function stop(p){if(p&&p.exitCode===null){const done=new Promise(r=>p.once('close',r));p.kill('SIGTERM');await done}}
try{
 rest=spawn(process.env.PAPER_AUTO_POSTGREST_BIN,[join(dir,'rest.conf')],{stdio:'ignore'});
 gateway=createServer((req,res)=>{
  if(req.url.startsWith('/auth/v1/user')){res.setHeader('Content-Type','application/json');const auth=req.headers.authorization;if(auth==='Bearer '+session.access_token)res.end(JSON.stringify(session.user));else if(auth==='Bearer fixture.foreign.token')res.end(JSON.stringify({...session.user,id:other}));else{res.statusCode=401;res.end('{"message":"fixture auth denied"}')}return;}
  if(!req.url.startsWith('/rest/v1/')){res.statusCode=404;res.end('{}');return;}
  trace.push({method:req.method,path:req.url});assert.equal(req.method,'GET','owner receipt API must never mutate DB');
  const upstream=proxyRequest({hostname:'127.0.0.1',port:restPort,path:req.url.slice('/rest/v1'.length),method:req.method,headers:req.headers},up=>{res.writeHead(up.statusCode,up.headers);up.pipe(res)});upstream.on('error',()=>{res.statusCode=503;res.end('{}')});req.pipe(upstream);
 });await new Promise(r=>gateway.listen(gatewayPort,'127.0.0.1',r));
 const env={...process.env,NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:'+gatewayPort,NEXT_PUBLIC_SUPABASE_ANON_KEY:'offline-public-key',SUPABASE_SERVICE_ROLE_KEY:jwt,EXCHANGE_ENCRYPTION_KEY:encryption,DEV_AUTH_BYPASS_TOKEN:'fixture-dev',ADMIN_SECRET:'fixture-admin',NEXT_TELEMETRY_DISABLED:'1',NODE_OPTIONS:'--require='+preload};
 const buildLog=process.env.RECEIPTS_BUILD_LOG||join(tmpdir(),'btc-smoke-receipts-build.log'),fd=openSync(buildLog,'w');
 const build=spawn('npm',['run','build'],{cwd:root,env,stdio:['ignore',fd,fd]});const buildExit=await new Promise(r=>build.once('close',r));assert.equal(buildExit,0,'production Next build: '+buildLog);
 web=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(webPort)],{cwd:root,env:{...env,NODE_ENV:'production'},stdio:['ignore',openSync(join(dir,'next.log'),'w'),openSync(join(dir,'next.err'),'w')]});
 const origin='http://127.0.0.1:'+webPort,path='/api/autotrade/smoke-test/receipts?testId='+id;
 let ready=false;for(let n=0;n<200;n++){try{if((await fetch(origin+path)).status===401){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,50));}assert.ok(ready,'production Next ready');
 async function get(name,{suffix='',token=session.access_token,headers={},status=200,code,gets,after}={}){
  const before=snapshot(),start=venue().length;const r=await fetch(origin+path+suffix,{headers:{...(token?{authorization:'Bearer '+token}:{}),...headers}}),body=await r.json();assert.equal(r.status,status,name+': '+JSON.stringify(body));if(code)assert.equal(body.code,code,name);if(gets!==undefined)assert.equal(venue().length-start,gets,name);assert.equal(snapshot(),before,name+' must not change ledger');assert.ok(r.headers.get('cache-control').split(',').map(x=>x.trim()).includes('private'));assert.ok(r.headers.get('cache-control').split(',').map(x=>x.trim()).includes('no-store'));assert.equal(body.mayStartSmoke,false,name+' explicitly denies another smoke');assert.equal(body.recoveryComplete,false,name+' never completes recovery');if(r.status>=400)for(const k of ['roundTripComplete','positionAndBooksConfirmed','protectionConfirmed'])assert.equal(body[k],false,name+' cannot confirm '+k);assert.equal(JSON.stringify(body).includes('fixture-secret'),false);assert.equal(JSON.stringify(body).includes('fixture-key'),false);after?.(body);results.push({name,status:r.status,code:body.code,venueGets:venue().length-start});return body;
 }
 await get('bearer required',{token:null,status:401,code:'AUTH_REQUIRED',gets:0});
 await get('admin/dev/user headers cannot replace bearer',{token:null,headers:{'x-user-id':uid,'x-dev-token':'fixture-dev','x-admin-secret':'fixture-admin'},status:401,code:'AUTH_REQUIRED',gets:0});
 await get('foreign JWT cannot read owner attempt',{token:'fixture.foreign.token',status:404,code:'NOT_FOUND',gets:0});
 await get('environment override rejected',{suffix:'&mode=LIVE',status:400,code:'BAD_SCOPE',gets:0});
 await get('owned entry receipt',{code:'ENTRY_RECEIPT_VERIFIED',gets:2,after:b=>{assert.equal(b.evidence.orderId,ids.entry);assert.equal(b.evidence.quantity,'0.002');assert.equal(b.roundTripComplete,false);assert.equal(b.evidence.fills[0].tradeId,'90071992547409941')}});
 await get('separate ordinary exit receipts',{suffix:'&exit=CLOSE',code:'ROUND_TRIP_RECEIPTS_VERIFIED',gets:4,after:b=>{assert.equal(b.roundTripComplete,true);assert.equal(b.evidence.exit.orderId,ids.exit);assert.equal(b.protectionConfirmed,false)}});
 for(const [name,intent] of [['client-only close intent',{clientOrderId:steps._btcSmokeCloseIntent.clientOrderId}],['mismatched close quantity',{...steps._btcSmokeCloseIntent,quantity:'0.004'}]]){
  q(`UPDATE smoke_tests SET steps=${lit({...steps,_btcSmokeCloseIntent:intent})}::jsonb WHERE id='${id}'`);
  await get(name+' is blocked before signer',{suffix:'&exit=CLOSE',status:409,code:'EXIT_INTENT_DATA_REQUIRED',gets:0});
 }
 q(`UPDATE smoke_tests SET steps=${lit(steps)}::jsonb WHERE id='${id}'`);

 await get('Algo actualOrderId receipt chain',{suffix:'&exit=STOP_LOSS',code:'ROUND_TRIP_RECEIPTS_VERIFIED',gets:5,after:b=>assert.equal(b.evidence.exit.algoId,ids.algo)});
 q(`UPDATE smoke_tests SET entry_order_id=NULL WHERE id='${id}'`);await get('lost entry ACK uses exact client',{gets:2,after:()=>assert.equal(venue().at(-2).origClientOrderId,client)});q(`UPDATE smoke_tests SET entry_order_id='${ids.entry}' WHERE id='${id}'`);
 mode('partialEntry');await get('partial entry stays partial',{code:'PARTIAL_RECEIPTS',gets:2,after:b=>{assert.equal(b.evidence.quantity,'0.001');assert.equal(b.roundTripComplete,false)}});
 mode('partialExit');await get('partial exit is not full round trip',{suffix:'&exit=CLOSE',code:'PARTIAL_RECEIPTS',gets:4,after:b=>assert.equal(b.roundTripComplete,false)});
 for(const m of ['emptyTrades','foreignTrade','http403']){mode(m);await get(m+' is unconfirmed, not zero',{status:503,code:'RECEIPTS_UNCONFIRMED',gets:m==='http403'?1:2,after:b=>assert.equal(b.evidence.quantity,undefined)});}
 mode('full');q(`UPDATE smoke_tests SET entry_qty=NULL WHERE id='${id}'`);await get('unknown entry quantity blocks signer',{status:409,code:'ENTRY_INTENT_DATA_REQUIRED',gets:0});q(`UPDATE smoke_tests SET entry_qty=0.002 WHERE id='${id}'`);
 q(`UPDATE exchange_connections SET is_testnet=false WHERE id='${cid}'`);await get('LIVE connection excluded before decrypt',{status:409,code:'VERIFIED_BINANCE_TESTNET_REQUIRED',gets:0});q(`UPDATE exchange_connections SET is_testnet=true,exchange_id='gate' WHERE id='${cid}'`);await get('Gate excluded before decrypt',{status:409,code:'VERIFIED_BINANCE_TESTNET_REQUIRED',gets:0});q(`UPDATE exchange_connections SET exchange_id='binance' WHERE id='${cid}'`);
 q(`UPDATE smoke_tests SET connection_id='${foreignCid}' WHERE id='${id}'`);await get('foreign connection excluded',{status:409,code:'VERIFIED_BINANCE_TESTNET_REQUIRED',gets:0});q(`UPDATE smoke_tests SET connection_id='${cid}',steps=steps-'_btcSmokeCloseIntent' WHERE id='${id}'`);await get('missing close intent never inferred',{suffix:'&exit=CLOSE',status:409,code:'EXIT_INTENT_DATA_REQUIRED',gets:0});q(`UPDATE smoke_tests SET steps=${lit(steps)}::jsonb WHERE id='${id}'`);
 q(`UPDATE smoke_tests SET symbol='ETHUSDT' WHERE id='${id}'`);await get('ETH not claimed supported',{status:409,code:'BTC_TESTNET_SCOPE_REQUIRED',gets:0});q(`UPDATE smoke_tests SET symbol='BTCUSDT' WHERE id='${id}'`);
 async function race(name,change,restore,code){mode('full');writeFileSync(barrier,'hold');const pending=fetch(origin+path,{headers:{authorization:'Bearer '+session.access_token}});for(let n=0;n<500&&venue().length===0;n++)await new Promise(r=>setTimeout(r,10));assert.ok(venue().length>0);q(change);rmSync(barrier);const r=await pending,b=await r.json();assert.equal(r.status,409);assert.equal(b.code,code);assert.equal(b.evidence,undefined);q(restore);results.push({name,status:r.status,code:b.code,venueGets:venue().length});}
 await race('row changed during signed GET',`UPDATE smoke_tests SET entry_qty=0.001 WHERE id='${id}'`,`UPDATE smoke_tests SET entry_qty=0.002 WHERE id='${id}'`,'READ_SCOPE_CHANGED');
 await race('lease changed during signed GET',`UPDATE smoke_tests SET settle_claimed_at=NOW() WHERE id='${id}'`,`UPDATE smoke_tests SET settle_claimed_at=NULL WHERE id='${id}'`,'READ_SCOPE_CHANGED');
 await race('connection changed during signed GET',`UPDATE exchange_connections SET is_testnet=false WHERE id='${cid}'`,`UPDATE exchange_connections SET is_testnet=true WHERE id='${cid}'`,'CONNECTION_SCOPE_CHANGED');
 // Exercise the actual checkpoint reader through normal owner-authenticated
 // production HTTP, retaining SQL snapshots and a GET-only gateway throughout.
 const oldUpdate=lit(new Date(baseMs+10000).toISOString());
 q(`UPDATE smoke_tests SET state='ENTERING',updated_at=NOW(),settle_claimed_at=NULL WHERE id='${id}'`);
 await get('active entry lease blocks before signer',{status:409,code:'LEASE_ACTIVE',gets:0});
 q(`UPDATE smoke_tests SET state='CLOSING',settle_claimed_at=${oldUpdate},updated_at=NOW() WHERE id='${id}'`);
 await get('recent update keeps an old close claim active',{status:409,code:'LEASE_ACTIVE',gets:0});
 q(`UPDATE smoke_tests SET state='ENTERING',settle_claimed_at=NULL,updated_at=${oldUpdate} WHERE id='${id}'`);
 await get('stale entry is inspected without state recovery',{code:'RECONCILE_ONLY',gets:2,after:b=>{assert.equal(b.checkpoint.state,'ENTERING');assert.equal(b.recoveryComplete,false);assert.equal(b.roundTripComplete,false)}});
 q(`UPDATE smoke_tests SET state='CLOSING',settle_claimed_at=${oldUpdate} WHERE id='${id}'`);
 await get('stale close entry-only does not assert exit intent absence',{code:'RECONCILE_ONLY',gets:2,after:b=>{assert.equal(b.checkpoint.exitInspectionRequested,false);assert.equal(b.checkpoint.missingExitIntent,undefined)}});
 await get('stale close receipts are not state recovery',{suffix:'&exit=CLOSE',code:'RECONCILE_ONLY',gets:4,after:b=>{assert.equal(b.roundTripComplete,true);assert.equal(b.recoveryComplete,false);assert.equal(b.checkpoint.state,'CLOSING');assert.equal(b.positionAndBooksConfirmed,false)}});
 for(const [name,intent] of [['client-only close checkpoint',{clientOrderId:steps._btcSmokeCloseIntent.clientOrderId}],['mismatched close checkpoint quantity',{...steps._btcSmokeCloseIntent,quantity:'0.004'}]]){
  q(`UPDATE smoke_tests SET steps=${lit({...steps,_btcSmokeCloseIntent:intent})}::jsonb WHERE id='${id}'`);
  await get(name+' is blocked before signer',{suffix:'&exit=CLOSE',status:409,code:'EXIT_INTENT_DATA_REQUIRED',gets:0});
 }
 q(`UPDATE smoke_tests SET steps=${lit(steps)}::jsonb WHERE id='${id}'`);

 mode('partialExit');await get('partial interrupted close stays partial',{suffix:'&exit=CLOSE',code:'PARTIAL_RECEIPTS',gets:4,after:b=>{assert.equal(b.roundTripComplete,false);assert.equal(b.recoveryComplete,false)}});
 mode('emptyTrades');await get('missing interrupted receipts stay unverified',{status:503,code:'RECEIPTS_UNCONFIRMED',gets:2,after:b=>assert.equal(b.recoveryComplete,false)});
 mode('full');q(`UPDATE smoke_tests SET updated_at=created_at-interval '1 second' WHERE id='${id}'`);
 await get('invalid checkpoint blocks before signer',{status:409,code:'CHECKPOINT_UNCONFIRMED',gets:0});
 q(`UPDATE smoke_tests SET updated_at=${oldUpdate} WHERE id='${id}'`);
 await race('checkpoint claim changed during signed GET',`UPDATE smoke_tests SET settle_claimed_at=NOW() WHERE id='${id}'`,`UPDATE smoke_tests SET state='UNKNOWN',updated_at=${lit(new Date(baseMs).toISOString())},settle_claimed_at=NULL WHERE id='${id}'`,'CHECKPOINT_CHANGED');
 q(`UPDATE smoke_tests SET state='ENTERING',entry_qty=NULL,entry_order_id=NULL,client_order_id=NULL,updated_at=${oldUpdate},steps='{"PREFLIGHT":{"state":"PASS"}}'::jsonb WHERE id='${id}'`);
 const intentId='dd000000-0000-4000-8000-000000000001';
 const insertIntent=(owner=uid,coid=client)=>q(`INSERT INTO live_orders(id,user_id,connection_id,signal_id,exchange,mode,symbol,side,order_type,reduce_only,quantity,client_order_id,status,attempt_count,created_at,sent_at,updated_at) VALUES('${intentId}','${owner}','${cid}','smoke-test:${id}','binance','TESTNET','BTCUSDT','BUY','MARKET',false,0.002,'${coid}','SENT',1,${lit(new Date(baseMs+100).toISOString())},${lit(new Date(baseMs+500).toISOString())},${oldUpdate})`);
 await get('missing entry intent cannot reconstruct a submission',{status:409,code:'ENTRY_INTENT_DATA_REQUIRED',gets:0});
 insertIntent();
 await get('lost entry checkpoint uses actual persisted order intent',{code:'RECONCILE_ONLY',gets:2,after:b=>{assert.equal(b.entryQuantitySource,'PERSISTED_ORDER_INTENT');assert.equal(b.expectedEntryQuantity,'0.002');assert.equal(b.evidence.quantity,'0.002');assert.equal(b.recoveryComplete,false)}});
 q(`UPDATE live_orders SET updated_at=created_at WHERE id='${intentId}'`);
 await get('dispatch claim can precede an updated_at write',{code:'RECONCILE_ONLY',gets:2});
 q(`UPDATE live_orders SET sent_at=NOW() WHERE id='${intentId}'`);
 await get('recent sent_at keeps an old updated_at active',{status:409,code:'LEASE_ACTIVE',gets:0});
 q(`UPDATE live_orders SET sent_at=${lit(new Date(baseMs+500).toISOString())},updated_at=${oldUpdate} WHERE id='${intentId}'`);
 mode('missingOrder');await get('dispatch claim without a venue receipt is unconfirmed',{status:503,code:'RECEIPTS_UNCONFIRMED',gets:1,after:b=>{assert.equal(b.evidence.quantity,undefined);assert.equal(b.recoveryComplete,false)}});mode('full');
 q(`UPDATE live_orders SET sent_at=${lit(new Date(baseMs+2000).toISOString())} WHERE id='${intentId}'`);
 await get('receipt before persisted submission is unconfirmed',{status:503,code:'RECEIPTS_UNCONFIRMED',gets:1,after:b=>assert.equal(b.evidence.quantity,undefined)});
 q(`UPDATE live_orders SET sent_at=${lit(new Date(baseMs+500).toISOString())} WHERE id='${intentId}'`);
 mode('partialEntry');await get('intent quantity is not substituted for partial actual fill',{code:'PARTIAL_RECEIPTS',gets:2,after:b=>{assert.equal(b.expectedEntryQuantity,'0.002');assert.equal(b.evidence.quantity,'0.001');assert.equal(b.roundTripComplete,false)}});
 mode('full');q(`UPDATE live_orders SET updated_at=NOW() WHERE id='${intentId}'`);
 await get('fresh entry intent keeps the checkpoint active',{status:409,code:'LEASE_ACTIVE',gets:0});
 q(`UPDATE live_orders SET updated_at=${oldUpdate},status='INTENT' WHERE id='${intentId}'`);
 await get('unsubmitted ledger intent does not prove a dispatched entry',{status:409,code:'ENTRY_INTENT_DATA_REQUIRED',gets:0});
 q(`UPDATE live_orders SET status='UNKNOWN' WHERE id='${intentId}'`);
 await race('entry intent changed during signed GET',`UPDATE live_orders SET quantity=0.003 WHERE id='${intentId}'`,`UPDATE live_orders SET quantity=0.002 WHERE id='${intentId}'`,'CHECKPOINT_CHANGED');
 q(`INSERT INTO live_orders(client_order_id,signal_id,user_id,connection_id,exchange,mode,symbol,side,quantity) VALUES('ambiguous-fixture','smoke-test:${id}','${uid}','${cid}','binance','TESTNET','BTCUSDT','BUY',0.002)`);
 await get('two ledger rows cannot select an arbitrary intent',{status:409,code:'ENTRY_INTENT_DATA_REQUIRED',gets:0});
 q(`DELETE FROM live_orders;`);insertIntent(other);
 await get('foreign owner ledger does not supply entry scope',{status:409,code:'ENTRY_INTENT_DATA_REQUIRED',gets:0});
 q(`DELETE FROM live_orders; UPDATE smoke_tests SET state='UNKNOWN',entry_qty=0.002,entry_order_id='${ids.entry}',client_order_id='${client}',updated_at=${lit(new Date(baseMs).toISOString())},steps=${lit(steps)}::jsonb WHERE id='${id}'`);
 const final=JSON.parse(q(`SELECT jsonb_build_object('state',state,'verdict',verdict,'fill',steps#>>'{FILL,state}') FROM smoke_tests WHERE id='${id}'`)[0]);assert.deepEqual(final,{state:'UNKNOWN',verdict:'UNKNOWN',fill:'FAIL'});assert.ok(trace.every(x=>x.method==='GET'));
 const output={productionNextToOwnerAuthToPostgrestPg:true,authAndVenueSynthetic:true,actualSignerHmac:true,losslessInt64:true,cases:results.length,results,dbHttpMethods:[...new Set(trace.map(x=>x.method))],historicalState:final,venueWrites:0,dbWritesByApi:0,productionCalls:0,buildExit,normalOperationalAuthenticationProven:false};
 writeFileSync(process.env.RECEIPTS_EVIDENCE||join(tmpdir(),'btc-smoke-receipts-evidence.json'),JSON.stringify(output,null,2)+'\n');console.log(JSON.stringify({cases:results.length,allPass:true,productionNextToPg:true,venueWrites:0,dbWritesByApi:0,actualUserAuthentication:false}));
}finally{if(existsSync(barrier))rmSync(barrier);await stop(web);if(gateway)await new Promise(r=>gateway.close(r));await stop(rest);rmSync(dir,{recursive:true,force:true});dropScratchDb(target,db);}
