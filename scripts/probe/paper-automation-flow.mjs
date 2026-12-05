// Browser -> real Next routes -> supabase-js -> official PostgREST -> local PG.
// Auth and public quotes are fixtures. No venue orders or production DB access.
// Requires TEN_SLOT_PG_URL (loopback only), TEN_SLOT_PSQL, PAPER_AUTO_POSTGREST_BIN.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer,request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { createHmac,randomBytes } from 'node:crypto';
import { mkdtempSync,writeFileSync,readFileSync,readdirSync,mkdirSync,existsSync,renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { pgTarget,createScratchDb,dropScratchDb,psql } from '../ten-slot-pg.mjs';
import { probeSession } from './lib/auth.mjs';

const { chromium }=createRequire(import.meta.url)('playwright');
const target=pgTarget();
assert.ok(target.ok,target.reason);
assert.ok(process.env.PAPER_AUTO_POSTGREST_BIN,'PAPER_AUTO_POSTGREST_BIN required');
const root=resolve(import.meta.dirname,'../..');
const tmp=mkdtempSync(join(tmpdir(),'paper-auto-flow-'));
const out=process.env.PROBE_OUT || '/tmp/paper-automation-flow';mkdirSync(out,{recursive:true});
const names=readdirSync(join(root,'supabase/migrations'));
const ids=[10,25,33,71,72,74,75,81,82,83,84,85,86,87,88,99,102,103,104];
const db=createScratchDb(target,'paper_flow',ids.map(id=>join(root,'supabase/migrations',names.find(n=>n.startsWith(String(id).padStart(3,'0')+'_')))));
const q=sql=>psql(target,db,sql);
const session=probeSession(),uid=session.user.id;
// The quote fixture advances the app clock to expire caches. Keep this scratch
// ledger's event timestamps on that clock too, including across UTC midnight.
q(`CREATE TABLE paper_flow_clock(offset_ms bigint NOT NULL);
   INSERT INTO paper_flow_clock VALUES(0);
   CREATE FUNCTION paper_flow_position_clock() RETURNS trigger LANGUAGE plpgsql AS $$
   DECLARE stamp timestamptz;
   BEGIN
     SELECT clock_timestamp()+offset_ms*interval '1 millisecond' INTO stamp FROM paper_flow_clock;
     IF TG_OP='INSERT' THEN NEW.opened_at=stamp; NEW.created_at=stamp;
     ELSIF NEW.status='closed' AND OLD.status IS DISTINCT FROM 'closed' THEN NEW.closed_at=stamp;
     END IF;
     RETURN NEW;
   END $$;
   CREATE TRIGGER paper_flow_position_clock BEFORE INSERT OR UPDATE ON paper_positions
     FOR EACH ROW EXECUTE FUNCTION paper_flow_position_clock();
   GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
   GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
   INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance,started_at) VALUES('${uid}',true,10000,10000,now())`);
const freePort=()=>new Promise(resolve=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
const [restPort,gatewayPort,webPort]=await Promise.all([freePort(),freePort(),freePort()]);
const key=randomBytes(32).toString('hex');
const base64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const data=base64({alg:'HS256',typ:'JWT'})+'.'+base64({role:'service_role',exp:Math.floor(Date.now()/1000)+3600});
const serviceToken=data+'.'+createHmac('sha256',key).update(data).digest('base64url');
const dbUrl=new URL(target.url);dbUrl.pathname='/'+db;
writeFileSync(join(tmp,'postgrest.conf'),`db-uri = "${dbUrl}"
db-schemas = "public"
db-anon-role = "anon"
jwt-secret = "${key}"
server-host = "127.0.0.1"
server-port = ${restPort}
`);
// Preload changes only this offline child process. Unexpected network is denied.
const quoteFile=join(tmp,'quotes.json');
let offset=0;
const quote=(mark=3000,trend='up',unavailableSymbol=null)=>{offset+=46000;q(`UPDATE paper_flow_clock SET offset_ms=${offset}`);writeFileSync(quoteFile+'.next',JSON.stringify({mark,trend,offset,unavailableSymbol}));renameSync(quoteFile+'.next',quoteFile);};quote();
const preload=join(tmp,'fixture.cjs');
writeFileSync(preload,`const fs=require('node:fs');const original=globalThis.fetch;const now=Date.now;
Date.now=()=>now()+JSON.parse(fs.readFileSync(process.env.PAPER_FLOW_QUOTES,'utf8')).offset;
globalThis.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url||String(input));
if(u.hostname.endsWith('binance.com')){if((init?.method||'GET')!=='GET')throw Error('VENUE WRITE FORBIDDEN');
const q=JSON.parse(fs.readFileSync(process.env.PAPER_FLOW_QUOTES,'utf8'));
if(u.pathname.endsWith('/premiumIndex')){
const symbol=u.searchParams.get('symbol');
return q.mark===null||symbol===q.unavailableSymbol?Response.json({error:'offline price unavailable'},{status:503}):Response.json({symbol,markPrice:String(q.mark),time:Date.now()});}

if(u.pathname.endsWith('/klines')){fs.appendFileSync(process.env.PAPER_FLOW_INTERVALS,u.searchParams.get('interval')+'\\n');return Response.json(Array.from({length:120},(_,i)=>{
  // **말이 되는 봉을 준다.** 전에는 고가·저가를 '1'로 두고 종가만 100~220으로
  // 줬다 — 고가 1에 종가 150인 봉은 거래소가 줄 수 없는 모양이다. 종가만
  // 읽던 시절에는 아무도 몰랐고, 봉 전체를 읽기 시작하자 파서가 옳게 버렸다.
  if(q.trend==='swing'){
    const day=86400000;const today=Math.floor(Date.now()/day)*day;
    const recovered=i===118;
    return [today-(119-i)*day,'100',recovered?'103':'101',recovered?'97':'98',recovered?'102':'100','10'];
  }
  const trend=u.searchParams.get('symbol')==='ETHUSDT'&&u.searchParams.get('interval')!=='1h'?'flat':q.trend;
  const c=trend==='up'?100+i:trend==='down'?220-i:100;
  return [i*86400000,String(c),String(c+1),String(c-1),String(c),'10'];
}));}
throw Error('Unexpected venue read '+u.pathname);}
if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw Error('External network forbidden '+u.hostname);
return original(input,init);};`);
const restLog=await import('node:fs').then(fs=>fs.openSync(join(tmp,'postgrest.log'),'w'));
const webLog=await import('node:fs').then(fs=>fs.openSync(join(tmp,'next.log'),'w'));
const rest=spawn(process.env.PAPER_AUTO_POSTGREST_BIN,[join(tmp,'postgrest.conf')],{stdio:['ignore',restLog,restLog]});
const gateway=createServer((req,res)=>{
  res.setHeader('Access-Control-Allow-Origin',req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Headers','authorization,apikey,content-type,x-client-info,x-supabase-api-version');
  if(req.method==='OPTIONS'){res.statusCode=204;res.end();return;}
  if(req.url.startsWith('/auth/v1/user')) {
    res.setHeader('Content-Type','application/json');
    if(req.headers.authorization!==`Bearer ${session.access_token}`){res.statusCode=401;res.end(JSON.stringify({error:'fixture token rejected'}));}
    else res.end(JSON.stringify(session.user));return;
  }
  if(!req.url.startsWith('/rest/v1/')){res.statusCode=404;res.end('{}');return;}
  const proxy=httpRequest({hostname:'127.0.0.1',port:restPort,path:req.url.slice('/rest/v1'.length),method:req.method,headers:req.headers},up=>{res.writeHead(up.statusCode,up.headers);up.pipe(res);});
  proxy.on('error',()=>{res.statusCode=502;res.end('{}');});req.pipe(proxy);
});
await new Promise(r=>gateway.listen(gatewayPort,'127.0.0.1',r));
const admin='offline-paper-admin-'+randomBytes(12).toString('hex');
const launchWeb=()=>spawn(process.execPath,['node_modules/next/dist/bin/next','dev','--hostname','127.0.0.1','--port',String(webPort)],{
  cwd:root,env:{...process.env,NODE_OPTIONS:`--require=${preload}`,PAPER_FLOW_QUOTES:quoteFile,PAPER_FLOW_INTERVALS:join(tmp,'intervals.log'),
    NEXT_PUBLIC_SUPABASE_URL:`http://127.0.0.1:${gatewayPort}`,NEXT_PUBLIC_SUPABASE_ANON_KEY:'offline-public-key',
    SUPABASE_SERVICE_ROLE_KEY:serviceToken,ADMIN_SECRET:admin},stdio:['ignore',webLog,webLog]});
let web=launchWeb();
const origin=`http://127.0.0.1:${webPort}`;
let browser;
const call=async(path,body,headers={Authorization:`Bearer ${session.access_token}`})=>{
  const res=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{...headers,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:res.status,body:await res.json()};
};
const wake=()=>call('/api/paper/exit-monitor',{}, {'x-admin-secret':admin});
const due=()=>q(`UPDATE paper_automation_settings SET next_run_at=now()-interval '1 second' WHERE user_id='${uid}'`);
async function ready() {
  for(let i=0;i<120;i++) {
    try { if((await fetch(origin+'/api/paper/automation')).status===401)return; }catch{}
    if(i===119)throw Error('Next server unavailable: '+readFileSync(join(tmp,'next.log'),'utf8').slice(-3000));
    await new Promise(r=>setTimeout(r,500));
  }
}
try {
  await ready();
  assert.equal((await call('/api/paper/automation',undefined,{})).status,401);
  assert.equal((await call('/api/paper/automation',{action:'start',symbol:'BTCUSDT',interval:1})).status,400);
  assert.equal((await call('/api/paper/automation',{action:'start',symbol:'BTCUSDT',interval:60,userId:'attacker',mode:'LIVE'})).status,200);
  assert.equal(q('SELECT count(*) FROM paper_positions')[0],'0','Start only persists settings');
  assert.equal((await call('/api/paper/automation',{action:'stop'})).status,200);
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||(existsSync('/usr/bin/chromium')?'/usr/bin/chromium':chromium.executablePath()),args:['--no-sandbox']});
  const ctx=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block'});
  await ctx.addInitScript(({session})=>{
    localStorage.setItem('tg_ob',JSON.stringify('1'));localStorage.setItem('tg_seen_login_v1','1');
    localStorage.setItem('tg_prefs_v1',JSON.stringify({uiLevel:'BEGINNER'}));
    localStorage.setItem('sb-127-auth-token',JSON.stringify(session));
    const Real=window.WebSocket;
    window.WebSocket=class extends EventTarget {
      static OPEN=1;static CLOSED=3;readyState=3;
      constructor(url){super();if(!/binance/.test(String(url)))return new Real(url);
        this.timer=setInterval(()=>{this.readyState=1;this.onopen?.({});const sym=(String(url).match(/streams=([a-z0-9]+)@/)||[])[1]||'btcusdt';
          this.onmessage?.({data:JSON.stringify({stream:sym+'@bookTicker',data:{b:'2999',a:'3001'}})});
        },200);}
      close(){clearInterval(this.timer);}send(){}
    };
  },{session});
  const page=await ctx.newPage();
  page.on('pageerror',e=>console.log('Browser error:',e.message));
  // Let only the NEW real endpoint through. Unrelated dashboard integrations are fixtures.
  const dashboardRoute=async route=>{
    const u=new URL(route.request().url());
    if(u.origin===origin && (['/api/paper/automation','/api/paper/order','/api/paper/positions','/api/paper/close'].includes(u.pathname) || !u.pathname.startsWith('/api/')))return route.continue();
    if(u.origin===`http://127.0.0.1:${gatewayPort}` && u.pathname==='/auth/v1/user')return route.continue();
    if(u.origin!==origin)return route.fulfill({status:200,contentType:'application/json',body:'[]'});
    const payload=u.pathname==='/api/paper/challenge'?{ok:true,challenges:[]}:u.pathname==='/api/paper/account'?{ok:true,started:true,account:{balance:10000},positions:[]}:u.pathname==='/api/prices'?{results:[]}:{ok:true,account:{balance:10000,available:10000},openPositions:[],data:[],news:[],connections:[]};
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(payload)});
  };
  await page.route('**/*',dashboardRoute);
  await page.goto(origin+'/?tab=paper',{waitUntil:'domcontentloaded',timeout:120000});
  const panel=page.getByTestId('paper-automation');
  try { await panel.getByRole('button',{name:'서버 반복 시작',exact:true}).waitFor({timeout:45000}); }
  catch(e) { await page.screenshot({path:join(out,'failure.png'),fullPage:true});console.log((await page.locator('body').innerText()).slice(0,4500));throw e; }
  await panel.getByRole('button',{name:'서버 반복 시작',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('[data-testid="paper-automation-status"]')?.textContent==='반복 실행 요청 켜짐');
  await page.screenshot({path:join(out,'started.png'),fullPage:true});
  const storageState=await ctx.storageState();
  await ctx.close(); // Critical: no browser survives to send a cycle request.
  const tick=await wake();assert.equal(tick.status,200,JSON.stringify(tick));
  assert.equal(tick.body.automation?.code,'ENTERED',JSON.stringify(tick));
  assert.equal(q("SELECT count(*) FROM paper_positions WHERE status='open'")[0],'1');
  const snapshot=JSON.parse(q("SELECT json_build_object('balance',balance,'fees',total_fees) FROM paper_accounts")[0]);
  assert.ok(snapshot.fees>0);assert.ok(snapshot.balance<10000);
  // Restart the actual Next server process. Settings, history and capacity survive.
  web.kill('SIGTERM');await new Promise(r=>web.exitCode!==null?r():web.once('exit',r));
  web=launchWeb();await ready();
  assert.equal((await call('/api/paper/automation')).body.settings.enabled,true);
  // Repeat after browser closure: capacity produces a persisted WAIT, never another fill.
  due();assert.equal((await wake()).body.automation.code,'WAIT');
  assert.equal(q('SELECT count(*) FROM paper_positions')[0],'1');
  assert.equal(q('SELECT count(*) FROM paper_automation_runs')[0],'2');
  // User Stop persists, but existing protective exits remain active.
  assert.equal((await call('/api/paper/automation',{action:'stop'})).status,200);
  quote(2800);const stoppedExit=await wake();assert.equal(stoppedExit.body.closed,1,JSON.stringify(stoppedExit));
  assert.equal(q("SELECT count(*) FROM paper_positions WHERE status='closed' AND exit_reason='SL'")[0],'1');
  assert.equal(q('SELECT count(*) FROM paper_automation_runs')[0],'2');
  const status=await call('/api/paper/automation');
  assert.equal(status.body.settings.enabled,false);assert.ok(status.body.positions[0].realized_pnl<0);
  assert.ok(status.body.runs[0].result.message);assert.ok(status.body.account.balance<snapshot.balance);
  // Missing quotes persist UNKNOWN_PRICE without writing a position.
  quote(null);await call('/api/paper/automation',{action:'start',symbol:'BTCUSDT',interval:60});
  const noPrice=await wake();assert.equal(noPrice.body.automation.code,'UNKNOWN_PRICE',JSON.stringify(noPrice));
  assert.equal(q('SELECT count(*) FROM paper_positions')[0],'1');
  await call('/api/paper/automation',{action:'stop'});
  const exits=[];
  for(const reason of ['TP','MAX_HOLD','LIQUIDATION']) {
    quote(3000);await call('/api/paper/automation',{action:'start',symbol:'BTCUSDT',interval:60});
    const entry=await wake();assert.equal(entry.body.automation.code,'ENTERED',JSON.stringify(entry));
    const pos=JSON.parse(q("SELECT row_to_json(p) FROM paper_positions p WHERE status='open'")[0]);
    if(reason==='MAX_HOLD') {
      q(`UPDATE paper_positions SET opened_at=now()-interval '73 hours' WHERE id='${pos.id}'`);
      quote(3000,'flat');due();
    } else {
      await call('/api/paper/automation',{action:'stop'});
      quote(reason==='TP'?3200:2300);
    }
    await wake();
    const closed=JSON.parse(q(`SELECT row_to_json(p) FROM paper_positions p WHERE id='${pos.id}'`)[0]);
    assert.equal(closed.status,'closed');assert.equal(closed.exit_reason,reason);
    assert.ok(Number.isFinite(Number(closed.realized_pnl)));
    await call('/api/paper/automation',{action:'stop'});exits.push({reason,positionId:closed.id,realizedPnl:closed.realized_pnl});
  }
  // Re-open the actual screen to verify history, balances and reasons after reconnect.
  const resumed=await browser.newContext({viewport:{width:390,height:844},storageState});
  await resumed.addInitScript(()=>{
    const Real=window.WebSocket;
    window.WebSocket=class extends EventTarget {
      static OPEN=1;static CLOSED=3;readyState=3;
      constructor(url){super();if(!/binance/.test(String(url)))return new Real(url);
        this.timer=setInterval(()=>{this.readyState=1;this.onopen?.({});const sym=(String(url).match(/streams=([a-z0-9]+)@/)||[])[1]||'btcusdt';this.onmessage?.({data:JSON.stringify({stream:sym+'@bookTicker',data:{b:'2999',a:'3001'}})});},200);}
      close(){clearInterval(this.timer);}send(){}
    };
  });
  const after=await resumed.newPage();
  await after.route('**/*',dashboardRoute);
  await after.goto(origin+'/?tab=paper',{waitUntil:'domcontentloaded',timeout:120000});
  await after.waitForFunction(()=>document.querySelector('[data-testid="paper-automation-status"]')?.textContent==='반복 실행 정지');
  assert.ok((await after.getByRole('list',{name:'자동 모의 체결 이력'}).innerText()).includes('LIQUIDATION'));
  assert.ok((await after.getByTestId('paper-automation').innerText()).includes('실현 손익'));
  await after.screenshot({path:join(out,'settled-history.png'),fullPage:true});
  // Verify #621's SHORT UI through the actual manual API and committed ledger too.
  quote(3000);
  await after.getByLabel('모의 시장').selectOption('USDM');
  await after.getByRole('button',{name:'모의 숏',exact:true}).click();
  await after.getByTestId('buy-pct-25').click();
  assert.equal(await after.getByTestId('buy-cta').isDisabled(),true,'stop required before confirmation');
  await after.getByTestId('sl-2').click();
  await after.locator('[data-testid="buy-cta"]:enabled').waitFor();
  await after.getByTestId('buy-cta').click();
  const orderResponse=after.waitForResponse(r=>r.url().endsWith('/api/paper/order') && r.request().method()==='POST');
  await after.getByTestId('buy-confirm').click();
  const manualReply=await orderResponse;const manualBody=await manualReply.json();
  assert.equal(manualReply.status(),200,JSON.stringify(manualBody));assert.equal(manualBody.ok,true);
  const manualPosition=JSON.parse(q("SELECT row_to_json(p) FROM paper_positions p WHERE status='open'")[0]);
  assert.equal(manualPosition.side,'SHORT');assert.equal(manualPosition.market,'USDM');assert.ok(manualPosition.stop_loss>3000);
  assert.equal((await call('/api/paper/close',{positionId:manualPosition.id})).body.ok,true);
  assert.equal(q(`SELECT status FROM paper_positions WHERE id='${manualPosition.id}'`)[0],'closed');
  await after.screenshot({path:join(out,'manual-short.png'),fullPage:true});

  // C layout uses the same account and run records on production entry points.
  const overviewPage = await resumed.newPage();
  await overviewPage.route('**/*', dashboardRoute);
  const paperOverview = overviewPage.getByTestId('paper-operations-overview');
  for (const tab of ['auto','home','trading']) {
    await overviewPage.goto(origin+'/?tab='+tab,{waitUntil:'domcontentloaded',timeout:120000});
    await paperOverview.getByText('최근 자동 진입').waitFor();
    await paperOverview.getByText('BTCUSDT 롱').waitFor();
    if(tab !== 'trading') {
      await paperOverview.getByText('가상 잔고').waitFor();
      await paperOverview.getByText('누적 실현 손익').waitFor();
      await paperOverview.getByText('모의 엔진',{exact:true}).waitFor();
      assert.equal(await paperOverview.getByText(/ USDT$/).count(),2);
    }
    assert.ok(await paperOverview.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
    await overviewPage.screenshot({path:join(out,'c-plan-'+tab+'.png')});
  }
  await overviewPage.close();
  console.log('PASS C layout: real PAPER account/entry on 390px auto, home and trade screens');

  // A missing mark in one account must not stall a different account.
  const otherUid = '659faaba-cd38-44e2-a95d-4c7f9663eeac';
  q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance,started_at)
      VALUES('${otherUid}',true,10000,10000,now());`);
  assert.equal((await call('/api/paper/automation',{action:'start',symbol:'BTCUSDT',interval:60})).status,200);
  const ownEntry = await wake();
  assert.equal(ownEntry.body.automation.code,'ENTERED',JSON.stringify(ownEntry));
  quote(3000,'up','BTCUSDT');
  due();
  const blocked = await wake();
  assert.equal(blocked.body.automation.code,'EXIT_MARKS_UNKNOWN',JSON.stringify(blocked));
  const blockedStatus = await call('/api/paper/automation');
  assert.equal(blockedStatus.body.bots[0].evaluation.code,'EXIT_MARKS_UNKNOWN');
  assert.ok(blockedStatus.body.bots[0].evaluation.at);
  await after.getByTestId('paper-bot-evaluation-paper-auto-v1').getByText(/이 계좌의 열린 포지션 시세를 확인하지 못해/).waitFor();
  q(`SELECT paper_auto_control('${otherUid}','paper-auto-v1',true,'ETHUSDT',60,'{"timeframe":"1h"}'::jsonb)`);
  const otherEntry = await call('/api/paper/exit-monitor',undefined,{'x-admin-secret':admin,'x-traigo-source':'github-actions'});
  assert.equal(otherEntry.body.unknownMarks,1,JSON.stringify(otherEntry));
  assert.equal(otherEntry.body.automation.code,'ENTERED',JSON.stringify(otherEntry));
  assert.equal(q(`SELECT count(*) FROM paper_positions WHERE user_id='${otherUid}' AND status='open'`)[0],'1');
  assert.equal(q(`SELECT count(*) FROM paper_automation_runs WHERE user_id='${otherUid}' AND result->>'code'='ENTERED'`)[0],'1');
  console.log('PASS PAPER: timed-out exits persist EXIT_MARKS_UNKNOWN for their account; cron evaluates/opens/records a different account');

  const swingUid = '2203373d-60cc-49af-b212-e7731f7fb7bf';
  const swingBot = 'paper-btcusdt-swing-reclaim-1d';
  const swingChoice = after.getByLabel('새 봇 전략');
  await swingChoice.selectOption('swing-reclaim');
  assert.equal(await after.getByLabel('새 봇 봉 주기').inputValue(),'1d');
  assert.equal(await after.getByLabel('새 봇 배율').inputValue(),'1');
  const invalidSwing = await call('/api/paper/automation',{action:'start',botId:swingBot,
    symbol:'BTCUSDT',interval:60,signal:'swing-reclaim',timeframe:'1h',leverage:1});
  assert.equal(invalidSwing.body.error,'invalid_swing_control');
  q(`UPDATE paper_automation_settings SET enabled=false WHERE enabled=true;
     INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance,started_at)
     VALUES('${swingUid}',true,10000,10000,now());
     SELECT paper_auto_control('${swingUid}','${swingBot}',true,'BTCUSDT',60,
       '{"signal":"swing-reclaim","timeframe":"1d","leverage":1}'::jsonb);`);
  const swingClockShift = Number(process.env.PAPER_FLOW_SWING_CLOCK_SHIFT_MS || 0);
  assert.ok(Number.isSafeInteger(swingClockShift) && swingClockShift >= 0 && swingClockShift <= 2*86400000);
  // This case means SAME day. Pick a future noon (monotonic for caches) so
  // three quote advances cannot accidentally turn it into a next-day test.
  const swingDay = (Math.floor((Date.now()+offset+swingClockShift)/86400000)+1)*86400000;
  offset = swingDay+12*3600000-Date.now();
  quote(100,'swing');
  const swingEntry = await wake();
  assert.equal(swingEntry.body.automation.code,'ENTERED',JSON.stringify(swingEntry));
  assert.equal(q(`SELECT count(*) FROM paper_positions WHERE user_id='${swingUid}' AND strategy_id='${swingBot}'
    AND side='LONG' AND status='open' AND stop_loss<100 AND take_profit>100`)[0],'1');
  q(`UPDATE paper_automation_settings SET next_run_at=now() WHERE user_id='${swingUid}'`);
  quote(107,'swing');
  const swingExit = await wake();
  assert.equal(swingExit.body.automation.code,'WAIT',JSON.stringify(swingExit));
  assert.equal(q(`SELECT count(*) FROM paper_positions WHERE user_id='${swingUid}' AND strategy_id='${swingBot}'
    AND status='closed' AND exit_reason='TP'`)[0],'1');
  quote(100,'swing');
  q(`UPDATE paper_automation_settings SET next_run_at=now() WHERE user_id='${swingUid}'`);
  const swingRetry = await wake();
  assert.equal(swingRetry.body.automation.code,'WAIT',JSON.stringify({
    result:swingRetry.body.automation,appNow:new Date(Date.now()+offset).toISOString(),
    opened:q(`SELECT opened_at::text FROM paper_positions WHERE user_id='${swingUid}' ORDER BY opened_at`),
  }));
  assert.equal(q(`SELECT count(*) FROM paper_positions WHERE user_id='${swingUid}'`)[0],'1');
  offset+=86400000;quote(100,'swing');
  q(`UPDATE paper_automation_settings SET next_run_at=now() WHERE user_id='${swingUid}'`);
  const nextDaySwing=await wake();
  assert.equal(nextDaySwing.body.automation.code,'ENTERED',JSON.stringify(nextDaySwing));
  assert.equal(q(`SELECT count(*) FROM paper_positions WHERE user_id='${swingUid}'`)[0],'2');
  console.log('PASS PAPER swing: 1d / 1x mobile selection, isolated LONG, TP, no same-day re-entry, next-day entry allowed');
  // Ten independently registered bots must ALL evaluate in one server wakeup.
  // This exercises the app evaluator and money ledger, not ten unrelated campaigns.
  await call('/api/paper/automation',{action:'stop'});
  q(`UPDATE paper_automation_settings SET enabled=false WHERE enabled=true`);
  quote(3000);
  for(const id of q(`SELECT id FROM paper_positions WHERE user_id='${uid}' AND status='open'`))
    assert.equal((await call('/api/paper/close',{positionId:id})).body.ok,true);
  q(`UPDATE paper_accounts SET balance=100000 WHERE user_id='${uid}'`);
  quote(3000);
  for(let i=0;i<10;i++) {
    const started=await call('/api/paper/automation',{action:'start',botId:`runtime-slot-${i}`,
      symbol:'BTCUSDT',interval:60,signal:'trend-follow',timeframe:i%2?'5m':'1m',leverage:1});
    assert.equal(started.status,200,JSON.stringify(started));
  }
  const tenTick=await wake();assert.equal(tenTick.status,200,JSON.stringify(tenTick));
  assert.equal(tenTick.body.automation.processed,10,JSON.stringify(tenTick));
  assert.equal(tenTick.body.automation.results.filter(r=>r.code==='ENTERED').length,10,JSON.stringify(tenTick));
  assert.equal(q("SELECT count(DISTINCT strategy_id) FROM paper_positions WHERE status='open' AND strategy_id LIKE 'runtime-slot-%'")[0],'10');
  const positionsBeforeRetry=q("SELECT count(*) FROM paper_positions")[0];
  due();const tenRetry=await wake();assert.equal(tenRetry.body.automation.processed,10);
  assert.equal(tenRetry.body.automation.results.filter(r=>r.code==='WAIT').length,10);
  assert.equal(q("SELECT count(*) FROM paper_positions")[0],positionsBeforeRetry,'retries cannot duplicate entries');
  const intervalLog=readFileSync(join(tmp,'intervals.log'),'utf8');
  assert.ok(intervalLog.includes('1m'));assert.ok(intervalLog.includes('5m'));
  const delayedStatus=await call('/api/paper/automation');
  assert.equal(delayedStatus.body.bots.filter(b=>b.bot_id.startsWith('runtime-slot-') && b.runtime.code==='OVERDUE').length,10);
  offset=0;quote(3000); // Align fixture clock for fresh per-bot status.
  const runtimeStatus=await call('/api/paper/automation');
  assert.equal(runtimeStatus.body.bots.filter(b=>b.bot_id.startsWith('runtime-slot-') && b.runtime.code==='WAIT' && b.runtime.lastEvaluatedAt).length,10);
  await after.reload({waitUntil:'domcontentloaded'});
  const card=after.getByTestId('paper-bot-runtime-runtime-slot-9');
  await card.waitFor();assert.match(await card.innerText(),/평가 정상 · 관망/);
  assert.match(await card.innerText(),/마지막 평가:/);
  await after.screenshot({path:join(out,'ten-bots-runtime.png'),fullPage:true});
  writeFileSync(join(out,'ten-bots.json'),JSON.stringify({tenTick:tenTick.body,tenRetry:tenRetry.body,runtime:runtimeStatus.body.bots},null,2));
  console.log('PASS 10 actual PAPER bot evaluations + 10 virtual ledger fills in one wakeup; repeat -> 10 WAIT / no duplicates; selected 1m/5m source; mobile last-evaluation and reason');
  await resumed.close();
  writeFileSync(join(out,'evidence.json'),JSON.stringify({localPostgres:true,officialPostgrest:true,fixtureAuth:true,fixtureQuotes:true,browserClosedBeforeTicks:true,serverProcessRestarted:true,firstTick:tick.body,finalStatus:status.body,missingQuotes:noPrice.body,exits,manualShort:{positionId:manualPosition.id,side:manualPosition.side,stopLoss:manualPosition.stop_loss,reply:manualBody}},null,2));
  console.log('PASS browser start -> real API/PostgREST/PG -> browser closed -> server restarted -> repeated cycles -> virtual fill/fee -> stop -> protective SL/TP/LIQUIDATION; MAX_HOLD; history; stale quotes blocked; manual SHORT UI/API/DB/close');
} catch(e) {
  console.log('Offline position diagnostics:',q('SELECT row_to_json(p) FROM paper_positions p'));
  throw e;
} finally {
  await browser?.close();web.kill('SIGTERM');rest.kill('SIGTERM');gateway.closeAllConnections();gateway.close();
  await Promise.all([new Promise(r=>web.exitCode!==null?r():web.once('exit',r)),new Promise(r=>rest.exitCode!==null?r():rest.once('exit',r))]);
  dropScratchDb(target,db);console.log('Offline logs:',tmp);
}
