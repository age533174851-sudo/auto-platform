import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(module,file)=>module._compile(ts.transpileModule(readFileSync(file,'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:file,
}).outputText,file);
const {ADAPTIVE_PAPER_V1:P,freshAdaptivePaperSlot:fresh,decideAdaptivePaper:decide,
  acknowledgeAdaptivePaper:ack,adaptivePaperCash:cash,adaptiveBreakEven:breakEven,recordAdaptiveCarry,
  reserveAdaptivePaperDecision:reserve,commitAdaptivePaperReport:commit}=require('../src/lib/engine/paperAdaptiveSlot.ts');
const {adaptiveResearchFixture:fixture,runAdaptivePaperResearchSlot:run,compareAdaptivePaperResearch:compare}=require('../src/lib/engine/adaptivePaperResearch.ts');
const registry=require('../src/lib/engine/paperResearchSlots.ts');
const clone=x=>JSON.parse(JSON.stringify(x));
const f=fixture(),market=(i=0,over={})=>({...clone(f.frames[i]),...over});
function start(){return fresh('slot-a',10000,f.at,f.entry,f.stop);}
let serial=0;
function report(s,over={}){
 const o=s.pending,buy=['ENTER','ADD'].includes(o.kind),protect=o.kind==='MOVE_STOP',cancel=o.kind==='CANCEL_STOP',price=protect?o.price:o.price*(1+(buy?1:-1)*P.slippagePct/100);
 return {eventId:`event-${++serial}`,intentId:o.id,expectedVersion:s.version,at:o.at,
  status:cancel?'CANCELLED':protect?'ACTIVE':'FILLED',filled:protect||cancel?0:o.quantity,averagePrice:protect||cancel?null:price,
  protectedQuantity:protect?o.quantity:undefined,stopPrice:protect?o.price:undefined,cancelledOrderId:cancel?o.targetProtectionId:undefined,
  fee:protect||cancel?0:o.quantity*price*P.feeRate,...over};
}
function execute(s,m){const next=decide(s,m);if(!next.state.pending)return next.state;return ack(next.state,report(next.state,{eventId:`fixture-${next.state.pending.id}`})).state;}
function opened(){let s=execute(start(),market());s=execute(s,market());assert.ok(s.protectionId);return s;}

