import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f}).outputText,f);
const {readPaperCloseSnapshot}=require('../src/lib/engine/paperCloseSnapshot.ts');
const {closePaperPosition}=require('../src/lib/engine/paperStore.ts');
const original={id:'p',user_id:'u',paper_account_id:'a',market:'SPOT',status:'open',side:'LONG',fill_price:100,entry_price:100,quantity:10,notional:1000,margin:1000,leverage:1,entry_fee:.5,remaining_entry_fee_basis:.5,opened_at:'2026-01-01T00:00:00Z'};
const token={id:'p',user_id:'u',paper_account_id:'a',quantity:'10',remaining_entry_fee_basis:'0.5'};
const reply=()=>({position:{...original},snapshot:{...token}});
function sb(data=reply(),error=null){const calls=[];return{calls,from(){return{select(){return this},eq(){return this},async maybeSingle(){return{data:{...original},error:null}}}},async rpc(n,a){calls.push([n,a]);if(n==='paper_close_snapshot')return{data,error};return{data:[{settled:true}],error:null}}}}
test('SPOT close reads a fresh row and echoes the exact snapshot to checked settlement',async()=>{
 const data=reply();data.position.quantity=5;data.position.margin=500;data.position.notional=500;data.position.remaining_entry_fee_basis=.25;data.snapshot.quantity='5.00000000000000000001';
 const db=sb(data),r=await closePaperPosition(db,'p',110,'MANUAL',.05);assert.equal(r.ok,true);assert.equal(r.realizedPnl,49.475);
 assert.deepEqual(db.calls.map(c=>c[0]),['paper_close_snapshot','paper_settle_close_checked']);assert.equal(db.calls[1][1].p_expected_snapshot,data.snapshot);assert.equal(db.calls[1][1].p_expected_snapshot.quantity,'5.00000000000000000001');
});
for(const [field,value] of [['id','other'],['user_id','other'],['paper_account_id','other'],['paper_account_id',null],['market','USDM'],['status','closed']])test(`invalid current ${field}=${value} never settles`,async()=>{const d=reply();d.position[field]=value;const db=sb(d),r=await closePaperPosition(db,'p',110,'MANUAL');assert.equal(r.ok,false);assert.deepEqual(db.calls.map(c=>c[0]),['paper_close_snapshot']);});
for(const bad of [null,{},[],{position:original,snapshot:null},{position:original,snapshot:[]},{position:original,snapshot:{...token,quantity:10}},{position:original,snapshot:{...token,remaining_entry_fee_basis:null}},{position:original,snapshot:{...token,user_id:'other'}}])test(`unproven snapshot ${JSON.stringify(bad)} has no unchecked fallback`,async()=>{const db=sb(bad),r=await closePaperPosition(db,'p',110,'MANUAL');assert.equal(r.ok,false);assert.equal(db.calls.length,1);});
test('missing migration/read failure is reported without an unchecked settlement',async()=>{const db=sb(null,{message:'PGRST202 paper_close_snapshot not found'});const r=await closePaperPosition(db,'p',110,'MANUAL');assert.equal(r.ok,false);assert.match(r.error,/PGRST202/);assert.equal(db.calls.length,1);});
test('thrown snapshot read is reported',async()=>{const db={rpc:async()=>{throw Error('offline')}};const r=await readPaperCloseSnapshot(db,original);assert.equal(r.ok,false);assert.match(r.error,/offline/);});
test('snapshot change rejects settlement and does not silently retry stale calculations',async()=>{const db=sb(),rpc=db.rpc;db.rpc=async(n,a)=>n==='paper_settle_close_checked'?{error:{message:'paper_close_snapshot_changed'}}:rpc(n,a);const r=await closePaperPosition(db,'p',110,'MANUAL');assert.equal(r.ok,false);assert.match(r.error,/snapshot_changed/);assert.equal(db.calls.length,1);});
test('USDM retains existing settlement and needs no new SPOT RPC',async()=>{const db=sb();db.from=()=>({select(){return this},eq(){return this},async maybeSingle(){return{data:{...original,market:'USDM'},error:null}}});const r=await closePaperPosition(db,'p',110,'MANUAL');assert.equal(r.ok,true);assert.deepEqual(db.calls.map(c=>c[0]),['paper_settle_close']);});
