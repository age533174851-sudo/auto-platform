// Production research reducer and registry; only I/O/report facts are fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{
 compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f,
}).outputText,f);
const {ADAPTIVE_PAPER_V1:P,HALF_ONE_R_PAPER_V1:H,freshAdaptivePaperSlot:fresh,decideAdaptivePaper:decide,
 acknowledgeAdaptivePaper:ack,adaptiveBreakEven:breakEven,adaptivePaperCash:cash,
 reserveAdaptivePaperDecision:reserve,commitAdaptivePaperReport:commit}=require('../src/lib/engine/paperAdaptiveSlot.ts');
const research=require('../src/lib/engine/adaptivePaperResearch.ts'),registry=require('../src/lib/engine/paperResearchSlots.ts');
const f=research.adaptiveResearchFixture(),clone=x=>JSON.parse(JSON.stringify(x));
const market=(i=0,over={})=>({...clone(f.frames[0]),at:f.at+i*1000,priceAt:f.at+i*1000,factsAt:f.at+i*1000,resistance:999999,...over});
const start=(id='half-slot')=>fresh(id,10000,f.at,f.entry,f.stop,'ADAPTIVE',H.id);
let serial=0;
function report(s,over={}){
 const o=s.pending,buy=['ENTER','ADD'].includes(o.kind),protect=o.kind==='MOVE_STOP',cancel=o.kind==='CANCEL_STOP',price=protect?o.price:o.price*(1+(buy?1:-1)*P.slippagePct/100);
 return {eventId:`half-event-${++serial}`,intentId:o.id,expectedVersion:s.version,at:o.at,
 status:cancel?'CANCELLED':protect?'ACTIVE':'FILLED',filled:protect||cancel?0:o.quantity,averagePrice:protect||cancel?null:price,
 protectedQuantity:protect?o.quantity:undefined,stopPrice:protect?o.price:undefined,cancelledOrderId:cancel?o.targetProtectionId:undefined,
 fee:protect||cancel?0:o.quantity*price*P.feeRate,...over};
}
function execute(s,m){const d=decide(s,m);assert.ok(d.decision.intent,d.decision.reason);const r=ack(d.state,report(d.state));assert.notEqual(r.state,d.state,r.code);return r.state;}
function opened(id){let s=execute(start(id),market());return execute(s,market());}
const profit=(s,i=1,multiple=1.05)=>market(i,{price:s.sleeve.avgPrices.SYNTHETIC+(s.sleeve.avgPrices.SYNTHETIC-s.initialStop)*multiple,signalValid:false});
function partialCancelled(){let s=decide(opened(),profit(opened())).state;
 const r=report(s,{status:'PARTIAL',filled:1});r.fee=r.averagePrice*P.feeRate;
 s=ack(s,r).state;s=ack(s,report(s,{status:'CANCELLED',filled:1,averagePrice:r.averagePrice,fee:r.fee})).state;return s;}
function cleanup(s,m){for(let i=0;i<4;i++){const d=decide(s,m);if(d.decision.kind!=='CANCEL_STOP')break;s=ack(d.state,report(d.state)).state;}return s;}

