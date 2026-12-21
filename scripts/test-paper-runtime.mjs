// Exercise the production evaluator and wakeup loop, with only I/O fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const require=createRequire(import.meta.url);
const ts=require('typescript');
require.extensions['.ts']=(module,file)=>module._compile(ts.transpileModule(readFileSync(file,'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:file,
}).outputText,file);
const {runDuePaperAutomation,evaluatePaperAutomation}=require('../src/lib/engine/paperAutomation.ts');
const {paperBotRuntime,paperBotRequestLabel}=require('../src/lib/engine/paperBotRuntime.ts');
function fixture(count=10) {
  const runs=Array.from({length:count},(_,i)=>fixtureRun(i));
  const fills=[],finished=[],reads={price:0,regime:[],account:0,loss:0};
  const sb={from(table){
    const query={select(){return this},eq(){return this},maybeSingle(){reads.account++;return Promise.resolve({data:{balance:10000,started_at:'2026-01-01',is_default:true}})},
      then(resolve){resolve({data:[]})}};
    return query;
  },async rpc(name,args){
    if(name==='paper_auto_claim')return {data:runs.length?[runs.shift()]:[]};
    if(name==='paper_auto_finish'){finished.push(args);return {data:true}};
    if(name==='paper_auto_open'){fills.push(args);return {data:[{status:'OPENED',position_id:'position-'+fills.length}]}};
    throw Error('Unexpected money path '+name);
  }};
  function fixtureRun(i){return {id:'run-'+i,bot_id:'bot-'+i,lease_token:'lease-'+i,
    user_id:'user',paper_account_id:'account',symbol:'BTCUSDT',config:{signal:'trend-follow',timeframe:i===9?'5m':'1m'}}}
  const sources={
    async price(){reads.price++;return {ok:true,price:3000,market:'USDM',source:'BINANCE_USDM_MARK'}},
    async dailyLoss(){reads.loss++;return {verdict:{blockEntries:false}}},
    async regime(args){reads.regime.push(args.interval);return {verdict:{blockEntries:false,reason:'fixture trend',regime:{dataOk:true,trend:'uptrend'}}}},
  };
  return {sb,sources,reads,fills,finished,queued:runs,run:fixtureRun(0)};
}
test('one wakeup evaluates and commits all ten due bots, reusing public quotes only',async()=>{
  const f=fixture();const result=await runDuePaperAutomation(f.sb,f.sources);
  assert.equal(result.processed,10);assert.equal(result.ok,true);assert.equal(f.finished.length,10);
  assert.equal(f.fills.length,10);assert.equal(new Set(f.fills.map(f=>f.p_run_id)).size,10);
  assert.equal(f.reads.price,1);assert.deepEqual(f.reads.regime,['1m','5m']);
  assert.equal(f.reads.account,10);assert.equal(f.reads.loss,10);
  assert.equal((await runDuePaperAutomation(f.sb,f.sources)).code,'NOT_DUE');
});
test('evaluator passes the selected timeframe to the real regime source',async()=>{
  const f=fixture(1);await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.deepEqual(f.reads.regime,['1m']);assert.equal(f.fills.length,1);
});
test('failed bot evaluation is recorded and does not starve other due bots',async()=>{
  const f=fixture(3);let n=0;f.sources.dailyLoss=async()=>{if(++n===1)throw Error('DB down');return {verdict:{blockEntries:false}}};
  const result=await runDuePaperAutomation(f.sb,f.sources);
  assert.equal(result.processed,3);assert.equal(result.ok,false);assert.equal(result.code,'EVALUATION_FAILED');
  assert.equal(f.finished[0].p_result.code,'EVALUATION_FAILED');assert.equal(f.fills.length,2);
});
test('lost finish reply stops claiming and exposes recovery instead of success',async()=>{
  const f=fixture(3),rpc=f.sb.rpc;f.sb.rpc=async(name,args)=>name==='paper_auto_finish'?{error:{message:'timeout'}}:rpc(name,args);
  const result=await runDuePaperAutomation(f.sb,f.sources);
  assert.equal(result.ok,false);assert.equal(result.code,'RECOVERY_PENDING');assert.equal(result.processed,1);
});
test('wakeup respects its time budget without acquiring another lease',async()=>{
  const f=fixture(3);let n=0;const result=await runDuePaperAutomation(f.sb,f.sources,undefined,()=>n++<2?0:30_000);
  assert.equal(result.processed,1);assert.equal(result.code,'BATCH_TIME_LIMIT');assert.equal(f.finished.length,1);
});
test('bot card distinguishes never-run, overdue, claimed, WAIT and failed reads',()=>{
  const i={enabled:true,nextRunAt:'2026-01-01T00:00:00Z',intervalSec:60,nowMs:Date.parse('2026-01-01T00:00:30Z'),run:null};
  assert.equal(paperBotRuntime(i).code,'NEVER_RAN');
  assert.equal(paperBotRuntime({...i,nowMs:i.nowMs+120_000}).code,'OVERDUE');
  const run={state:'DONE',created_at:i.nextRunAt,finished_at:i.nextRunAt,result:{code:'WAIT',message:'추세 불충족'}};
  assert.equal(paperBotRuntime({...i,run}).label,'평가 정상 · 관망');
  assert.equal(paperBotRuntime({...i,run}).reason,'추세 불충족');
  assert.equal(paperBotRuntime({...i,run,unreadable:true}).code,'UNKNOWN');
  assert.equal(paperBotRuntime({...i,run:{...run,state:'CLAIMED',finished_at:null,lease_until:'2026-01-01T00:01:00Z'}}).code,'EVALUATING');
});

