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
const {paperBotRuntime}=require('../src/lib/engine/paperBotRuntime.ts');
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
