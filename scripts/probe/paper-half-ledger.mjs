// Real browser -> production Next GET -> supabase-js -> PostgREST -> scratch PG.
// Synthetic auth/receipts only. All browser/API DB traffic must be read-only.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer,request as httpRequest} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,openSync,closeSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHalfLedgerFixture} from '../lib/half-ledger-fixture.mjs';
import {probeSession,seedAuthScript,PROBE_STORAGE_KEY} from './lib/auth.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const root=resolve(import.meta.dirname,'../..'),out=process.env.PROBE_OUT||'/tmp/paper-half-ledger';mkdirSync(out,{recursive:true});
const temp=mkdtempSync(join(tmpdir(),'half-ledger-browser-')),session=probeSession(),fixture=await createHalfLedgerFixture({userId:session.user.id});
const owned=Array.from({length:10},(_,i)=>fixture.open(session.user.id,i)),target=owned.at(-1);
const other=fixture.open('ac000000-0000-0000-0000-000000000030',99);
const requests=[],gatewayRequests=[];let web,browser,gateway;
const freePort=()=>new Promise(r=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const gatewayPort=await freePort(),port=await freePort(),origin=`http://127.0.0.1:${port}`;
const logPath=join(out,'next.log'),logFd=openSync(logPath,'w');
try{
 gateway=createServer((req,res)=>{
  gatewayRequests.push({method:req.method,path:req.url.split('?')[0]});
  if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(403);res.end('{}');return;}
  if(req.url.startsWith('/auth/v1/user')){res.writeHead(req.headers.authorization===`Bearer ${session.access_token}`?200:401,{'Content-Type':'application/json'});res.end(JSON.stringify(session.user));return;}
  if(!req.url.startsWith('/rest/v1/')){res.writeHead(404);res.end('{}');return;}
  const upstream=httpRequest({hostname:'127.0.0.1',port:fixture.restPort,path:req.url.slice('/rest/v1'.length),method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});upstream.on('error',()=>{res.writeHead(503);res.end('{}');});req.pipe(upstream);
 });
 await new Promise(r=>gateway.listen(gatewayPort,'127.0.0.1',r));
 const preload=join(temp,'offline-fetch.cjs');
 writeFileSync(preload,`const real=globalThis.fetch;globalThis.fetch=(input,init)=>{const u=new URL(typeof input==='string'?input:input.url||String(input));if(u.hostname==='probe-local.supabase.co'){u.protocol='http:';u.hostname='127.0.0.1';u.port='${gatewayPort}';return real(u,init);}if(['127.0.0.1','localhost','[::1]'].includes(u.hostname))return real(input,init);return Promise.resolve(Response.json({error:'offline fixture: external network denied'},{status:503}));};`);
 const start=()=>spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{cwd:root,env:{...process.env,NODE_OPTIONS:`--require=${preload}`,NEXT_PUBLIC_SUPABASE_URL:'https://probe-local.supabase.co',NEXT_PUBLIC_SUPABASE_ANON_KEY:'offline-public-key',SUPABASE_SERVICE_ROLE_KEY:fixture.serviceToken},stdio:['ignore',logFd,logFd]});
 const ready=async()=>{for(let i=0;i<100;i++){try{if((await fetch(origin+'/api/paper/research/half-spot')).status===401)return;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error(readFileSync(logPath,'utf8').slice(-2500));};
 web=start();await ready();
 const before=await fetch(origin+'/api/paper/research/half-spot?userId='+session.user.id,{headers:{'x-user-id':session.user.id}});assert.equal(before.status,401);
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']});
 const records=[];
 for(const width of [360,390,430]){
  const context=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});await context.addInitScript(seedAuthScript());
  await context.addInitScript(()=>{localStorage.setItem('tg_onboarded_v1','1');localStorage.setItem('tg_ob','"1"');localStorage.setItem('tg_seen_login_v1','1');localStorage.setItem('tg_lang','ko');});
  const page=await context.newPage();
  await page.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url());
   if(u.origin===origin&&(!u.pathname.startsWith('/api/')||u.pathname==='/api/paper/research/half-spot')){if(u.pathname.startsWith('/api/'))requests.push({method:req.method(),path:u.pathname});return route.continue();}
   if(u.origin!==origin)return route.abort();
   return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ok:true,bots:[],runs:[],settings:null,account:{balance:0,available:0},positions:[],openPositions:[],data:[],news:[],connections:[],challenges:[]})});
  });
  await page.goto(origin+'/?tab=paper',{waitUntil:'domcontentloaded',timeout:120000});
  const panel=page.getByTestId('paper-half-spot-ledger');
  try{await panel.getByTestId('half-spot-ledger-row').first().waitFor({timeout:30000});}
  catch(e){await page.screenshot({path:join(out,'failure.png'),fullPage:true});console.log(JSON.stringify({body:(await page.locator('body').innerText()).slice(-6500),panels:await panel.count(),panel:await panel.count()?await panel.innerText():'absent',requests,gatewayRequests}));throw e;}
  const item=panel.getByTestId('half-spot-ledger-row').filter({hasText:target.account});
  const state=async expected=>{await page.waitForFunction(({id,expected})=>[...document.querySelectorAll('[data-testid="half-spot-ledger-row"]')].some(r=>r.textContent.includes(id)&&r.dataset.state===expected),{id:target.account,expected});};
  const refresh=async expected=>{await panel.getByRole('button',{name:'실행 장부 새로고침',exact:true}).click();await state(expected);};
  assert.equal(await panel.getByTestId('half-spot-ledger-row').count(),10);assert.ok(!(await panel.innerText()).includes(other.account));
  if(width===360){
   await state('WAIT_FILL');fixture.step(target,'FILL','1','browser-1');await refresh('PARTIAL');assert.ok((await item.innerText()).includes('1 / 5'));
   fixture.step(target,'FILL','4','browser-2');await refresh('HALF_FILLED');assert.ok((await item.innerText()).includes('49.475'));assert.ok((await item.innerText()).includes('0.525'));
   await item.scrollIntoViewIfNeeded();await page.screenshot({path:join(out,'half-filled-360.png')});
   fixture.step(target,'PROTECT');await refresh('PAPER_STOP_RECORDED');
  }else if(width===390){
   await state('PAPER_STOP_RECORDED');
   fixture.q('REVOKE SELECT ON paper_half_spot_plans FROM service_role');await panel.getByRole('button',{name:'실행 장부 새로고침',exact:true}).click();await panel.getByRole('alert').waitFor();assert.ok((await panel.getByRole('alert').innerText()).includes('마지막 조회 기록'));assert.equal(await panel.getByTestId('half-spot-ledger-row').count(),10);
   fixture.q('GRANT SELECT ON paper_half_spot_plans TO service_role');await refresh('PAPER_STOP_RECORDED');
   const oldPid=web.pid;web.kill('SIGTERM');await new Promise(r=>web.once('close',r));web=start();await ready();assert.notEqual(web.pid,oldPid);await refresh('PAPER_STOP_RECORDED');
   await item.scrollIntoViewIfNeeded();await page.screenshot({path:join(out,'protected-390.png')});
  }else{
   const {closePaperPosition}=createRequire(import.meta.url)('../../src/lib/engine/paperStore.ts');assert.equal((await closePaperPosition(fixture.sb,target.id,110,'MANUAL')).ok,true);await refresh('CLOSED');assert.ok((await item.innerText()).includes('98.95'));
   await item.scrollIntoViewIfNeeded();await page.screenshot({path:join(out,'closed-430.png')});
   for(let i=10;i<54;i++)fixture.open(session.user.id,i);
   const count=async n=>page.waitForFunction(n=>document.querySelectorAll('[data-testid="half-spot-ledger-row"]').length===n,n);
   const older=panel.getByRole('button',{name:'이전 거래 보기'});
   const first=panel.getByRole('button',{name:'실행 장부 새로고침',exact:true});
   await first.click();await count(50);await older.click();await count(4);
   assert.equal(await older.count(),0);
   const openOnly=panel.getByRole('checkbox',{name:'미청산 포지션만'});
   await openOnly.check();await count(50);await older.click();await count(3);
   assert.equal(await panel.locator('[data-state="CLOSED"]').count(),0);
   assert.equal(await older.count(),0);
   await openOnly.uncheck();await count(50);
   // A delayed response from the old session must not restore its rows after sign-out.
   let release,started;
   const held=new Promise(r=>{release=r;}),arrived=new Promise(r=>{started=r;});
   await page.route(url=>url.pathname==='/api/paper/research/half-spot',async route=>{started();await held;try{await route.continue();}catch{}});
   await panel.getByRole('button',{name:'실행 장부 새로고침',exact:true}).click();await arrived;
   // Supabase's normal auth broadcast must clear prior account data on sign-out.
   await page.evaluate(key=>{localStorage.removeItem(key);const c=new BroadcastChannel(key);c.postMessage({event:'SIGNED_OUT',session:null});setTimeout(()=>c.close(),100);},PROBE_STORAGE_KEY);
   try{await page.waitForFunction(()=>document.querySelectorAll('[data-testid="half-spot-ledger-row"]').length===0);}finally{release();}
   await page.waitForTimeout(500);assert.ok(!(await panel.innerText()).includes(target.account));assert.equal(await panel.getByTestId('half-spot-ledger-row').count(),0);
  }
  const bounds=await panel.evaluate(el=>({width:innerWidth,scroll:el.scrollWidth,client:el.clientWidth}));assert.ok(bounds.scroll<=bounds.client+1,JSON.stringify(bounds));
  records.push({width,ownedAccounts:10,foreignFiltered:true,noHorizontalOverflow:true,logoutCleared:width===430,historyPagingAndOpenFilter:width===430});await context.close();
 }
 assert.ok(requests.every(r=>r.method==='GET'));assert.ok(gatewayRequests.every(r=>['GET','HEAD'].includes(r.method)));
 const evidence={actualBrowserNextPostgrest:true,syntheticAuthAndPaperReceipts:true,productionWrites:0,records,requests,gatewayRequests};writeFileSync(join(out,'evidence.json'),JSON.stringify(evidence,null,2));console.log('PASS',JSON.stringify({mobile:[360,390,430],partial:1,half:5,partialPnl:49.475,closedPnl:98.95,readOnly:true,serverRestart:true,logoutCleared:true}));
}finally{
 await browser?.close();if(web&&web.exitCode===null){web.kill('SIGTERM');await new Promise(r=>web.once('close',r));}if(gateway)await new Promise(r=>gateway.close(r));closeSync(logFd);await fixture.cleanup();rmSync(temp,{recursive:true,force:true});
}