test('independent registered +1R preset preserves the historical 2R default and factor DATA_REQUIRED',()=>{
 assert.equal(P.partialAtR,2);assert.equal(H.partialAtR,1);assert.notEqual(H.id,P.id);assert.equal(H.maxEntries,1);
 assert.equal(registry.PAPER_HALF_ONE_R_RESEARCH_SLOT.id,H.id);assert.equal(registry.PAPER_RESEARCH_SLOTS[0].status,'DATA_REQUIRED');
 assert.equal(fresh('legacy',10000,f.at,f.entry,f.stop).policyId,undefined);
 assert.equal(start().sleeve.id,'half-slot');assert.equal(start().policyId,H.id);
});
test('the preset plans even integer lots within existing cash and total risk budgets',()=>{
 const s=start();assert.equal(s.plannedQuantity%2,0);assert.equal(s.entries,0);assert.equal(cash(s),10000);
 const d=decide(s,market());assert.equal(d.decision.kind,'ENTER');assert.equal(d.decision.intent.quantity%2,0);
 assert.equal(d.state.sleeve.positions.SYNTHETIC??0,0);assert.equal(d.state.partialTaken,false);
 assert.throws(()=>fresh('bad',10000,f.at,f.entry,f.stop,'ADAPTIVE','unknown'),/POLICY/);
 assert.throws(()=>fresh('bad',10000,f.at,f.entry,f.stop,'ALL_OUT',H.id),/POLICY/);
});
test('a resistance touch below +1R cannot trigger the independent half policy',()=>{
 const s=opened();assert.notEqual(decide(s,profit(s,1,.75)).decision.kind,'TAKE_HALF');
 assert.notEqual(decide(s,{...profit(s,1,.75),resistance:102}).decision.kind,'TAKE_HALF');
 const d=decide(s,profit(s));assert.equal(d.decision.kind,'TAKE_HALF');assert.equal(d.decision.intent.quantity,s.sleeve.positions.SYNTHETIC/2);
 assert.equal(d.state.partialTaken,false);assert.equal(d.state.halfTake.filled,0);
 assert.equal(decide(d.state,profit(s)).decision.kind,'WAIT');
});
test('one partial unit never completes a larger half target or authorizes cost BE',()=>{
 const s=opened(),d=decide(s,profit(s)),r=report(d.state,{status:'PARTIAL',filled:1});r.fee=r.averagePrice*P.feeRate;
 const next=ack(d.state,r).state;assert.equal(next.partialTaken,false);assert.equal(next.halfTake.filled,1);
 assert.equal(next.sleeve.positions.SYNTHETIC,s.sleeve.positions.SYNTHETIC-1);assert.equal(next.stop,s.initialStop);
 assert.equal(decide(next,profit(s)).decision.kind,'WAIT');assert.match(decide(next,profit(s)).decision.reason,/PENDING/);
 assert.equal(ack(clone(next),r).code,'DUPLICATE_REPORT');
});
test('cancelled partial half first resizes old-stop protection with exact residual readback',()=>{
 const s=partialCancelled(),m=profit(s,2),d=decide(s,m),oldId=s.protectionId;
 assert.equal(d.decision.kind,'MOVE_STOP');assert.equal(d.decision.intent.quantity,s.sleeve.positions.SYNTHETIC);
 assert.equal(d.decision.intent.price,s.initialStop);assert.equal(s.partialTaken,false);
 const r=report(d.state);assert.equal(ack(d.state,{...r,protectedQuantity:r.protectedQuantity-1}).code,'PROTECTION_READBACK_REQUIRED');
 const protectedState=ack(d.state,r).state;assert.equal(protectedState.protectedQty,protectedState.sleeve.positions.SYNTHETIC);
 assert.equal(protectedState.protections.length,2);
 const cancel=decide(protectedState,m);assert.equal(cancel.decision.kind,'CANCEL_STOP');
 assert.equal(cancel.decision.intent.targetProtectionId,oldId);assert.notEqual(oldId,protectedState.protectionId);
 assert.equal(ack(cancel.state,report(cancel.state,{cancelledOrderId:'foreign:1:MOVE_STOP'})).code,'CANCELLATION_READBACK_REQUIRED');
 const clean=cleanup(protectedState,m);assert.equal(clean.protections.length,1);
});
test('a restart retries only the saved half remainder, then protects actual residual above cost BE',()=>{
 let s=partialCancelled(),m=profit(s,2),target=s.halfTake.target;
 s=cleanup(execute(s,m),m);s=clone(s);
 const d=decide(s,m);assert.equal(d.decision.kind,'TAKE_HALF');assert.equal(d.decision.intent.quantity,target-1);
 s=ack(d.state,report(d.state)).state;assert.equal(s.halfTake.filled,target);assert.equal(s.partialTaken,true);
 assert.equal(s.sleeve.positions.SYNTHETIC,target);
 const protection=decide(s,m);assert.equal(protection.decision.kind,'MOVE_STOP');assert.equal(protection.decision.intent.quantity,target);
 assert.ok(protection.decision.intent.price>=breakEven(s));
 s=ack(protection.state,report(protection.state)).state;assert.equal(s.protectedQty,target);
 assert.equal(decide(cleanup(s,m),m).decision.kind,'WAIT');
});
test('a zero-fill cancellation changes no cash or ownership and retries a new stable intent only',()=>{
 const s=opened(),d=decide(s,profit(s)),before=cash(s);
 const n=ack(d.state,report(d.state,{status:'CANCELLED',filled:0,averagePrice:null,fee:0})).state;
 assert.equal(cash(n),before);assert.equal(n.partialTaken,false);assert.equal(n.halfTake.filled,0);
 const retry=decide(clone(n),profit(s,2));assert.equal(retry.decision.intent.quantity,d.decision.intent.quantity);
 assert.notEqual(retry.decision.intent.id,d.decision.intent.id);
});
test('a rejected remainder reduces risk and never promotes a partially taken half to BE',()=>{
 const d=decide(opened(),profit(opened())),r=report(d.state,{status:'REJECTED',filled:1});r.fee=r.averagePrice*P.feeRate;
 const s=ack(d.state,r).state;assert.equal(s.partialTaken,false);assert.equal(s.halt,'ORDER_REJECTED');
 const e=decide(s,profit(s,2));assert.equal(e.decision.kind,'EXIT');assert.equal(e.decision.intent.quantity,s.sleeve.positions.SYNTHETIC);
});
test('protection rejection after completed half exits only the remaining confirmed holding',()=>{
 let s=opened();s=execute(s,profit(s));assert.equal(s.partialTaken,true);
 const d=decide(s,profit(s,2)),r=report(d.state,{status:'REJECTED',protectedQuantity:undefined,stopPrice:undefined});
 s=ack(d.state,r).state;assert.equal(s.halt,'PROTECTION_FAILED');
 const e=decide(s,profit(s,3));assert.equal(e.decision.kind,'EXIT');assert.equal(e.decision.intent.quantity,s.sleeve.positions.SYNTHETIC);
});
test('odd terminal entry fills are protected but never rounded into a false exact half',()=>{
 let s=decide(start(),market()).state;const r=report(s,{status:'CANCELLED',filled:3});r.fee=3*r.averagePrice*P.feeRate;
 s=clone(ack(s,r).state);s=clone(execute(s,market()));
 assert.equal(ack(clone(s),{eventId:'readback-only'}).code,'STALE_REPORT');
 const d=decide(clone(s),profit(s));assert.equal(d.decision.kind,'WAIT');assert.match(d.decision.reason,/DATA_REQUIRED/);
 assert.equal(s.protectedQty,3);assert.equal(s.halfTake,null);
});
test('unknown policy, corrupt half counters and foreign protection never reserve an action',()=>{
 for(const alter of [s=>s.policyId='unknown',s=>s.halfTake=undefined,s=>s.halfTake={target:5,filled:6},s=>s.halfTake={target:13,filled:1},s=>s.partialTaken=true,
 s=>{s.protections[0].id='foreign:1:MOVE_STOP';s.protectionId=s.protections[0].id;}]){
  const s=opened();alter(s);assert.match(decide(s,profit(s)).decision.reason,/STATE_REQUIRED/);
 }
});
test('stale quotes, future facts and nonfixture provenance cannot trigger a half or protection move',()=>{
 const s=opened();for(const over of [{priceAt:f.at-60001},{factsAt:f.at+99999},{provenance:'LIVE'},{price:NaN}])
 assert.match(decide(s,{...profit(s),...over}).decision.reason,/DATA_REQUIRED/);
});
test('ten independent slots persist intents before fills and deduplicate reports through the existing CAS seam',async()=>{
 const states=new Map(Array.from({length:10},(_,i)=>['half-'+i,start('half-'+i)]));
 const store={async load(id){return clone(states.get(id));},async compareAndSwap(id,v,n){if(states.get(id).version!==v)return false;states.set(id,clone(n));return true;}};
 for(const [id]of states){const requests=await Promise.all([reserve(id,market(),store),reserve(id,market(),store)]);
  assert.equal(requests.filter(r=>r.decision.kind==='ENTER').length,1);
  const s=states.get(id),r=report(s);assert.equal(s.sleeve.positions.SYNTHETIC??0,0);
  await commit(id,r,store);assert.equal((await commit(id,r,store)).code,'DUPLICATE_REPORT');
 }
 assert.equal(new Set([...states.values()].map(s=>s.pending?.id??s.log[0].kind+s.id)).size,10);
 const foreign=report(decide(start('foreign'),market()).state);assert.equal((await commit('half-0',foreign,store)).code,'STALE_REPORT');
});
test('the registered research runner executes partial/cancel/retry/BE and closes with costs exactly once',()=>{
 const r=research.runHalfOneRPaperResearchSlot();assert.equal(r.state.policyId,H.id);assert.equal(r.provenance,'SYNTHETIC_FIXTURE');
 assert.equal(r.sampleCount,1);assert.equal(r.outOfSampleVerified,false);
 assert.equal(r.state.closed,true);assert.equal(r.state.sleeve.positions.SYNTHETIC??0,0);assert.ok(r.fees>0);
 assert.ok(r.decisions.some(d=>d.kind==='TAKE_HALF_PARTIAL'&&d.halfFilled===1&&d.halfFilled<d.halfTarget));
 assert.ok(r.decisions.some(d=>d.kind==='HALF_CANCELLED'));assert.ok(r.decisions.some(d=>d.kind==='TAKE_HALF'&&d.halfFilled===d.halfTarget));
 const be=r.decisions.find(d=>d.kind==='MOVE_STOP'&&d.halfTarget&&d.halfFilled===d.halfTarget);assert.equal(be.protectedQty,be.remaining);
 assert.equal(r.state.protections.length,0);assert.equal(r.winLossRatio,null);
});
test('cost BE at or above the fresh price closes the residual instead of placing an invalid stop',()=>{
 let s=opened();s=execute(s,profit(s));const be=breakEven(s),remaining=s.sleeve.positions.SYNTHETIC;
 for(const delta of [0,-1e-8]){
  const d=decide(clone(s),market(2,{price:be+delta,trend:'RANGE',signalValid:false}));
  assert.equal(d.decision.kind,'EXIT');assert.equal(d.decision.intent.quantity,remaining);
 }
 const above=decide(clone(s),market(2,{price:be+1e-8,trend:'RANGE',signalValid:false}));
 assert.equal(above.decision.kind,'MOVE_STOP');assert.equal(above.decision.intent.price,be);
});

