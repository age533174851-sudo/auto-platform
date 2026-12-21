import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require=createRequire(import.meta.url), ts=require('typescript');
require.extensions['.ts']=(module,file)=>module._compile(ts.transpileModule(readFileSync(file,'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:file,
}).outputText,file);
const {planFinancialFactor,FINANCIAL_FACTOR_V1:P}=require('../src/lib/strategies/fundamentalFactor.ts');
const {freshFactorSlot,factorCash}=require('../src/lib/engine/paperFactorSlot.ts');
const {runPaperResearchSlot,PAPER_RESEARCH_SLOTS}=require('../src/lib/engine/paperResearchSlots.ts');
const at=Date.parse('2026-04-02T15:00:00Z'), copy=x=>JSON.parse(JSON.stringify(x));
function dataset(time=at) {
  return {provenance:'SYNTHETIC_FIXTURE',at:time,regularSession:true,calendarKnown:true,
    universe:{asOf:time,knownAt:time,complete:true,includesDelisted:true,members:[
      {id:'A',symbol:'AAA',listedAt:Date.parse('2000-01-01'),delistedAt:null,knownAt:time,currency:'USD',kind:'COMMON_STOCK',lotSize:1},
      {id:'DEAD',symbol:'OLD',listedAt:Date.parse('2000-01-01'),delistedAt:Date.parse('2026-03-01'),knownAt:time,currency:'USD',kind:'COMMON_STOCK',lotSize:1},
    ]},statements:[{id:'A',periodEnd:Date.parse('2025-12-31'),originalPublishedAt:Date.parse('2026-02-01'),
      versionPublishedAt:Date.parse('2026-02-01'),ingestedAt:Date.parse('2026-02-02'),revision:0,asReported:true,
      netIncomeTtm:20,equity:100,assets:200,debt:60,operatingCashFlowTtm:25}],
    quotes:[{id:'A',price:100,at:time,knownAt:time,averageDailyDollarVolume:1e8,basis:'RAW_UNADJUSTED'}],
    actions:[],actionsCompleteThrough:time};
}
function fixture(cash=10000) {
  let state=freshFactorSlot('factor-a',cash), conflict=false;
  const reports=new Map(), submits=[], store={async load(){return copy(state)},async compareAndSwap(id,v,next){
    if(conflict || id!==state.id || state.version!==v)return false;state=copy(next);return true;
  }};
  const broker={kind:'SYNTHETIC_STOCK_PAPER',async lookup(id){return copy(reports.get(id)??'NOT_FOUND')},
    async submit(o){if(reports.has(o.clientOrderId))return copy(reports.get(o.clientOrderId));
      submits.push(copy(o));const r={clientOrderId:o.clientOrderId,status:'FILLED',filled:o.quantity,
        averagePrice:o.limitPrice,fee:o.quantity*o.limitPrice*P.feePct/100};
      reports.set(o.clientOrderId,r);return copy(r);
    }};
  return {store,broker,reports,submits,get state(){return copy(state)},set state(s){state=copy(s)},
    set conflict(x){conflict=x},tick(d=dataset(),b=broker){return runPaperResearchSlot(P.id,'factor-a',d,store,b)}};
}
async function cycle(f,d=dataset()) {
  const codes=[];
  for(let i=0;i<30;i++){const r=await f.tick(d);codes.push(r.code);if(['REBALANCED','NOT_DUE','DATA_REQUIRED','ORDER_FAILED','RECOVERY_PENDING'].includes(r.code))return codes;}
  throw Error('unbounded research cycle');
}
test('registered non-chart slot executes synthetic PAPER; production adapter absence is DATA_REQUIRED',async()=>{
  const f=fixture();assert.equal(PAPER_RESEARCH_SLOTS[0].status,'DATA_REQUIRED');
  assert.equal((await f.tick(null,null)).code,'DATA_REQUIRED');
  const real=dataset();real.provenance='REAL_PIT';assert.equal((await f.tick(real)).code,'DATA_REQUIRED');
  assert.equal(f.submits.length,0);assert.equal(f.state.version,0);
  assert.deepEqual(await cycle(f),['PLANNED','ORDER_RESERVED','ORDER_RECORDED','REBALANCED']);
  assert.equal(f.state.sleeve.positions.A,19);assert.ok(factorCash(f.state)>7900);
  assert.ok(Math.abs(f.state.sleeve.fees-.950475)<1e-9);assert.equal(f.state.lastQuarter,'2026-Q2');
  assert.equal((await f.tick()).code,'NOT_DUE');assert.equal(f.submits.length,1);
});
test('uses only the financial vintage public AND ingested at the decision, never later restatement',()=>{
  const d=dataset(), later={...d.statements[0],revision:1,versionPublishedAt:at+86400000,ingestedAt:at+86400000,netIncomeTtm:-100};
  d.statements.push(later);assert.equal(planFinancialFactor(d,null).targets[0].roe,.2);
  d.at+=2*86400000;d.quotes[0].at=d.at;d.quotes[0].knownAt=d.at;d.actionsCompleteThrough=d.at;
  assert.equal(planFinancialFactor(d,null).targets.length,0);
  d.statements[1].versionPublishedAt=d.statements[1].originalPublishedAt;
  assert.equal(planFinancialFactor(d,null).code,'DATA_REQUIRED');
});
test('unknown income/debt, stale statements, adjusted/stale quotes, incomplete historical universe are not zeros',()=>{
  const edits=[d=>d.statements[0].debt=null,d=>d.statements[0].netIncomeTtm=null,
    d=>d.statements[0].periodEnd=Date.parse('2024-12-31'),d=>d.quotes[0].basis='ADJUSTED',
    d=>d.quotes[0].knownAt=at+1,d=>d.universe.includesDelisted=false,d=>d.actionsCompleteThrough=NaN];
  for(const edit of edits){const d=dataset();edit(d);assert.equal(planFinancialFactor(d,null).code,'DATA_REQUIRED');}
  const d=dataset();d.regularSession=false;assert.equal(planFinancialFactor(d,null).code,'WAIT_MARKET_CLOSED');
});
test('profitability/debt filters and max five 18% names leave cash; delisted names never become current winners',()=>{
  const d=dataset();for(let i=1;i<=7;i++){const id='A'+i;d.universe.members.push({...d.universe.members[0],id,symbol:id});
    d.statements.push({...d.statements[0],id,netIncomeTtm:20+i});d.quotes.push({...d.quotes[0],id});}
  const p=planFinancialFactor(d,null);assert.equal(p.targets.length,5);
  assert.equal(p.targets[0].id,'A7');assert.ok(Math.abs(p.targets.reduce((s,t)=>s+t.weight,0)-.9)<1e-9);
  d.statements.forEach(s=>s.debt=150);assert.equal(planFinancialFactor(d,null).targets.length,0);
});
test('order intent is persisted before I/O, response loss and restart recover the same fill once',async()=>{
  const f=fixture();await f.tick();assert.equal((await f.tick()).code,'ORDER_RESERVED');assert.equal(f.submits.length,0);
  const submit=f.broker.submit;f.broker.submit=async o=>{await submit(o);throw Error('reply lost')};
  const lost=await f.tick();assert.equal(lost.code,'RECOVERY_PENDING');assert.equal(lost.state.version,f.state.version,'return the persisted authorization snapshot after response loss');assert.equal(f.state.ledger.length,0);assert.equal(f.submits.length,1);
  f.state=JSON.parse(JSON.stringify(f.state));f.broker.submit=submit;
  assert.equal((await f.tick()).code,'ORDER_RECORDED');const fee=f.state.sleeve.fees;
  await cycle(f);await f.tick();assert.equal(f.submits.length,1);assert.equal(f.state.sleeve.fees,fee);assert.equal(f.state.ledger.length,1);
});
test('cumulative partial fills update weighted cost and fee deltas; repeated report never duplicates',async()=>{
  const f=fixture();await f.tick();await f.tick();const o=f.state.pending;
  f.reports.set(o.clientOrderId,{clientOrderId:o.clientOrderId,status:'PARTIAL',filled:8,averagePrice:99,fee:.396});
  assert.equal((await f.tick()).code,'PARTIAL_OR_OPEN');const once=f.state;
  await f.tick();assert.deepEqual(f.state.sleeve,once.sleeve);assert.equal(f.state.ledger.length,1);
  f.reports.set(o.clientOrderId,{clientOrderId:o.clientOrderId,status:'FILLED',filled:19,averagePrice:99.6,fee:.9462});
  assert.equal((await f.tick()).code,'ORDER_RECORDED');assert.equal(f.state.sleeve.positions.A,19);
  assert.ok(Math.abs(f.state.sleeve.avgPrices.A-99.6)<1e-9);assert.ok(Math.abs(factorCash(f.state)-8106.6538)<1e-8);
});
test('quarterly exits realize PnL net of both entry and exit fees, no same-quarter rebuy',async()=>{
  const f=fixture();await cycle(f);const d=dataset(Date.parse('2026-07-02T15:00Z'));d.quotes[0].price=110;
  d.statements[0].netIncomeTtm=-1;
  await cycle(f,d);assert.equal(f.state.sleeve.positions.A??0,0);assert.equal(f.submits[1].side,'SELL');
  const expected=(109.945-100.05)*19;
  assert.ok(Math.abs(f.state.sleeve.realizedPnl-expected)<1e-8);
  assert.ok(Math.abs(factorCash(f.state)-(10000+expected-f.state.sleeve.fees))<1e-8);
  await f.tick(d);assert.equal(f.submits.length,2);
});
test('sell rejection stops the rebalance before spending unconfirmed proceeds',async()=>{
  const f=fixture();await cycle(f);const d=dataset(Date.parse('2026-07-02T15:00Z'));d.statements[0].netIncomeTtm=-1;
  await f.tick(d);await f.tick(d);const o=f.state.pending;
  f.reports.set(o.clientOrderId,{clientOrderId:o.clientOrderId,status:'REJECTED',filled:0,averagePrice:null,fee:0});
  assert.equal((await f.tick(d)).code,'ORDER_FAILED');assert.equal((await f.tick(d)).code,'ORDER_FAILED');
  assert.equal(f.state.sleeve.positions.A,19);assert.equal(f.submits.length,1);
});
test('store CAS conflict never sends an order and simultaneous recovery uses broker idempotency',async()=>{
  const f=fixture();f.conflict=true;assert.equal((await f.tick()).code,'RETRY');assert.equal(f.state.version,0);
  f.conflict=false;await f.tick();await f.tick();const rs=await Promise.all([f.tick(),f.tick()]);
  assert.equal(f.submits.length,1);assert.equal(f.state.sleeve.positions.A,19);assert.equal(f.state.ledger.length,1);
  assert.ok(rs.some(r=>r.code==='RETRY'));
});
test('UNKNOWN, stale intent, bad price/fee/quantity reports never invent a fill',async()=>{
  const f=fixture();await f.tick();await f.tick();const o=f.state.pending;
  f.broker.lookup=async()=> 'UNKNOWN';assert.equal((await f.tick()).code,'RECOVERY_PENDING');assert.equal(f.submits.length,0);
  f.broker.lookup=async()=> 'NOT_FOUND';const d=dataset(at+3600000);assert.equal((await f.tick(d)).code,'RECOVERY_PENDING');
  for(const edit of [r=>r.filled=21,r=>r.averagePrice=101,r=>r.fee=100,r=>r.averagePrice=null]){
    const r={clientOrderId:o.clientOrderId,status:'FILLED',filled:19,averagePrice:100,fee:.95};edit(r);
    f.broker.lookup=async()=>r;assert.equal((await f.tick()).code,'RECOVERY_PENDING');assert.equal(f.state.ledger.length,0);
  }
});
test('split adjusts cost without PnL; confirmed net dividend cash is once; missing delist settlement blocks',async()=>{
  const f=fixture();await cycle(f);const d=dataset(at+86400000);d.quotes[0].price=50;
  d.actions=[{id:'split',securityId:'A',effectiveAt:d.at,knownAt:d.at-1,kind:'SPLIT',value:2,confirmed:true}];
  await f.tick(d);assert.equal(f.state.sleeve.positions.A,38);assert.equal(f.state.sleeve.avgPrices.A,50.025);
  assert.equal(f.state.sleeve.realizedPnl,0);
  d.at+=86400000;d.quotes[0].at=d.at;d.quotes[0].knownAt=d.at;d.actionsCompleteThrough=d.at;
  d.actions.push({id:'div',securityId:'A',effectiveAt:d.at,knownAt:d.at-1,kind:'DIVIDEND',value:1,confirmed:true,
    receipts:[{slotId:'factor-a',reference:'cash-div-1',entitledQuantity:38,entitlementAt:d.at-86400000,
      settledAt:d.at,knownAt:d.at,netCash:34.2,confirmed:true}]});
  await f.tick(d);await f.tick(d);assert.equal(f.state.sleeve.realizedPnl,34.2);
  d.at+=86400000;d.actionsCompleteThrough=d.at;d.universe.members[0].delistedAt=d.at;d.quotes=[];
  assert.equal((await f.tick(d)).code,'DATA_REQUIRED');assert.equal(f.state.sleeve.positions.A,38);
  d.actions.push({id:'delist',securityId:'A',effectiveAt:d.at,knownAt:d.at-1,kind:'DELIST_CASH',value:0,confirmed:true});
  assert.equal((await f.tick(d)).code,'NOT_DUE');assert.equal(f.state.sleeve.positions.A??0,0);
  assert.ok(Math.abs(f.state.sleeve.realizedPnl-(34.2-1900.95))<1e-8);
});
test('late/unsupported corporate actions and pending split require reconciliation, never silent zero pricing',async()=>{
  const f=fixture();await cycle(f);const d=dataset(at+86400000);
  d.actions=[{id:'late',securityId:'A',effectiveAt:at-1,knownAt:at-2,kind:'DIVIDEND',value:1,confirmed:true}];
  assert.equal((await f.tick(d)).code,'DATA_REQUIRED');assert.equal(f.state.sleeve.realizedPnl,0);
  const g=fixture();await g.tick();await g.tick();d.actions[0]={...d.actions[0],effectiveAt:d.at,kind:'SPLIT',value:2};
  assert.equal((await g.tick(d)).code,'RECOVERY_PENDING');assert.equal(g.submits.length,0);
});
test('risk/participation limits never borrow from other slots or add into a drawdown',async()=>{
  const f=fixture(100),g=fixture();await cycle(f);assert.equal(f.submits.length,0);assert.ok(factorCash(f.state)>=10);
  await cycle(g);assert.equal(f.state.sleeve.positions.A??0,0);assert.equal(g.state.sleeve.positions.A,19);
  const h=fixture();const s=h.state;s.sleeve.maxDrawdownPct=21;h.state=s;await cycle(h);assert.equal(h.submits.length,0);
  const limited=fixture(),d=dataset();d.quotes[0].averageDailyDollarVolume=10000;await cycle(limited,d);assert.equal(limited.submits.length,0);
});
test('restart across a quarter never submits the remaining stale financial targets',async()=>{
  const f=fixture(),d=dataset();
  d.universe.members.push({...d.universe.members[0],id:'B',symbol:'BBB'});
  d.statements.push({...d.statements[0],id:'B'});d.quotes.push({...d.quotes[0],id:'B'});
  await f.tick(d);await f.tick(d);await f.tick(d); // A filled; B is not submitted.
  const later=copy(d);later.at=Date.parse('2026-07-02T15:00Z');later.actionsCompleteThrough=later.at;
  for(const q of later.quotes)q.at=q.knownAt=later.at;
  for(const s of later.statements)s.netIncomeTtm=-1;
  assert.equal((await f.tick(later)).code,'REPLAN_REQUIRED');
  assert.equal(f.state.pending,null);assert.equal(f.state.sleeve.positions.A,19);
  assert.equal(f.state.sleeve.positions.B??0,0);assert.equal(f.submits.length,1);
  await cycle(f,later);assert.equal(f.state.sleeve.positions.A??0,0);
  assert.ok(f.submits.every(o=>o.side!=='BUY'||o.securityId==='A'));
});
test('newly published failed fundamentals stop an unsubmitted buy; replans use new client IDs',async()=>{
  const f=fixture(),d=dataset();
  d.universe.members.push({...d.universe.members[0],id:'B',symbol:'BBB'});
  d.statements.push({...d.statements[0],id:'B'});d.quotes.push({...d.quotes[0],id:'B'});
  await f.tick(d);await f.tick(d);await f.tick(d);
  const firstId=f.submits[0].clientOrderId,invalid=copy(d);
  invalid.at+=60000;invalid.actionsCompleteThrough=invalid.at;
  for(const q of invalid.quotes)q.at=q.knownAt=invalid.at;
  invalid.statements.push({...d.statements[1],revision:1,versionPublishedAt:invalid.at-1,
    ingestedAt:invalid.at,netIncomeTtm:-1});
  assert.equal((await f.tick(invalid)).code,'REPLAN_REQUIRED');assert.equal(f.state.pending,null);
  const changed=copy(invalid);changed.at+=60000;changed.actionsCompleteThrough=changed.at;
  for(const q of changed.quotes)q.at=q.knownAt=changed.at;
  changed.statements.push({...d.statements[1],revision:2,versionPublishedAt:changed.at-1,ingestedAt:changed.at});
  changed.quotes[0].price=150;
  await cycle(f,changed);
  assert.ok(f.submits.length>1);assert.notEqual(f.submits[1].clientOrderId,firstId);
  assert.equal(new Set(f.submits.map(o=>o.clientOrderId)).size,f.submits.length);
});
test('financial change after reservation blocks first submission but never discards an existing fill',async()=>{
  const f=fixture(),d=dataset();await f.tick(d);await f.tick(d);const order=f.state.pending;
  const changed=copy(d);changed.at+=60000;changed.actionsCompleteThrough=changed.at;
  changed.quotes[0].at=changed.quotes[0].knownAt=changed.at;
  changed.statements.push({...changed.statements[0],revision:1,versionPublishedAt:changed.at-1,
    ingestedAt:changed.at,netIncomeTtm:-1});
  assert.equal((await f.tick(changed)).code,'RECOVERY_PENDING');
  assert.equal(f.submits.length,0);assert.equal(f.state.ledger.length,0);
  assert.equal(f.state.pending.clientOrderId,order.clientOrderId);
  f.reports.set(order.clientOrderId,{clientOrderId:order.clientOrderId,status:'FILLED',filled:order.quantity,
    averagePrice:order.limitPrice,fee:order.quantity*order.limitPrice*.0005});
  assert.equal((await f.tick(changed)).code,'ORDER_RECORDED');
  assert.equal(f.state.ledger.length,1);assert.equal(f.state.sleeve.positions.A,19);
});
test('dividend announcement without entitlement and settled cash never becomes spendable cash',async()=>{
  const f=fixture();await cycle(f);const before=factorCash(f.state),d=dataset(at+86400000);
  d.actions=[{id:'dividend',securityId:'A',effectiveAt:d.at,knownAt:d.at-1,kind:'DIVIDEND',value:1,confirmed:true}];
  assert.equal((await f.tick(d)).code,'DATA_REQUIRED');assert.equal(factorCash(f.state),before);
  assert.equal(f.state.sleeve.realizedPnl,0);
  d.actions[0].receipts=[{slotId:'factor-a',reference:'future-cash',entitledQuantity:19,
    entitlementAt:d.at-1,settledAt:d.at+86400000,knownAt:d.at+86400000,netCash:17.1,confirmed:true}];
  assert.equal((await f.tick(d)).code,'DATA_REQUIRED');assert.equal(factorCash(f.state),before);
});
test('settled dividend uses prior entitlement after shares sold; statement reference cannot credit twice',async()=>{
  const f=fixture();await cycle(f);const exit=dataset(Date.parse('2026-07-02T15:00Z'));exit.statements[0].netIncomeTtm=-1;
  await cycle(f,exit);assert.equal(f.state.sleeve.positions.A??0,0);const before=factorCash(f.state);
  const d=dataset(exit.at+86400000),receipt={slotId:'factor-a',reference:'broker-cash-42',entitledQuantity:19,
    entitlementAt:exit.at-86400000,settledAt:d.at,knownAt:d.at,netCash:17.1,confirmed:true};
  d.actions=[{id:'dividend-cash',securityId:'A',effectiveAt:d.at,knownAt:d.at-1,kind:'DIVIDEND',value:1,confirmed:true,
    receipts:[receipt]}];
  await f.tick(d);assert.ok(Math.abs(factorCash(f.state)-before-17.1)<1e-8);
  await f.tick(d);assert.ok(Math.abs(factorCash(f.state)-before-17.1)<1e-8);
  d.actions.push({...d.actions[0],id:'same-statement-again'});
  assert.equal((await f.tick(d)).code,'DATA_REQUIRED');assert.ok(Math.abs(factorCash(f.state)-before-17.1)<1e-8);
});

