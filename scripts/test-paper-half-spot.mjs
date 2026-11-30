import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f}).outputText,f);
const {PAPER_EXECUTION_SLOTS,runPaperExecutionSlot:run,openPaperExecutionSlot:entry}=require('../src/lib/engine/paperResearchSlots.ts');
const id='wedom-half-one-r-spot-paper-v1',scope={userId:'u',accountId:'a',positionId:'p'},quote={price:'110',at:'2026-11-30T00:00:00Z'};
const waiting={paper:true,code:'WAIT_FILL',filled:'0',toFill:'5'};
test('independent execution registration preserves original strategies and rejects unknown selection',()=>{
 assert.deepEqual(PAPER_EXECUTION_SLOTS.map(x=>x.id),[id]);assert.throws(()=>run('my-original-v1',{},scope,quote,null),/Unknown PAPER/);
});
test('no PAPER broker is DATA_REQUIRED and never settles',async()=>{const calls=[];const sb={async rpc(n,a){calls.push(a.p_action);return{data:waiting}}};assert.equal((await run(id,sb,scope,quote,null)).code,'DATA_REQUIRED');assert.deepEqual(calls,['EVALUATE']);});
test('a non-PAPER broker is never called',async()=>{let called=false;const broker={mode:'LIVE',async fill(){called=true;}};assert.equal((await run(id,{rpc:async()=>({data:waiting})},scope,quote,broker)).code,'DATA_REQUIRED');assert.equal(called,false);});
for(const bad of [{quantity:'0'},{mode:'TESTNET'},{requestId:'another-intent'}])test('unconfirmed/foreign fill report cannot settle '+JSON.stringify(bad),async()=>{
 const actions=[],sb={async rpc(n,a){actions.push(a.p_action);return{data:waiting}}};
 const broker={mode:'PAPER',async fill(r){return{mode:'PAPER',requestId:r.requestId,receiptId:'r',quantity:'5',price:'110',at:quote.at,...bad};}};
 assert.equal((await run(id,sb,scope,quote,broker)).code,'FILL_REQUIRED');assert.deepEqual(actions,['EVALUATE']);
});
test('unknown RPC result and exceptions are not reported as empty account/success',async()=>{
 for(const sb of [{rpc:async()=>({data:null})},{rpc:async()=>{throw Error('offline')}}])assert.equal((await run(id,sb,scope,quote,null)).code,'DATA_REQUIRED');
});
test('broker exception stays unknown and sends no settlement/protection call',async()=>{
 const actions=[],sb={async rpc(n,a){actions.push(a.p_action);return{data:waiting}}};const broker={mode:'PAPER',async fill(){throw Error('uncertain')}};
 assert.equal((await run(id,sb,scope,quote,broker)).code,'PAPER_FILL_UNKNOWN');assert.deepEqual(actions,['EVALUATE']);
});
test('an unknown RPC verdict is not a successful PAPER result',async()=>{
 assert.equal((await run(id,{rpc:async()=>({data:{paper:true,code:'MADE_UP_SUCCESS'}})},scope,quote,null)).code,'DATA_REQUIRED');
});
test('missing or unreadable remaining quantity never reaches the broker',async()=>{
 for(const toFill of [null,undefined,'NaN','Infinity','0']){let called=false;const broker={mode:'PAPER',async fill(){called=true;return null;}};
  assert.equal((await run(id,{rpc:async()=>({data:{...waiting,toFill}})},scope,quote,broker)).code,'DATA_REQUIRED');assert.equal(called,false);
 }
});
test('entry only accepts PAPER receipts, never a LIVE or TESTNET execution',async()=>{
 for(const mode of ['LIVE','TESTNET']){let called=false;assert.equal((await entry(id,{rpc:async()=>{called=true;}},scope,{mode},'90')).code,'PAPER_ENTRY_FILL_REQUIRED');assert.equal(called,false);}
});

for(const [label,report] of [['undefined',undefined],['false',false],['empty object',{}],['empty array',[]]])
test('malformed PAPER receipt remains visible without settlement: '+label,async()=>{
 const actions=[],sb={async rpc(n,a){actions.push(a.p_action);return{data:waiting}}};
 const broker={mode:'PAPER',async fill(){return report;}};
 const result=await run(id,sb,scope,quote,broker);
 assert.equal(result.code,'FILL_REQUIRED');assert.equal(result.paper,true);
 assert.deepEqual(actions,['EVALUATE']);
});

for(const [label,badQuote] of [['missing',undefined],['null',null],['empty',{}],
 ['no price',{at:quote.at}],['no time',{price:'110'}],['numeric price',{price:110,at:quote.at}]])
test('unreadable quote is DATA_REQUIRED before any PAPER intent: '+label,async()=>{
 const actions=[];let fills=0;
 const sb={async rpc(n,a){actions.push(a.p_action);return{data:waiting}}};
 const broker={mode:'PAPER',async fill(){fills++;return null;}};
 const result=await run(id,sb,scope,badQuote,broker);
 assert.equal(result.code,'DATA_REQUIRED');assert.equal(result.paper,true);
 assert.deepEqual(actions,[]);assert.equal(fills,0);
});