test('a protection failure blocks only its account, while other due bots continue',async()=>{
  const f=fixture(3);f.queued[0].paper_account_id='blocked-account';
  const result=await runDuePaperAutomation(f.sb,f.sources,new Map([['blocked-account',{code:'EXIT_MARKS_UNKNOWN',message:'시세 미확인'}]]));
  assert.equal(result.processed,3);assert.equal(f.finished[0].p_result.code,'EXIT_MARKS_UNKNOWN');
  assert.equal(f.fills.length,2);assert.equal(f.finished[1].p_result.code,'ENTERED');
});
test('a committed fill still recovers under an account protection block without another fee',async()=>{
  const f=fixture(1);f.queued[0].entry_position_id='committed-position';
  const result=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code:'EXIT_MARKS_UNKNOWN',message:'시세 미확인'}]]));
  assert.equal(result.code,'ENTERED');assert.equal(f.finished[0].p_result.positionId,'committed-position');
  assert.equal(f.fills.length,0);
});

function ownershipFixture(proofs=[],options={}) {
  const f=fixture(1),settlements=[];
  const p={id:'held-position',user_id:'user',paper_account_id:'account',strategy_id:f.run.bot_id,
    signal_id:'paper-manual-fixture',market:'USDM',status:'open',symbol:'BTCUSDT',side:'LONG',
    entry_price:3000,fill_price:3000,quantity:1,notional:3000,leverage:10,margin:300,
    entry_fee:1.5,remaining_entry_fee_basis:1.5,stop_loss:2900,take_profit:4000,
    liquidation_price:2700,opened_at:'2026-01-01T00:00:00Z'};
  f.sb.from=table=>{
    const filters=[];let selected;
    return {select(){return this},eq(k,v){filters.push(r=>r[k]===v);return this},
      in(k,vs){filters.push(r=>vs.includes(r[k]));return this},limit(n){selected=n;return this},
      maybeSingle(){return Promise.resolve({data:table==='paper_positions'?[p,...(options.extraPositions??[])].find(r=>filters.every(fn=>fn(r))):{balance:10000,started_at:'2026-01-01',is_default:true}})},
      then(resolve){const data=(table==='paper_positions'?[p,...(options.extraPositions??[])]:proofs).filter(r=>filters.every(fn=>fn(r))).slice(0,selected);
        resolve(table==='paper_automation_runs'&&options.unreadable?{data:null,error:options.error??null}:{data,error:null})}};
  };
  const rpc=f.sb.rpc;f.sb.rpc=async(name,args)=>{
    if(name==='paper_settle_close'){settlements.push(args);[p,...(options.extraPositions??[])].find(r=>r.id===args.p_position_id).status='closed';return {data:[{settled:true}]}};
    return rpc(name,args);
  };
  f.sources.regime=async()=>({verdict:{blockEntries:true,reason:'fixture: no new entry after ownership check',regime:{dataOk:true,trend:'uptrend'}}});
  return {...f,p,settlements};
}
const ownedProof=(bot='bot-0')=>({id:'prior-run',entry_position_id:'held-position',user_id:'user',bot_id:bot});
test('a manual position sharing a bot label never receives the bot time exit',async()=>{
  const f=ownershipFixture();const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(f.settlements.length,0);assert.equal(f.p.status,'open');assert.equal(r.code,'WAIT');assert.match(r.message,/소유/);
});
test('an auto-looking manual signal is not ownership without its durable run link',async()=>{
  const f=ownershipFixture();f.p.signal_id='paper-auto:prior-run';
  await evaluatePaperAutomation(f.sb,f.run,f.sources);assert.equal(f.settlements.length,0);
});
test('another bot run link does not grant this bot control of a colliding strategy label',async()=>{
  const f=ownershipFixture([ownedProof('other-bot')]);f.p.signal_id='paper-auto:prior-run';
  await evaluatePaperAutomation(f.sb,f.run,f.sources);assert.equal(f.settlements.length,0);
});
test('unreadable ownership is evaluation failure, never empty ownership or permission to trade',async()=>{
  for(const error of [null,{message:'fixture DB unavailable'}]){
    const f=ownershipFixture([],{unreadable:true,error});const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
    assert.equal(r.code,'EVALUATION_FAILED');assert.match(r.message,/소유/);
    assert.equal(f.settlements.length,0);assert.equal(f.fills.length,0);
  }
});
test('a confirmed historical run plus its signal permits one own time settlement across retries',async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
  await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(f.settlements.length,1);assert.equal(f.settlements[0].p_position_id,f.p.id);assert.equal(f.p.status,'closed');
  await evaluatePaperAutomation(f.sb,f.run,f.sources);assert.equal(f.settlements.length,1);assert.equal(f.fills.length,0);
});
test('a run-link and persisted signal contradiction is not authority to settle',async()=>{
  const f=ownershipFixture([ownedProof()]);const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(r.code,'EVALUATION_FAILED');assert.equal(f.settlements.length,0);
});
test('duplicate control proofs stay ambiguous instead of picking the last bot',async()=>{
  for(const bot of ['bot-0','other-bot']){
    const f=ownershipFixture([ownedProof(),{...ownedProof(bot),id:'other-run'}]);f.p.signal_id='paper-auto:prior-run';
    const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);assert.equal(r.code,'EVALUATION_FAILED');assert.equal(f.settlements.length,0);
  }
});
test('another user run cannot supply ownership even with matching position and bot labels',async()=>{
  const f=ownershipFixture([{...ownedProof(),user_id:'other-user'}]);f.p.signal_id='paper-auto:prior-run';
  await evaluatePaperAutomation(f.sb,f.run,f.sources);assert.equal(f.settlements.length,0);
});
test('ownership read failure and known manual wait keep their real reason in the existing bot status',async()=>{
  for(const unreadable of [true,false]){
    const f=ownershipFixture([],{unreadable});const result=await evaluatePaperAutomation(f.sb,f.run,f.sources);
    const now=Date.now(),v=paperBotRuntime({enabled:true,nextRunAt:new Date(now+60000).toISOString(),intervalSec:60,nowMs:now,
      run:{state:'DONE',created_at:new Date(now).toISOString(),finished_at:new Date(now).toISOString(),result}});
    assert.match(v.reason,/소유/);assert.equal(v.label,unreadable?'평가 실패':'평가 정상 · 관망');
  }
});
test('one bot ownership read failure does not starve another due bot in the same account',async()=>{
  const f=ownershipFixture([],{unreadable:true});f.p.signal_id='paper-auto:prior-run';
  f.queued.push({...f.run,id:'run-1',bot_id:'bot-1',lease_token:'lease-1'});
  f.sources.regime=async()=>({verdict:{blockEntries:false,reason:'fixture trend',regime:{dataOk:true,trend:'uptrend'}}});
  const r=await runDuePaperAutomation(f.sb,f.sources);
  assert.equal(r.processed,2);assert.equal(r.ok,false);
  assert.equal(f.finished[0].p_result.code,'EVALUATION_FAILED');assert.equal(f.finished[1].p_result.code,'ENTERED');
  assert.equal(f.settlements.length,0);assert.equal(f.fills.length,1);
});
test('a colliding manual holding does not prevent managing a separately proven own holding',async()=>{
  const extra={id:'manual-other',user_id:'user',paper_account_id:'account',strategy_id:'bot-0',market:'USDM',status:'open',
    signal_id:'manual-other-signal',symbol:'BTCUSDT',quantity:1,margin:300};
  const f=ownershipFixture([ownedProof()],{extraPositions:[extra]});f.p.signal_id='paper-auto:prior-run';
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.deepEqual(f.settlements.map(x=>x.p_position_id),[f.p.id]);assert.equal(extra.status,'open');
  assert.equal(r.code,'WAIT');assert.match(r.message,/소유/);assert.equal(f.fills.length,0);
});
test('a manual holding arriving during own settlement cannot be adopted or trigger a new entry',async()=>{
  const arrivals=[],f=ownershipFixture([ownedProof()],{extraPositions:arrivals});f.p.signal_id='paper-auto:prior-run';
  const rpc=f.sb.rpc;f.sb.rpc=async(name,args)=>{
    const result=await rpc(name,args);
    if(name==='paper_settle_close')arrivals.push({...f.p,id:'arrived-manual',signal_id:'manual-arrival',status:'open'});
    return result;
  };
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(f.settlements.length,1);assert.equal(arrivals[0].status,'open');
  assert.equal(r.code,'WAIT');assert.match(r.message,/소유/);assert.equal(f.fills.length,0);
});
test('a rejected own settlement leaves the holding open and stops new entries',async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
  const rpc=f.sb.rpc;f.sb.rpc=async(name,args)=>name==='paper_settle_close'?{error:{message:'fixture settlement rejected'}}:rpc(name,args);
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(r.code,'EXIT_FAILED');assert.equal(f.p.status,'open');assert.equal(f.fills.length,0);
});
test('an already-settled response with a still-visible holding cannot duplicate its entry',async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
  const rpc=f.sb.rpc;f.sb.rpc=async(name,args)=>name==='paper_settle_close'?{data:[{settled:false}]}:rpc(name,args);
  f.sources.regime=async()=>({verdict:{blockEntries:false,regime:{dataOk:true,trend:'uptrend'}}});
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(r.code,'WAIT');assert.match(r.message,/이미 1개/);assert.equal(f.fills.length,0);
});
test('account lookup failure after confirmed ownership does not grant a new entry',async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
  const from=f.sb.from;f.sb.from=table=>table==='paper_accounts'?{select(){return this},eq(){return this},
    maybeSingle(){return Promise.resolve({data:null,error:{message:'fixture account unavailable'}})}}:from(table);
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(r.code,'ACCOUNT_UNAVAILABLE');assert.equal(f.settlements.length,1);assert.equal(f.fills.length,0);
});
test('a nondefault enabled bot keeps the account request summary on while the default is off',()=>{
  assert.equal(paperBotRequestLabel([{bot_id:'paper-auto-v1',enabled:false},{bot_id:'eth-bot',enabled:true}]),'반복 실행 요청 켜짐');
});
test('multiple enabled bots keep the request summary on independently of row order',()=>{
  const rows=[{enabled:true},{enabled:false},{enabled:true}];
  assert.equal(paperBotRequestLabel(rows),'반복 실행 요청 켜짐');
  assert.equal(paperBotRequestLabel(rows.reverse()),'반복 실행 요청 켜짐');
});
test('a confirmed empty or all-off bot list shows a stopped request',()=>{
  for(const rows of [[],[{enabled:false},{enabled:false}]])assert.equal(paperBotRequestLabel(rows),'반복 실행 정지');
});
test('an unreadable bot list is not zero enabled bots',()=>{
  for(const rows of [undefined,null,{}])assert.equal(paperBotRequestLabel(rows),'반복 실행 요청 확인 불가');
});
test('malformed enabled flags cannot turn the request summary into on or stopped',()=>{
  for(const rows of [[{enabled:'false'}],[{enabled:1}],[{}],[null],[{enabled:true},{enabled:null}]])
    assert.equal(paperBotRequestLabel(rows),'반복 실행 요청 확인 불가');
});