test('an exact +1R contact is a candidate, while one tick below it is not a fill',()=>{
 const s=opened(),a=s.sleeve.avgPrices.SYNTHETIC,target=a+(a-s.initialStop);
 assert.equal(decide(s,market(1,{price:target,signalValid:false})).decision.kind,'TAKE_HALF');
 assert.notEqual(decide(s,market(1,{price:target-1e-8,signalValid:false})).decision.kind,'TAKE_HALF');
 assert.equal(s.halfTake,null);assert.equal(s.partialTaken,false);
});
test('the independent preset never adds exposure after its single entry even across fresh observations',()=>{
 const s=opened();for(let i=1;i<20;i++){
  const d=decide(s,market(i,{price:101.1}));assert.equal(d.decision.kind,'WAIT');assert.equal(d.state.entries,1);
 }
});
test('full cumulative half in PARTIAL remains pending until a terminal report and credits no extra fee',()=>{
 let s=decide(opened(),profit(opened())).state;const r=report(s,{status:'PARTIAL'});
 s=ack(s,r).state;assert.equal(s.partialTaken,true);assert.equal(s.halfTake.filled,s.halfTake.target);
 assert.equal(decide(s,profit(s,2)).decision.kind,'WAIT');const fees=s.sleeve.fees;
 s=ack(s,report(s,{status:'CANCELLED',filled:r.filled,averagePrice:null,fee:r.fee})).state;
 assert.equal(s.sleeve.fees,fees);assert.equal(s.pending,null);assert.equal(decide(s,profit(s,2)).decision.kind,'MOVE_STOP');
});
test('backwards half cumulative fill and stale report versions cannot change the confirmed ledger',()=>{
 const d=decide(opened(),profit(opened())),r=report(d.state,{status:'PARTIAL',filled:2});r.fee=2*r.averagePrice*P.feeRate;
 const s=ack(d.state,r).state;
 assert.equal(ack(s,report(s,{expectedVersion:s.version-1})).code,'STALE_REPORT');
 assert.equal(ack(s,report(s,{filled:1,averagePrice:r.averagePrice,fee:r.fee})).code,'INVALID_REPORT');
 assert.equal(s.halfTake.filled,2);
});