async function reserveThirdName() {
  const f=fixture(),d=dataset();
  for(const id of ['B','C']) {
    d.universe.members.push({...d.universe.members[0],id,symbol:id});
    d.statements.push({...d.statements[0],id});d.quotes.push({...d.quotes[0],id});
  }
  for(let n=0;n<6;n++)await f.tick(d);
  assert.equal(f.state.pending.securityId,'C');assert.equal(f.submits.length,2);
  const later=copy(d);later.at+=60000;later.actionsCompleteThrough=later.at;
  for(const q of later.quotes)q.at=q.knownAt=later.at;
  return {f,later,order:f.state.pending};
}
test('unsubmitted reserved buy revalues holdings and persists a breached existing drawdown limit',async()=>{
  const {f,later,order}=await reserveThirdName();
  for(const q of later.quotes)if(q.id!=='C')q.price=40;
  const r=await f.tick(later);
  assert.equal(f.submits.length,2,'must not first-submit after the portfolio lost its risk budget');
  assert.equal(r.code,'RISK_BLOCKED');assert.match(r.reason,/MAX_DRAWDOWN/);
  assert.ok(f.state.sleeve.maxDrawdownPct>=P.maxDrawdownPct);
  assert.equal(f.state.pending.clientOrderId,order.clientOrderId);
  assert.equal(f.state.ledger.length,2);
  f.state=copy(f.state);await f.tick(later);assert.equal(f.submits.length,2);
});
test('reserved buy cannot spend an obsolete name budget even below the drawdown limit',async()=>{
  const {f,later,order}=await reserveThirdName();
  for(const q of later.quotes)if(q.id!=='C')q.price=80;
  const r=await f.tick(later);
  assert.equal(f.submits.length,2);assert.equal(r.code,'RISK_BLOCKED');
  assert.match(r.reason,/BUY_BUDGET_CHANGED/);assert.ok(f.state.sleeve.maxDrawdownPct<P.maxDrawdownPct);
  assert.deepEqual(f.state.pending,order,'an existing client ID must not be resized and resent');
});
test('reserved buy rechecks the same liquidity participation cap before its first submission',async()=>{
  const {f,later}=await reserveThirdName();later.quotes.find(q=>q.id==='C').averageDailyDollarVolume=10000;
  const r=await f.tick(later);assert.equal(f.submits.length,2);
  assert.equal(r.code,'RISK_BLOCKED');assert.match(r.reason,/LIQUIDITY_CHANGED/);
});
test('NOT_FOUND after a recorded partial fill is a reconciliation gap, never permission to resubmit',async()=>{
  const f=fixture();await f.tick();await f.tick();const order=f.state.pending;
  f.reports.set(order.clientOrderId,{clientOrderId:order.clientOrderId,status:'PARTIAL',filled:8,averagePrice:99,fee:.396});
  await f.tick();const before=f.state;f.reports.delete(order.clientOrderId);
  const r=await f.tick();assert.equal(r.code,'RECOVERY_PENDING');assert.match(r.reason,/CONFIRMED_FILL/);
  assert.equal(f.submits.length,0);assert.deepEqual(f.state,before);
});
test('a newly confirmed fill remains recordable after drawdown and liquidity worsened',async()=>{
  const {f,later,order}=await reserveThirdName();
  for(const q of later.quotes){q.price=40;q.averageDailyDollarVolume=1;}
  f.reports.set(order.clientOrderId,{clientOrderId:order.clientOrderId,status:'FILLED',filled:order.quantity,
    averagePrice:order.limitPrice,fee:order.quantity*order.limitPrice*P.feePct/100});
  assert.equal((await f.tick(later)).code,'ORDER_RECORDED');
  assert.equal(f.submits.length,2);assert.equal(f.state.sleeve.positions.C,order.quantity);
  assert.equal(f.state.ledger.length,3);
});
test('entry drawdown limits never prevent first-submitting a reserved risk-reducing sale',async()=>{
  const f=fixture();await cycle(f);const d=dataset(Date.parse('2026-07-02T15:00Z'));
  d.statements[0].netIncomeTtm=-1;await f.tick(d);await f.tick(d);
  assert.equal(f.state.pending.side,'SELL');const s=f.state;s.sleeve.maxDrawdownPct=50;f.state=s;
  assert.equal((await f.tick(d)).code,'ORDER_RECORDED');assert.equal(f.submits.length,2);
  assert.equal(f.state.sleeve.positions.A??0,0);
});
test('a missing broker record cannot resubmit the full sale after a partial exit',async()=>{
  const f=fixture();await cycle(f);const d=dataset(Date.parse('2026-07-02T15:00Z'));
  d.statements[0].netIncomeTtm=-1;await f.tick(d);await f.tick(d);const order=f.state.pending;
  f.reports.set(order.clientOrderId,{clientOrderId:order.clientOrderId,status:'PARTIAL',filled:8,
    averagePrice:order.limitPrice,fee:8*order.limitPrice*P.feePct/100});
  await f.tick(d);assert.equal(f.state.sleeve.positions.A,11);
  const before=f.state;f.reports.delete(order.clientOrderId);
  assert.equal((await f.tick(d)).code,'RECOVERY_PENDING');assert.deepEqual(f.state,before);
  assert.equal(f.submits.length,1,'only the original entry was submitted by this fixture');
});
test('pending first submission must win durable CAS before any broker side effect',async()=>{
  const f=fixture();await f.tick();await f.tick();const before=f.state;f.conflict=true;
  assert.equal((await f.tick()).code,'RETRY');
  assert.equal(f.submits.length,0,'losing state ownership must not submit before discovering the CAS conflict');
  assert.deepEqual(f.state,before);
});
test('reserved limit buy rechecks marked name exposure when the quote rises above its old limit',async()=>{
  const {f,later}=await reserveThirdName();later.quotes.find(q=>q.id==='C').price=140;
  const r=await f.tick(later);assert.equal(f.submits.length,2);
  assert.equal(r.code,'RISK_BLOCKED');assert.match(r.reason,/BUY_BUDGET_CHANGED/);
});