// Render the actual parent with a completed refresh-store snapshot. Hooks and
// children stay real; SSR has no polling effects or network I/O.
function renderPaperStatus(bots){
  const Module=require('node:module'),React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
  const resolveFile=Module._resolveFilename,tsx=require.extensions['.tsx'];
  const root=resolve(import.meta.dirname,'..');
  Module._resolveFilename=function(path,...rest){return resolveFile.call(this,path.startsWith('@/')?resolve(root,'src',path.slice(2)):path,...rest)};
  require.extensions['.tsx']=(module,file)=>module._compile(ts.transpileModule(readFileSync(file,'utf8'),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true},fileName:file,
  }).outputText,file);
  const store=require('../src/lib/ui/refreshState.ts'),start=store.refreshStart;
  store.refreshStart=()=>store.refreshOk({settings:{enabled:false,config:{}},account:{started_at:'2026-01-01',balance:10000,total_pnl:0,total_fees:0},
    bots,runs:[],positions:[]},Date.now());
  try{return renderToStaticMarkup(React.createElement(require('../src/components/trading/PaperAutomationControl.tsx').PaperAutomationControl));}
  finally{store.refreshStart=start;Module._resolveFilename=resolveFile;if(tsx)require.extensions['.tsx']=tsx;else delete require.extensions['.tsx'];}
}
test('the actual parent renders ON for a nondefault request and names the default control group',()=>{
  const html=renderPaperStatus([{bot_id:'paper-auto-v1',enabled:false},{bot_id:'eth-bot',enabled:true}]);
  assert.match(html,/data-testid="paper-automation-status">반복 실행 요청 켜짐<\/div>/);
  assert.match(html,/role="group" aria-label="기본 봇 서버 반복 제어"/);
});
test('the actual parent renders an unreadable bot list as unknown at the request heading',()=>{
  const html=renderPaperStatus(undefined);
  assert.match(html,/data-testid="paper-automation-status">반복 실행 요청 확인 불가<\/div>/);
});