test('unrepresentable cost BE remains unknown instead of becoming a zero or executable trigger',()=>{
 const s=opened(),a=s.sleeve.avgPrices.SYNTHETIC;
 s.plannedQuantity=2;s.halfTake={target:1,filled:1};s.partialTaken=true;
 s.sleeve.positions.SYNTHETIC=1;s.sleeve.reservedMargin=a;s.sleeve.unrealizedPnl=0;
 s.capitalBudget=Number.MAX_VALUE;s.sleeve.allocated=Number.MAX_VALUE;s.sleeve.peakEquity=Number.MAX_VALUE;
 s.riskBudget=Number.MAX_VALUE*.01;s.sleeve.fees=Number.MAX_VALUE-1e305;
 const d=decide(s,profit(s));assert.equal(d.decision.kind,'WAIT');assert.match(d.decision.reason,/COST_BASIS_REQUIRED/);assert.equal(d.decision.intent,null);
});
test('a favorable fill at or below the planned stop cannot invent a positive 1R target',()=>{
 let s=decide(start(),market()).state;const price=s.initialStop-1;
 s=ack(s,report(s,{averagePrice:price,fee:s.pending.quantity*price*P.feeRate})).state;
 s=execute(s,market());assert.equal(s.protectedQty,s.sleeve.positions.SYNTHETIC);
 const d=decide(s,market(1,{price:101,signalValid:false}));
 assert.equal(d.decision.kind,'WAIT');assert.match(d.decision.reason,/RISK_BASIS_REQUIRED/);
 assert.equal(s.halfTake,null);assert.equal(s.partialTaken,false);
});