async function reserveProfitableSale() {
  const f=fixture();await cycle(f);const d=dataset(Date.parse('2026-07-02T15:00Z'));
  d.quotes[0].price=200;d.statements[0].netIncomeTtm=-1;
  await f.tick(d);await f.tick(d);assert.equal(f.state.pending.side,'SELL');
  return {f,d,order:f.state.pending,before:f.state};
}
test('confirmed full sale atomically removes unrealized gain before updating peak and drawdown',async()=>{
  const {f,d,before}=await reserveProfitableSale();
  assert.equal((await f.tick(d)).code,'ORDER_RECORDED');const s=f.state;
  assert.equal(s.sleeve.positions.A??0,0);assert.equal(s.sleeve.unrealizedPnl,0);
  assert.ok(s.sleeve.peakEquity<=before.sleeve.peakEquity+1e-8);
  assert.ok(s.sleeve.maxDrawdownPct<.1,'only actual costs, no fictitious 13% drawdown');
  const peak=s.sleeve.peakEquity;await f.tick(d);
  assert.equal(f.state.sleeve.peakEquity,peak);assert.ok(f.state.sleeve.maxDrawdownPct<.1);
});
test('partial sale marks only remaining shares and duplicate reports do not credit profit twice',async()=>{
  const {f,d,order,before}=await reserveProfitableSale();
  f.reports.set(order.clientOrderId,{clientOrderId:order.clientOrderId,status:'PARTIAL',filled:8,
    averagePrice:order.limitPrice,fee:8*order.limitPrice*P.feePct/100});
  assert.equal((await f.tick(d)).code,'PARTIAL_OR_OPEN');const s=f.state;
  assert.equal(s.sleeve.positions.A,11);
  assert.ok(Math.abs(s.sleeve.unrealizedPnl-11*(200-s.sleeve.avgPrices.A))<1e-8);
  assert.ok(s.sleeve.peakEquity<=before.sleeve.peakEquity+1e-8);
  const economic=factorCash(s)+11*200;
  assert.ok(Math.abs(economic-(s.sleeve.allocated+s.sleeve.realizedPnl-s.sleeve.fees+s.sleeve.unrealizedPnl))<1e-8);
  await f.tick(d);assert.equal(f.state.ledger.length,s.ledger.length);
  assert.equal(f.state.sleeve.realizedPnl,s.sleeve.realizedPnl);
});
test('flat fill recovery needs no price and records confirmed ownership and fees',async()=>{
  const {f,d,order}=await reserveProfitableSale();
  f.reports.set(order.clientOrderId,{clientOrderId:order.clientOrderId,status:'FILLED',filled:order.quantity,
    averagePrice:order.limitPrice,fee:order.quantity*order.limitPrice*P.feePct/100});
  d.quotes=[];assert.equal((await f.tick(d)).code,'ORDER_RECORDED');
  assert.equal(f.state.sleeve.positions.A??0,0);assert.equal(f.state.sleeve.unrealizedPnl,0);
  assert.equal(f.state.valuationRequired,null);assert.equal(f.submits.length,1);
});
test('missing residual quote does not erase a confirmed partial fill or claim a fresh zero valuation',async()=>{
  const {f,d,order,before}=await reserveProfitableSale();
  f.reports.set(order.clientOrderId,{clientOrderId:order.clientOrderId,status:'PARTIAL',filled:8,
    averagePrice:order.limitPrice,fee:8*order.limitPrice*P.feePct/100});
  const missing=copy(d);missing.quotes=[];const r=await f.tick(missing);
  assert.equal(r.code,'PARTIAL_OR_OPEN');assert.match(r.reason,/VALUATION_REQUIRED/);
  assert.equal(f.state.sleeve.positions.A,11);assert.equal(f.state.pending.filled,8);
  assert.equal(f.state.valuationRequired,'HOLDING_PRICE_REQUIRED:A');
  assert.equal(f.state.sleeve.peakEquity,before.sleeve.peakEquity);
  assert.equal(f.state.sleeve.maxDrawdownPct,before.sleeve.maxDrawdownPct);
  const fees=f.state.sleeve.fees,ledger=f.state.ledger.length;
  await f.tick(d);assert.equal(f.state.valuationRequired,null);
  assert.equal(f.state.sleeve.fees,fees);assert.equal(f.state.ledger.length,ledger);
  assert.ok(Math.abs(f.state.sleeve.unrealizedPnl-11*(200-f.state.sleeve.avgPrices.A))<1e-8);
});