for(const code of ['EXIT_MARKS_UNKNOWN','PROTECTIVE_CLOSE_FAILED'])test(`${code} blocks entries while a proven own expired holding still settles`,async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
  f.sources.regime=async()=>{throw Error('entry regime must not run under an entry block')};
  const r=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code,message:'계좌 신규 진입 보류'}]]));
  assert.equal(f.settlements.length,1);assert.equal(f.p.status,'closed');assert.equal(f.fills.length,0);
  assert.equal(f.finished[0].p_result.code,code);assert.match(f.finished[0].p_result.message,/1건.*청산 완료/);
  assert.equal(r.processed,1);
  f.queued.push({...f.run,id:'retry-run',lease_token:'retry-lease'});
  const retry=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code,message:'계좌 신규 진입 보류'}]]));
  assert.equal(retry.processed,1);assert.equal(f.finished[1].p_result.code,code);
  assert.doesNotMatch(f.finished[1].p_result.message,/청산 완료/);
  assert.equal(f.settlements.length,1,'a new claimed cycle cannot add another settlement');
});
test('entry-symbol quote failure cannot prevent another owned symbol time exit',async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';f.run.symbol='ETHUSDT';
  const seen=[];f.sources.price=async(_m,symbol)=>{seen.push(symbol);return symbol==='ETHUSDT'
    ?{ok:false,reason:'entry ETH quote unavailable'}:{ok:true,price:3000}};
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(f.settlements.length,1);assert.equal(f.p.status,'closed');assert.equal(f.fills.length,0);
  assert.equal(r.code,'UNKNOWN_PRICE');assert.deepEqual(seen,['BTCUSDT','ETHUSDT']);
});
function twoOwnedPositions(){
  const extra={id:'held-eth',user_id:'user',paper_account_id:'account',strategy_id:'bot-0',
    signal_id:'paper-auto:eth-run',market:'USDM',status:'open',symbol:'ETHUSDT',side:'LONG',
    entry_price:3000,fill_price:3000,quantity:1,notional:3000,leverage:10,margin:300,
    entry_fee:1.5,remaining_entry_fee_basis:1.5,stop_loss:2900,take_profit:4000,
    liquidation_price:2700,opened_at:'2026-01-01T00:00:00Z'};
  const f=ownershipFixture([ownedProof(),{...ownedProof(),id:'eth-run',entry_position_id:extra.id}],{extraPositions:[extra]});
  f.p.signal_id='paper-auto:prior-run';return {...f,extra};
}
test('one unknown holding quote does not starve another known owned holding exit',async()=>{
  const f=twoOwnedPositions();f.sources.price=async(_m,symbol)=>symbol==='BTCUSDT'
    ?{ok:false,reason:'BTC missing'}:{ok:true,price:3000};
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.deepEqual(f.settlements.map(x=>x.p_position_id),[f.extra.id]);
  assert.equal(f.p.status,'open');assert.equal(f.extra.status,'closed');assert.equal(f.fills.length,0);
  assert.equal(r.code,'UNKNOWN_PRICE');assert.match(r.message,/BTC missing/);
});
test('one throwing holding quote does not starve another known owned holding exit',async()=>{
  const f=twoOwnedPositions();f.sources.price=async(_m,symbol)=>{
    if(symbol==='BTCUSDT')throw Error('fixture transport failure');return {ok:true,price:3000};};
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.deepEqual(f.settlements.map(x=>x.p_position_id),[f.extra.id]);
  assert.equal(r.code,'UNKNOWN_PRICE');assert.match(r.message,/BTCUSDT 보유 시세를 확인하지 못했습니다/);assert.equal(f.p.status,'open');assert.equal(f.fills.length,0);
});
test('one rejected settlement does not starve another proven owned holding exit',async()=>{
  const f=twoOwnedPositions(),rpc=f.sb.rpc;f.sb.rpc=async(name,args)=>name==='paper_settle_close'&&args.p_position_id===f.p.id
    ?{error:{message:'fixture first close failed'}}:rpc(name,args);
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.deepEqual(f.settlements.map(x=>x.p_position_id),[f.extra.id]);
  assert.equal(f.p.status,'open');assert.equal(f.extra.status,'closed');assert.equal(f.fills.length,0);
  assert.equal(r.code,'EXIT_FAILED');assert.match(r.message,/first close failed/);
});
test('an entry block never adopts a colliding manual holding or requests entry data',async()=>{
  const f=ownershipFixture();f.sources.price=async()=>{throw Error('manual holding quote must not grant control')};
  const r=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code:'EXIT_MARKS_UNKNOWN',message:'신규 진입 보류'}]]));
  assert.equal(r.code,'EXIT_MARKS_UNKNOWN');assert.equal(f.settlements.length,0);
  assert.equal(f.p.status,'open');assert.equal(f.fills.length,0);
});
test('an entry block still records failed ownership proof instead of claiming protective work succeeded',async()=>{
  const f=ownershipFixture([],{unreadable:true});
  const r=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code:'EXIT_MARKS_UNKNOWN',message:'신규 진입 보류'}]]));
  assert.equal(r.ok,false);assert.equal(r.code,'EVALUATION_FAILED');assert.match(f.finished[0].p_result.message,/소유/);
  assert.equal(f.settlements.length,0);assert.equal(f.fills.length,0);
});


