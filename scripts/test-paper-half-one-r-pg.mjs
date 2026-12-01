// The existing local-only PG harness persists the production reducer snapshots.
// No production schema, exchange, quote API, or operating PAPER account is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pgTarget,createScratchDb,dropScratchDb,psql,restartCommand,restartCluster} from './ten-slot-pg.mjs';
const root=resolve(import.meta.dirname,'..'),require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{
 compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f,
}).outputText,f);
const {HALF_ONE_R_PAPER_V1:H,freshAdaptivePaperSlot:fresh,reserveAdaptivePaperDecision:reserve,
 commitAdaptivePaperReport:commit}=require('../src/lib/engine/paperAdaptiveSlot.ts');
const {adaptiveResearchFixture}=require('../src/lib/engine/adaptivePaperResearch.ts');
const target=pgTarget();
test('native PG: ten +1R slots survive cumulative half fills, cancellation, process restart and failed protection',
 {skip:target.ok?false:target.reason},async()=>{
 const db=createScratchDb(target,'half_one_r',[]),lit=x=>"'"+String(x).replaceAll("'","''")+"'",q=s=>psql(target,db,s);
 try{
  q('CREATE TABLE adaptive_slots(id text PRIMARY KEY,version int NOT NULL,snapshot jsonb NOT NULL)');
  const postgresStarted=q('SELECT pg_postmaster_start_time()')[0];
  const f=adaptiveResearchFixture(),frame=(i,price=101)=>({...f.frames[0],at:f.at+i*1000,priceAt:f.at+i*1000,factsAt:f.at+i*1000,price,resistance:999999});
  const store={async load(id){return JSON.parse(q('SELECT snapshot FROM adaptive_slots WHERE id='+lit(id))[0]);},
   async compareAndSwap(id,v,n){return q('UPDATE adaptive_slots SET version='+n.version+',snapshot='+lit(JSON.stringify(n))+'::jsonb WHERE id='+lit(id)+' AND version='+v+' RETURNING id').length===1;}};
  const load=id=>store.load(id);let serial=0,halves=0,failures=0,databaseRestarts=0;
  const receipt=(s,over={})=>{const o=s.pending,buy=o.kind==='ENTER',protect=o.kind==='MOVE_STOP',cancel=o.kind==='CANCEL_STOP',price=o.price*(1+(buy?1:-1)*.0002);
   return {eventId:'pg-half-'+(++serial),intentId:o.id,expectedVersion:s.version,at:o.at,status:cancel?'CANCELLED':protect?'ACTIVE':'FILLED',
    filled:protect||cancel?0:o.quantity,averagePrice:protect||cancel?null:price,fee:protect||cancel?0:o.quantity*price*.0005,
    protectedQuantity:protect?o.quantity:undefined,stopPrice:protect?o.price:undefined,cancelledOrderId:cancel?o.targetProtectionId:undefined,...over};};
  for(let i=0;i<10;i++){const s=fresh('pg-half-'+i,10000,f.at,f.entry,f.stop,'ADAPTIVE',H.id);q('INSERT INTO adaptive_slots VALUES('+lit(s.id)+',0,'+lit(JSON.stringify(s))+'::jsonb)');}
  for(let i=0;i<10;i++){
   const id='pg-half-'+i;
   const concurrent=await Promise.all([reserve(id,frame(0),store),reserve(id,frame(0),store)]);
   assert.equal(concurrent.filter(x=>x.decision.kind==='ENTER').length,1);
   let s=await load(id),r=receipt(s);await commit(id,r,store);
   const once=await load(id);assert.equal((await commit(id,r,store)).code,'DUPLICATE_REPORT');assert.deepEqual(await load(id),once);
   let d=await reserve(id,{...frame(0),factsAt:f.at+86400000},store);assert.equal(d.decision.kind,'MOVE_STOP');await commit(id,receipt(d.state),store);
   const m=frame(1,105);d=await reserve(id,m,store);assert.equal(d.decision.kind,'TAKE_HALF');
   const partial=receipt(d.state,{status:'PARTIAL',filled:1});partial.fee=partial.averagePrice*.0005;
   await commit(id,partial,store);s=await load(id);assert.equal(s.halfTake.filled,1);assert.equal(s.partialTaken,false);
   assert.equal((await reserve(id,m,store)).decision.kind,'WAIT');
   if(i===0&&restartCommand()){restartCluster();assert.notEqual(q('SELECT pg_postmaster_start_time()')[0],postgresStarted,'restart must change the actual PG postmaster start time');databaseRestarts++;}
   const child=`import {createRequire} from 'node:module';import {readFileSync} from 'node:fs';import assert from 'node:assert/strict';
    const require=createRequire(${JSON.stringify(root+'/package.json')}),ts=require('typescript');
    require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true},fileName:f}).outputText,f);
    const {pgTarget,psql}=await import(${JSON.stringify('file://'+root+'/scripts/ten-slot-pg.mjs')});
    const s=JSON.parse(psql(pgTarget(),${JSON.stringify(db)},${JSON.stringify('SELECT snapshot FROM adaptive_slots WHERE id='+lit(id))})[0]);
    const engine=require(${JSON.stringify(root+'/src/lib/engine/paperAdaptiveSlot.ts')});
    assert.equal(s.halfTake.filled,1);assert.equal(s.partialTaken,false);assert.equal(engine.acknowledgeAdaptivePaper(s,${JSON.stringify(partial)}).code,'DUPLICATE_REPORT');
    console.log(JSON.stringify({newProcess:true,id:s.id,target:s.halfTake.target,filled:s.halfTake.filled,pendingId:s.pending.id}));`;
   const proof=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',child],{env:process.env,encoding:'utf8'}));assert.equal(proof.newProcess,true);assert.equal(proof.id,id);
   await commit(id,receipt(s,{status:'CANCELLED',filled:1,averagePrice:partial.averagePrice,fee:partial.fee}),store);
   s=await load(id);const goal=s.halfTake.target;
   d=await reserve(id,{...m,factsAt:f.at+86400000},store);assert.equal(d.decision.kind,'MOVE_STOP');assert.equal(d.decision.intent.price,s.initialStop);
   await commit(id,receipt(d.state),store);d=await reserve(id,m,store);assert.equal(d.decision.kind,'CANCEL_STOP');
   assert.ok(d.decision.intent.targetProtectionId.startsWith(id+':'));await commit(id,receipt(d.state),store);
   d=await reserve(id,m,store);assert.equal(d.decision.kind,'TAKE_HALF');assert.equal(d.decision.intent.quantity,goal-1);
   await commit(id,receipt(d.state),store);s=await load(id);assert.equal(s.partialTaken,true);assert.equal(s.halfTake.filled,goal);assert.equal(s.sleeve.positions.SYNTHETIC,goal);halves++;
   d=await reserve(id,{...m,factsAt:f.at+86400000},store);assert.equal(d.decision.kind,'MOVE_STOP');assert.equal(d.decision.intent.quantity,goal);
   if(i===9){await commit(id,receipt(d.state,{status:'REJECTED'}),store);s=await load(id);assert.equal(s.halt,'PROTECTION_FAILED');failures++;}
   else await commit(id,receipt(d.state),store);
   // The new client reloads every snapshot. Flat cleanup uses exact owned IDs.
   for(let step=0;step<8;step++){
    d=await reserve(id,{...frame(2,97),factsAt:f.at+86400000},store);if(!d.decision.intent)break;
    assert.ok(['EXIT','CANCEL_STOP'].includes(d.decision.kind),d.decision.reason);
    r=receipt(d.state);await commit(id,r,store);const before=await load(id);
    assert.equal((await commit(id,r,store)).code,'DUPLICATE_REPORT');assert.deepEqual(await load(id),before);
   }
   s=await load(id);assert.equal(s.closed,true);assert.equal(s.sleeve.positions.SYNTHETIC??0,0);assert.equal(s.protections.length,0);assert.ok(s.sleeve.fees>0);
  }
  assert.equal(halves,10);assert.equal(failures,1);if(restartCommand())assert.equal(databaseRestarts,1);
  const cancellationRaces=[];
  for(const terminalFirst of [false,true]){
   const id='pg-cancel-race-'+Number(terminalFirst),initial=fresh(id,10000,f.at,f.entry,f.stop,'ADAPTIVE',H.id);
   q('INSERT INTO adaptive_slots VALUES('+lit(id)+',0,'+lit(JSON.stringify(initial))+'::jsonb)');
   let d=await reserve(id,frame(0),store);await commit(id,receipt(d.state),store);
   d=await reserve(id,frame(0),store);await commit(id,receipt(d.state),store);
   d=await reserve(id,frame(1,105),store);assert.equal(d.decision.kind,'TAKE_HALF');
   const pending=d.state,goal=pending.halfTake.target;
   const partial=receipt(pending,{status:'PARTIAL',filled:1});partial.fee=partial.averagePrice*.0005;
   const terminal=receipt(pending,{status:'CANCELLED'});
   const ordered=terminalFirst?[terminal,partial]:[partial,terminal];
   const outcomes=await Promise.all(ordered.map(report=>commit(id,report,store)));
   assert.equal(outcomes.filter(x=>x.code==='CAS_CONFLICT').length,1);
   let saved=await load(id);
   if(!terminalFirst){
    assert.equal(saved.halfTake.filled,1);assert.equal(saved.partialTaken,false);
    assert.equal((await commit(id,terminal,store)).code,'STALE_REPORT');
    await commit(id,{...terminal,expectedVersion:saved.version},store);
   }else assert.equal((await commit(id,{...partial,expectedVersion:saved.version},store)).code,'STALE_REPORT');
   saved=await load(id);assert.equal(saved.halfTake.filled,goal);assert.equal(saved.partialTaken,true);
   assert.equal(saved.sleeve.positions.SYNTHETIC,goal);assert.ok(Math.abs(saved.sleeve.fees-pending.sleeve.fees-terminal.fee)<1e-12);
   assert.equal((await commit(id,terminal,store)).code,'DUPLICATE_REPORT');assert.deepEqual(await load(id),saved);
   d=await reserve(id,frame(1,105),store);assert.equal(d.decision.kind,'MOVE_STOP');assert.equal(d.decision.intent.quantity,goal);
   cancellationRaces.push({terminalFirst,confirmedHalf:goal,residual:goal,duplicateCredits:0});
  }
  const count=Number(q('SELECT count(*) FROM adaptive_slots')[0]);assert.equal(count,12);
  console.log(JSON.stringify({provenance:'SYNTHETIC_FIXTURE',persistedIndependentSlots:12,cancellationRaces,newNodeProcessReloads:10,databaseRestarts,actualHalfTargetsFilled:halves,
   unusableFactsProtectionAndExits:10,protectionFailure:failures,flat:10,ownedProtectionCleanup:10,duplicateCredits:0,productionWrites:0,operatingV2TenSlots:false}));
 }finally{dropScratchDb(target,db);}
});