for(const factsAt of [NaN,undefined,f.at+86400000]){
 test(`+1R ${String(factsAt)} facts: a cancelled partial only resizes at the old stop`,()=>{
  const s=clone(partialCancelled()),d=decide(s,{...profit(s,2),factsAt});
  assert.equal(d.decision.kind,'MOVE_STOP');assert.equal(d.decision.intent.price,s.initialStop);
  assert.equal(d.decision.intent.quantity,s.sleeve.positions.SYNTHETIC);
  assert.equal(d.state.partialTaken,false);assert.equal(d.state.halfTake.filled,1);
  assert.equal(decide(d.state,{...profit(s,2),factsAt}).decision.kind,'WAIT');
 });
 test(`+1R ${String(factsAt)} facts: confirmed full half protects only its paid residual cost`,()=>{
  let s=opened(),d=decide(s,profit(s));s=ack(d.state,report(d.state)).state;
  const before=clone(s),r=decide(clone(s),{...profit(s,2,2),factsAt,trend:'UP'});
  assert.equal(r.decision.kind,'MOVE_STOP');assert.equal(r.decision.intent.price,breakEven(before));
  assert.equal(r.decision.intent.quantity,before.sleeve.positions.SYNTHETIC);
  assert.equal(r.state.halfTake.filled,before.halfTake.target);
  const wrong=report(r.state,{protectedQuantity:r.decision.intent.quantity+1});
  assert.equal(ack(r.state,wrong).code,'PROTECTION_READBACK_REQUIRED');
  const a=ack(r.state,report(r.state)).state;
  assert.equal(a.stop,breakEven(before));assert.equal(a.sleeve.fees,before.sleeve.fees);
 });
}

for(const terminalFirst of [false,true])test(`cancel/fill CAS race preserves final cumulative half (${terminalFirst?'terminal':'partial'} first)`,async()=>{
 const initial=decide(opened(),profit(opened())).state;
 let snapshot=clone(initial);
 const store={async load(){return clone(snapshot);},async compareAndSwap(id,version,next){
  if(snapshot.id!==id||snapshot.version!==version)return false;snapshot=clone(next);return true;}};
 const partial=report(initial,{status:'PARTIAL',filled:1});partial.fee=partial.averagePrice*P.feeRate;
 // This terminal cancellation confirms the final cumulative quantity, including
 // fills that raced with cancellation. A cancel request alone is not a receipt.
 const terminal=report(initial,{status:'CANCELLED'}),goal=initial.halfTake.target;
 const ordered=terminalFirst?[terminal,partial]:[partial,terminal];
 const r=await Promise.all(ordered.map(receipt=>commit(initial.id,receipt,store)));
 assert.equal(r.filter(x=>x.code==='CAS_CONFLICT').length,1);
 if(!terminalFirst){
  assert.equal(snapshot.halfTake.filled,1);assert.equal(snapshot.partialTaken,false);
  assert.equal((await commit(initial.id,terminal,store)).code,'STALE_REPORT');
  await commit(initial.id,{...terminal,expectedVersion:snapshot.version},store);
 }else assert.equal((await commit(initial.id,{...partial,expectedVersion:snapshot.version},store)).code,'STALE_REPORT');
 assert.equal(snapshot.halfTake.filled,goal);assert.equal(snapshot.partialTaken,true);
 assert.equal(snapshot.sleeve.positions.SYNTHETIC,goal);
 assert.ok(Math.abs(snapshot.sleeve.fees-initial.sleeve.fees-terminal.fee)<1e-12);
 const durable=clone(snapshot);assert.equal((await commit(initial.id,terminal,store)).code,'DUPLICATE_REPORT');
 assert.deepEqual(snapshot,durable);
 const d=decide(clone(snapshot),profit(snapshot,2));assert.equal(d.decision.kind,'MOVE_STOP');
 assert.equal(d.decision.intent.quantity,goal);assert.ok(d.decision.intent.price>=breakEven(snapshot));
});