test('an actual settlement failure takes precedence over an unknown quote and account entry block',async()=>{
  const f=twoOwnedPositions(),rpc=f.sb.rpc;
  f.sources.price=async(_m,symbol)=>symbol==='ETHUSDT'?{ok:false,reason:'ETH missing'}:{ok:true,price:3000};
  f.sb.rpc=async(name,args)=>name==='paper_settle_close'?{error:{message:'known BTC close rejected'}}:rpc(name,args);
  const r=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code:'PROTECTIVE_CLOSE_FAILED',message:'prior sweep failed'}]]));
  assert.equal(r.ok,false);assert.equal(r.code,'EXIT_FAILED');assert.match(f.finished[0].p_result.message,/known BTC close rejected/);
  assert.equal(f.p.status,'open');assert.equal(f.extra.status,'open');assert.equal(f.fills.length,0);
});
test('an unknown own quote preserves the established account block code and both real reasons',async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
  f.sources.price=async()=>({ok:false,reason:'own BTC missing'});
  const r=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code:'PROTECTIVE_CLOSE_FAILED',message:'prior sweep failed'}]]));
  assert.equal(r.code,'PROTECTIVE_CLOSE_FAILED');assert.match(f.finished[0].p_result.message,/prior sweep failed.*own BTC missing/);
  assert.equal(f.p.status,'open');assert.equal(f.fills.length,0);
});
test('a throwing settlement read still permits another proven known holding exit',async()=>{
  const f=twoOwnedPositions(),from=f.sb.from;
  f.sb.from=table=>{const query=from(table),eq=query.eq.bind(query);let first=false;
    query.eq=(key,val)=>{if(table==='paper_positions'&&key==='id'&&val===f.p.id)first=true;return eq(key,val)};
    const single=query.maybeSingle.bind(query);query.maybeSingle=()=>first?Promise.reject(Error('fixture close lookup failed')):single();return query;};
  const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
  assert.equal(r.code,'EXIT_FAILED');assert.match(r.message,/1건 봇 보유 청산 완료.*청산 결과를 확인하지 못했습니다/);
  assert.equal(f.p.status,'open');assert.equal(f.extra.status,'closed');assert.equal(f.fills.length,0);
});