test('new separate registered research slot executes three exit policies; factor stays DATA_REQUIRED',()=>{
 assert.equal(registry.PAPER_ADAPTIVE_RESEARCH_SLOT.id,P.id);assert.equal(registry.PAPER_RESEARCH_SLOTS[0].status,'DATA_REQUIRED');
 const c=compare();assert.equal(c.outOfSampleVerified,false);assert.equal(c.results.length,3);
 for(const r of c.results){assert.equal(r.provenance,'SYNTHETIC_FIXTURE');assert.equal(r.state.closed,true);assert.equal(r.state.sleeve.positions.SYNTHETIC??0,0);assert.equal(r.state.sleeve.allocated,10000);assert.ok(r.fees>0);assert.equal(r.winLossRatio,null);}
 const entries=r=>r.decisions.filter(d=>d.kind==='ENTER'||d.kind==='ADD').map(d=>[d.at,d.kind,d.quantity]);
 assert.deepEqual(entries(c.results[0]),entries(c.results[1]));assert.deepEqual(entries(c.results[1]),entries(c.results[2]));
 assert.ok(c.results.find(r=>r.mode==='ADAPTIVE').decisions.some(d=>d.kind==='TAKE_HALF'));
});
test('intent never credits a position, fee, cash debit or protection before a report',()=>{
 const s=start(),r=decide(s,market());assert.equal(r.decision.kind,'ENTER');assert.equal(r.state.sleeve.positions.SYNTHETIC??0,0);
 assert.equal(cash(r.state),10000);assert.equal(r.state.protectionId,null);assert.equal(s.pending,null);
 assert.equal(decide(r.state,market(1)).decision.kind,'WAIT');assert.match(decide(r.state,market(1)).decision.reason,/PENDING/);
});
test('partial entry, cumulative fee/average and duplicate report survive serialized restart',()=>{
 let s=decide(start(),market()).state;const o=s.pending,one=report(s,{status:'PARTIAL',filled:2,averagePrice:101,fee:.101});
 s=ack(s,one).state;assert.equal(s.sleeve.positions.SYNTHETIC,2);assert.equal(s.sleeve.avgPrices.SYNTHETIC,101);
 const restarted=clone(s);assert.deepEqual(ack(restarted,one).state,restarted);
 assert.equal(ack(restarted,one).code,'DUPLICATE_REPORT');
 const r=report(restarted,{filled:o.quantity,averagePrice:101,fee:o.quantity*101*.0005});
 s=ack(restarted,r).state;assert.equal(s.sleeve.positions.SYNTHETIC,o.quantity);assert.equal(s.sleeve.fees,o.quantity*101*.0005);
 assert.equal(s.protectionId,null);assert.equal(decide(s,market()).decision.kind,'MOVE_STOP');
});
test('stale version and backwards cumulative quantities cannot mutate ledger',()=>{
 const s=decide(start(),market()).state,r=report(s);assert.equal(ack(s,{...r,expectedVersion:s.version-1}).code,'STALE_REPORT');
 const partial=ack(s,report(s,{status:'PARTIAL',filled:2,averagePrice:101,fee:.101})).state;
 assert.equal(ack(partial,report(partial,{filled:1,averagePrice:101,fee:.05})).code,'INVALID_REPORT');
 assert.equal(partial.sleeve.positions.SYNTHETIC,2);
});
test('unknown/old price, future facts and LIVE provenance never reserve a decision',()=>{
 const s=opened();for(const over of [{price:NaN},{priceAt:f.at-60001},{factsAt:f.at+1},{priceAt:f.at+1},{provenance:'LIVE'}]){
  const r=decide(s,market(0,over));assert.equal(r.decision.kind,'WAIT');assert.equal(r.state,s);assert.match(r.decision.reason,/DATA_REQUIRED/);
 }
});
test('unprotected position cannot add; active protection requires exact quantity and trigger readback',()=>{
 let s=execute(start(),market());s=decide(s,market()).state;assert.equal(s.pending.kind,'MOVE_STOP');
 const r=report(s);assert.equal(ack(s,{...r,protectedQuantity:r.protectedQuantity-1}).code,'PROTECTION_READBACK_REQUIRED');assert.equal(s.protectionId,null);
 s=ack(s,r).state;assert.equal(s.protectedQty,s.sleeve.positions.SYNTHETIC);
 assert.equal(decide(s,market(1)).decision.kind,'ADD');
});
test('protection failure is explicit and risk-reducing exit ignores failed entry gates',()=>{
 let s=execute(start(),market());s=decide(s,market()).state;
 const r=ack(s,report(s,{status:'REJECTED',filled:0,averagePrice:null,fee:0}));assert.equal(r.code,'PROTECTION_FAILED');
 const exit=decide(r.state,market(1,{signalValid:false,liquidNotional:null,trend:'UNKNOWN'}));
 assert.equal(exit.decision.kind,'EXIT');assert.equal(exit.decision.intent.quantity,r.state.sleeve.positions.SYNTHETIC);
});
test('planned entries are bounded, never average into loss or repeat on the same observation',()=>{
 let s=opened();assert.equal(decide(s,market()).decision.kind,'WAIT');
 assert.equal(decide(s,market(1,{price:100.5})).decision.kind,'WAIT');
 for(const i of [1,2]){s=execute(s,market(i));s=execute(s,market(i));s=execute(s,market(i));}
 assert.equal(s.entries,3);assert.equal(decide(s,market(3,{price:103})).decision.kind,'WAIT');
 assert.ok(s.boughtNotional<=s.capitalBudget);assert.ok(cash(s)>=0);
 const stop=market(3,{price:s.initialStop});const exit=decide(s,stop);
 const closed=ack(exit.state,report(exit.state)).state;
 assert.ok(closed.sleeve.allocated-cash(closed)<=s.riskBudget+1e-7,'actual adverse stop cash debit stays within planned total risk');
});
test('liquidity, volatility and spread constrain additional entries',()=>{
 const s=opened();for(const over of [{liquidNotional:1},{volatility:.10},{spread:.01},{support:120},{thesisValid:false}]){
  const d=decide(s,market(1,over));assert.notEqual(d.decision.kind,'ADD');
 }
});
test('half-profit is a candidate until actual fill; then protection uses only remaining quantity and costs',()=>{
 const s=opened(),next=decide(s,market(3));assert.equal(next.decision.kind,'TAKE_HALF');assert.equal(next.state.partialTaken,false);
 const oldQuantity=s.sleeve.positions.SYNTHETIC;
 const filled=ack(next.state,report(next.state)).state;assert.equal(filled.partialTaken,true);
 assert.equal(filled.sleeve.positions.SYNTHETIC,oldQuantity-next.decision.intent.quantity);
 const p=decide(filled,market(3));assert.equal(p.decision.kind,'MOVE_STOP');
 assert.equal(p.decision.intent.quantity,filled.sleeve.positions.SYNTHETIC);assert.ok(p.decision.intent.price>=breakEven(filled));
 assert.equal(p.state.protectionId,s.protectionId,'old stop is kept until active readback');
 const a=ack(p.state,report(p.state)).state;assert.equal(a.stop,p.decision.intent.price);assert.equal(a.protectedQty,a.sleeve.positions.SYNTHETIC);
});
test('realized profit replacing unrealized profit cannot inflate peak equity or invent drawdown',()=>{
 const s=opened(),n=decide(s,market(3)).state;
 const beforePeak=n.sleeve.peakEquity,r=ack(n,report(n)).state;
 assert.ok(r.sleeve.peakEquity<=beforePeak+1e-7,'one profit must not be counted as both realized and full unrealized');
 const remaining=r.sleeve.positions.SYNTHETIC,average=r.sleeve.avgPrices.SYNTHETIC;
 assert.ok(Math.abs(r.sleeve.unrealizedPnl-remaining*(108-average))<1e-7);
});
test('partial exit then cancelled remainder keeps exact actual position and costs',()=>{
 let s=decide(opened(),market(3)).state;const before=s.sleeve.positions.SYNTHETIC;
 s=ack(s,report(s,{status:'PARTIAL',filled:1,averagePrice:108,fee:.054})).state;
 assert.equal(s.sleeve.positions.SYNTHETIC,before-1);assert.equal(s.partialTaken,true);
 assert.match(decide(s,market(4)).decision.reason,/PENDING/);
 s=ack(s,report(s,{status:'CANCELLED',filled:1,averagePrice:108,fee:.054})).state;
 assert.equal(s.pending,null);assert.equal(decide(s,market(4)).decision.intent.quantity,before-1);
});
test('stop never widens after a lower high-water observation; cost price protects remaining net value',()=>{
 const result=run();const stops=result.decisions.filter(x=>x.kind==='MOVE_STOP');assert.ok(stops.length>=2);
 const prices=result.state.log.filter(x=>x.kind==='MOVE_STOP');assert.ok(prices.length>=2);
 let s=opened();s=ack(decide(s,market(3)).state,report(decide(s,market(3)).state)).state;
 const be=breakEven(s),q=s.sleeve.positions.SYNTHETIC,a=s.sleeve.avgPrices.SYNTHETIC;
 assert.ok(q*(be*(1-.0002)*(1-.0005)-a)-s.sleeve.fees>=-1e-7);
});
test('weak bounce exits independently, structure failure and hold deadline also reduce risk',()=>{
 const r=run('ADAPTIVE','WEAK_BOUNCE');assert.ok(r.decisions.some(x=>x.kind==='EXIT'&&x.reason.includes('약반등')));
 const s=opened();assert.equal(decide(s,market(1,{thesisValid:false})).decision.kind,'EXIT');
 const at=s.createdAt+P.maxHoldMs;assert.equal(decide(s,market(1,{at,priceAt:at,factsAt:at})).decision.kind,'EXIT');
});
test('rejected first order is not a fabricated closed position',()=>{
 const s=decide(start(),market()).state,r=ack(s,report(s,{status:'REJECTED',filled:0,averagePrice:null,fee:0}));
 assert.equal(r.state.closed,false);assert.equal(r.code,'REJECTED');assert.equal(r.state.halt,'ORDER_REJECTED');assert.equal(cash(r.state),10000);
});
test('incorrect fill prices, fees and overfills are rejected without changing a snapshot',()=>{
 const s=decide(start(),market()).state;
 for(const over of [{averagePrice:500},{fee:1000},{filled:s.pending.quantity+1},{at:f.at-1}])assert.equal(ack(s,report(s,over)).state,s);
});
test('ten pure research snapshots remain isolated and same report cannot credit another slot',()=>{
 const slots=Array.from({length:10},(_,i)=>decide(fresh(`slot-${i}`,10000,f.at,f.entry,f.stop),market()).state);
 const r=report(slots[0]);const changed=ack(slots[0],r);assert.ok(changed.state.sleeve.positions.SYNTHETIC>0);
 for(const s of slots.slice(1)){assert.equal(ack(s,r).code,'STALE_REPORT');assert.equal(s.sleeve.positions.SYNTHETIC??0,0);}
});
test('cash research cannot silently ingest unimplemented funding/borrow charges',()=>{
 assert.equal(recordAdaptiveCarry(start(),0).sleeve.fees,0);assert.throws(()=>recordAdaptiveCarry(start(),1),/CARRY_ADAPTER_REQUIRED/);
});
test('historical prefix decisions do not read later frames',()=>{
 let a=start(),b=start();const frames=clone(f.frames);frames[7].price=999999;
 for(let i=0;i<3;i++){a=execute(a,f.frames[i]);b=execute(b,frames[i]);assert.deepEqual(a,b);}
});
test('durable CAS emits one intent across simultaneous wakes and restart preserves its ID',async()=>{
 let state=start(),writes=0;
 const store={async load(){return clone(state);},async compareAndSwap(id,v,next){if(state.version!==v)return false;state=clone(next);writes++;return true;}};
 const results=await Promise.all([reserve('slot-a',market(),store),reserve('slot-a',market(),store)]);
 assert.equal(results.filter(x=>x.decision.kind==='ENTER').length,1);assert.equal(writes,1);
 const id=state.pending.id,restarted=await reserve('slot-a',market(1),store);
 assert.equal(restarted.decision.kind,'WAIT');assert.equal(state.pending.id,id);assert.equal(state.sleeve.positions.SYNTHETIC??0,0);
});
test('durable fill commit lost reply/restart is once; CAS failure never claims an uncommitted fill',async()=>{
 let state=decide(start(),market()).state,conflict=true,writes=0;
 const store={async load(){return clone(state);},async compareAndSwap(id,v,next){if(conflict||state.version!==v)return false;state=clone(next);writes++;return true;}};
 const r=report(state);assert.equal((await commit('slot-a',r,store)).code,'CAS_CONFLICT');assert.equal(state.sleeve.positions.SYNTHETIC??0,0);
 conflict=false;await commit('slot-a',r,store);const once=clone(state);
 assert.equal((await commit('slot-a',r,store)).code,'DUPLICATE_REPORT');assert.deepEqual(state,once);assert.equal(writes,1);
});
test('replacement stop is recorded active before a single namespaced old-stop cancellation',()=>{
 let s=opened(),old=s.protectionId;s=execute(s,market(1));
 const resize=decide(s,market(1));assert.equal(resize.decision.kind,'MOVE_STOP');
 assert.equal(resize.state.protectionId,old);assert.equal(resize.state.protections.length,1);
 s=ack(resize.state,report(resize.state)).state;assert.equal(s.protections.length,2);
 const next=decide(s,market(1));assert.equal(next.decision.kind,'CANCEL_STOP');assert.equal(next.decision.intent.targetProtectionId,old);
 const bad=ack(next.state,report(next.state,{cancelledOrderId:'another-slot-stop'}));
 assert.equal(bad.code,'CANCELLATION_READBACK_REQUIRED');assert.equal(bad.state.protections.length,2);
 s=ack(next.state,report(next.state)).state;assert.equal(s.protections.length,1);assert.notEqual(s.protectionId,old);
});
test('position close never invents stop cleanup; exact cancellation remains possible without a price',()=>{
 const before=opened(),exit=decide(before,market(1,{thesisValid:false}));let s=ack(exit.state,report(exit.state)).state;
 assert.equal(s.closed,true);assert.equal(s.protections.length,1);assert.equal(s.protectionId,before.protectionId);
 const next=decide(s,market(2,{price:NaN}));assert.equal(next.decision.kind,'CANCEL_STOP');
 assert.equal(next.decision.intent.targetProtectionId,before.protectionId);
 s=ack(next.state,report(next.state)).state;assert.equal(s.protections.length,0);assert.equal(s.protectedQty,0);
});
test('full quantity in PARTIAL then terminal confirmation closes once and preserves cleanup evidence',()=>{
 let s=decide(opened(),market(1,{thesisValid:false})).state;
 s=ack(s,report(s,{status:'PARTIAL'})).state;assert.equal(s.sleeve.positions.SYNTHETIC??0,0);assert.equal(s.closed,false);
 s=ack(s,report(s)).state;assert.equal(s.closed,true);assert.equal(s.pending,null);assert.equal(s.protections.length,1);
});
test('missing active protection record or corrupt mark cannot be presented as a valid protected state',()=>{
 const s=opened(),missing=clone(s);missing.protections=[];
 assert.match(decide(missing,market(1)).decision.reason,/STATE_REQUIRED/);
 const bad=clone(s);bad.sleeve.maxDrawdownPct=NaN;assert.match(decide(bad,market(1)).decision.reason,/STATE_REQUIRED/);
});
test('same observation WAIT is a no-op CAS; later evaluation still persists its time and mark',async()=>{
 let state=decide(opened(),market()).state,writes=0;
 const store={async load(){return clone(state);},async compareAndSwap(id,v,n){if(state.version!==v)return false;state=clone(n);writes++;return true;}};
 const before=clone(state);await reserve('slot-a',market(),store);await reserve('slot-a',market(),store);
 assert.equal(writes,0);assert.deepEqual(state,before);
 const later=market(1,{signalValid:false});await reserve('slot-a',later,store);assert.equal(writes,1);assert.equal(state.evaluatedAt,later.at);
 await reserve('slot-a',later,store);assert.equal(writes,1);
});
test('terminal report without average retains only already recorded cumulative fills',()=>{
 let s=decide(opened(),market(1,{thesisValid:false})).state;
 s=ack(s,report(s,{status:'PARTIAL'})).state;const before=clone(s);
 const final=ack(s,report(s,{averagePrice:null}));assert.equal(final.code,'POSITION_CLOSED');
 assert.equal(final.state.sleeve.realizedPnl,before.sleeve.realizedPnl);assert.equal(final.state.sleeve.fees,before.sleeve.fees);
 const initial=decide(start(),market()).state;
 assert.equal(ack(initial,report(initial,{averagePrice:null})).code,'FILL_CONTRACT_VIOLATION');
});
test('confirmed-flat cleanup does not consume a future quote/fact or cancel another slot',()=>{
 const e=decide(opened(),market(1,{thesisValid:false})),s=ack(e.state,report(e.state)).state;
 const m=market(2,{price:999999,priceAt:f.at+1e9,factsAt:f.at+1e9});
 const d=decide(s,m);assert.equal(d.decision.kind,'CANCEL_STOP');
 assert.equal(d.decision.intent.price,s.protections[0].stop);assert.equal(d.decision.intent.targetProtectionId,s.protections[0].id);
 const bad=clone(opened());bad.stop=NaN;bad.protections[0].stop=NaN;assert.match(decide(bad,market(1)).decision.reason,/STATE_REQUIRED/);
});
test('corrupt restored closed flag, pending quantities and foreign stop namespace never emit actions',()=>{
 const closed=clone(opened());closed.closed=true;
 assert.match(decide(closed,market(1)).decision.reason,/STATE_REQUIRED/);
 const pending=decide(start(),market()).state;pending.pending.filled=pending.pending.quantity+1;
 assert.match(decide(pending,market(1)).decision.reason,/STATE_REQUIRED/);
 const foreign=clone(opened());foreign.protections[0].id='another-slot:1:MOVE_STOP';foreign.protectionId=foreign.protections[0].id;
 assert.match(decide(foreign,market(1)).decision.reason,/STATE_REQUIRED/);
});
test('zero-fill cancellations consume bounded attempts, while cash and ownership never change',()=>{
 let s=start();const ids=[];
 for(let i=0;i<3;i++){
  const d=decide(s,market(i));assert.equal(d.decision.kind,'ENTER');ids.push(d.decision.intent.id);
  s=ack(d.state,report(d.state,{status:'CANCELLED',filled:0,averagePrice:null,fee:0})).state;
  assert.equal(s.entries,i+1);assert.equal(s.sleeve.positions.SYNTHETIC??0,0);assert.equal(cash(s),10000);
 }
 assert.equal(new Set(ids).size,3);assert.equal(decide(s,market(3)).decision.kind,'WAIT');assert.equal(s.closed,false);
});
test('malformed recovery fields are rejected before a pending or cleanup action can escape',()=>{
 for(const change of [s=>s.halt='other',s=>s.closed='false',s=>s.partialTaken=1,s=>s.lastDecision={kind:'CANCEL_ALL',at:f.at,reason:'bad'}]){
  const s=opened();change(s);assert.match(decide(s,market(1)).decision.reason,/STATE_REQUIRED/);
 }
});
test('partial risk exit then cancelled remainder never reopens building when entry facts recover',()=>{
 let s=decide(opened(),market(1,{price:90,thesisValid:false})).state;
 const partial=report(s,{status:'PARTIAL',filled:2});partial.fee=2*partial.averagePrice*P.feeRate;
 const filled=ack(s,partial);assert.equal(filled.code,'PARTIAL');s=filled.state;
 const cancelled=ack(s,report(s,{status:'CANCELLED',filled:2,averagePrice:partial.averagePrice,fee:partial.fee}));
 assert.equal(cancelled.code,'CANCELLED');s=cancelled.state;
 const resumed=decide(s,market(2));assert.equal(resumed.decision.kind,'EXIT');
 assert.equal(resumed.decision.intent.quantity,s.sleeve.positions.SYNTHETIC);assert.equal(resumed.state.entries,s.entries);
});