test('a held-symbol outage retains the exit monitor account fence code',async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
  f.sources.price=async()=>({ok:false,reason:'own BTC missing'});
  const r=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code:'EXIT_MARKS_UNKNOWN',message:'account quote missing'}]]));
  assert.equal(r.code,'EXIT_MARKS_UNKNOWN');assert.equal(f.finished[0].p_result.code,'EXIT_MARKS_UNKNOWN');
  assert.match(f.finished[0].p_result.message,/account quote missing.*own BTC missing/);
  assert.equal(f.p.status,'open');assert.equal(f.settlements.length,0);assert.equal(f.fills.length,0);
});

const badEntrySettings = [
  [{signal:'not-a-strategy'},'SIGNAL_UNKNOWN'],
  [{timeframe:'not-a-timeframe'},'TIMEFRAME_UNKNOWN'],
  [{leverage:0},'LEVERAGE_UNKNOWN'],
  [{signal:'swing-reclaim',timeframe:'1m',leverage:5},'SWING_SETTINGS_INVALID'],
];
for(const [config,code] of badEntrySettings)for(const [mark,reason] of [[2800,'SL'],[4100,'TP'],[2600,'LIQUIDATION']])
 test(`${code} fences entry but still settles an owned ${reason} holding`,async()=>{
  const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
  f.run.config={...f.run.config,...config};f.queued[0].config=f.run.config;f.sources.price=async()=>({ok:true,price:mark});
  f.sources.regime=async()=>{throw Error('invalid entry must not request regime')};
  const r=await runDuePaperAutomation(f.sb,f.sources);
  assert.equal(r.processed,1);assert.equal(f.settlements.length,1);assert.equal(f.p.status,'closed');
  assert.equal(f.settlements[0].p_exit_reason,reason);assert.equal(f.fills.length,0);
  assert.equal(f.reads.loss,0);assert.equal(f.finished[0].p_result.code,code);
  assert.match(f.finished[0].p_result.message,/1건 봇 보유 청산 완료/);
  f.queued.push({...f.run,id:'invalid-retry',lease_token:'retry'});
  await runDuePaperAutomation(f.sb,f.sources);assert.equal(f.settlements.length,1);
 });
test('an unknown entry signal cannot invent a default time policy for an old holding',async()=>{
 const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';f.run.config.signal='not-a-strategy';
 const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
 assert.equal(r.code,'SIGNAL_UNKNOWN');assert.equal(f.p.status,'open');assert.equal(f.settlements.length,0);assert.equal(f.fills.length,0);
});
for(const [config,code] of badEntrySettings.filter(([,code])=>code==='TIMEFRAME_UNKNOWN'||code==='LEVERAGE_UNKNOWN'))test(`${code} cannot suppress the known strategy time policy`,async()=>{
 const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';f.run.config={...f.run.config,...config};
 const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
 assert.equal(r.code,code);assert.equal(f.settlements.length,1);assert.equal(f.settlements[0].p_exit_reason,'MAX_HOLD');assert.equal(f.fills.length,0);
});
test('bad entry settings never grant ownership over a colliding manual holding',async()=>{
 const f=ownershipFixture();f.run.config.signal='not-a-strategy';
 f.sources.price=async()=>{throw Error('must not manage a manual position')};
 const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
 assert.equal(r.code,'SIGNAL_UNKNOWN');assert.equal(f.p.status,'open');assert.equal(f.settlements.length,0);assert.equal(f.fills.length,0);
});
test('a failed owned settlement is not hidden behind an entry configuration error',async()=>{
 const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';f.run.config.timeframe='invalid';f.queued[0].config=f.run.config;
 f.sources.price=async()=>({ok:true,price:2800});const rpc=f.sb.rpc;
 f.sb.rpc=async(name,args)=>name==='paper_settle_close'?{error:{message:'fixture rejected SL settlement'}}:rpc(name,args);
 const r=await runDuePaperAutomation(f.sb,f.sources);
 assert.equal(r.ok,false);assert.equal(r.code,'EXIT_FAILED');assert.match(f.finished[0].p_result.message,/rejected SL/);assert.equal(f.p.status,'open');assert.equal(f.fills.length,0);
});
test('an entry settings error with no holding never requests entry price or regime',async()=>{
 const f=fixture(1);f.run.config.signal='not-a-strategy';f.sources.price=async()=>{throw Error('must not request entry price')};
 const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);assert.equal(r.code,'SIGNAL_UNKNOWN');assert.equal(f.fills.length,0);
});
test('unreadable ownership still blocks all actions under bad entry settings',async()=>{
 const f=ownershipFixture([],{unreadable:true});f.p.signal_id='paper-auto:prior-run';f.run.config.timeframe='invalid';
 const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
 assert.equal(r.code,'EVALUATION_FAILED');assert.match(r.message,/소유/);assert.equal(f.p.status,'open');assert.equal(f.fills.length,0);
});
test('bad entry timeframe preserves the known swing holding period rather than the default',async()=>{
 const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';
 f.p.opened_at=new Date(Date.now()-100*3600000).toISOString();
 f.run.config={signal:'swing-reclaim',timeframe:'invalid',leverage:1};
 const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
 assert.equal(r.code,'TIMEFRAME_UNKNOWN');assert.equal(f.p.status,'open');assert.equal(f.settlements.length,0);assert.equal(f.fills.length,0);
});
test('an account entry fence still permits known time exits with bad entry settings',async()=>{
 const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';f.queued[0].config.timeframe='invalid';
 const r=await runDuePaperAutomation(f.sb,f.sources,new Map([['account',{code:'EXIT_MARKS_UNKNOWN',message:'other holding quote missing'}]]));
 assert.equal(r.code,'EXIT_MARKS_UNKNOWN');assert.match(f.finished[0].p_result.message,/1건.*청산 완료/);
 assert.equal(f.settlements.length,1);assert.equal(f.settlements[0].p_exit_reason,'MAX_HOLD');assert.equal(f.fills.length,0);
});
for(const [config,code] of [
 [{signal:'swing-reclaim',timeframe:'invalid',leverage:1},'TIMEFRAME_UNKNOWN'],
 [{signal:'swing-reclaim',timeframe:'1d',leverage:0},'LEVERAGE_UNKNOWN'],
 [{signal:'swing-reclaim',timeframe:'1m',leverage:1},'SWING_SETTINGS_INVALID'],
])for(const delta of [-1,0,1])test(`${code} respects the swing 14-day boundary at ${delta}ms`,async t=>{
 const at=Date.parse('2026-11-30T00:00:00Z');t.mock.method(Date,'now',()=>at);
 const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';f.run.config=config;
 f.p.opened_at=new Date(at-(14*24*3600000+delta)).toISOString();
 const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);assert.equal(r.code,code);assert.equal(f.fills.length,0);
 assert.equal(f.settlements.length,delta<0?0:1);
 if(delta>=0)assert.equal(f.settlements[0].p_exit_reason,'MAX_HOLD');
});
test('an unknown own quote and unknown signal keep both real reasons without inventing a close',async()=>{
 const f=ownershipFixture([ownedProof()]);f.p.signal_id='paper-auto:prior-run';f.run.config.signal='not-a-strategy';
 f.sources.price=async()=>({ok:false,reason:'own mark unreadable'});
 const r=await evaluatePaperAutomation(f.sb,f.run,f.sources);
 assert.equal(r.code,'UNKNOWN_PRICE');assert.match(r.message,/own mark unreadable/);assert.match(r.message,/알 수 없는 진입 전략/);
 assert.equal(f.p.status,'open');assert.equal(f.settlements.length,0);assert.equal(f.fills.length,0);
});