// Price evidence and decision facts have separate authority. A broken fact
// timestamp blocks new exposure, while confirmed ownership and fresh prices
// still authorize protective work in this isolated research reducer.
for(const factsAt of [NaN,undefined,f.at+86400000]){
 const label=String(factsAt);
 test(`unusable facts ${label}: fresh price still closes a confirmed stop after restart`,()=>{
  const s=clone(opened()),m=market(1,{factsAt,price:s.initialStop});
  const d=decide(s,m);assert.equal(d.decision.kind,'EXIT');
  assert.equal(d.decision.intent.quantity,s.sleeve.positions.SYNTHETIC);
  const closed=ack(d.state,report(d.state)).state;
  assert.equal(closed.sleeve.positions.SYNTHETIC??0,0);assert.equal(closed.closed,true);
 });
 test(`unusable facts ${label}: initial protection is not blocked by entry facts`,()=>{
  const s=clone(execute(start(),market())),d=decide(s,market(1,{factsAt}));
  assert.equal(d.decision.kind,'MOVE_STOP');assert.equal(d.decision.intent.price,s.initialStop);
  assert.equal(d.decision.intent.quantity,s.sleeve.positions.SYNTHETIC);
  assert.equal(d.state.entries,s.entries);assert.equal(d.state.sleeve.fees,s.sleeve.fees);
  assert.equal(decide(d.state,market(1,{factsAt})).decision.kind,'WAIT');
  assert.equal(ack(d.state,{...report(d.state),protectedQuantity:999}).code,'PROTECTION_READBACK_REQUIRED');
 });
 test(`unusable facts ${label}: failed protection still exits without borrowing future thesis`,()=>{
  let s=execute(start(),market());s=decide(s,market()).state;
  s=ack(s,report(s,{status:'REJECTED',filled:0,averagePrice:null,fee:0})).state;
  assert.equal(decide(clone(s),market(1,{factsAt})).decision.kind,'EXIT');
 });
 test(`unusable facts ${label}: no entry, add, thesis exit or speculative profit taking`,()=>{
  for(const s of [start(),opened()]){
   for(const over of [{price:102},{price:108,resistance:102},{thesisValid:false}]){
    const d=decide(s,market(1,{factsAt,...over}));assert.equal(d.decision.kind,'WAIT');
    assert.equal(d.state,s);assert.match(d.decision.reason,/DATA_REQUIRED/);
   }
  }
 });
 test(`unusable facts ${label}: stale price still blocks a protective exit`,()=>{
  const s=opened(),d=decide(s,market(1,{factsAt,price:s.initialStop,priceAt:f.at-60001}));
  assert.equal(d.decision.kind,'WAIT');assert.equal(d.state,s);assert.match(d.decision.reason,/DATA_REQUIRED/);
 });
}
