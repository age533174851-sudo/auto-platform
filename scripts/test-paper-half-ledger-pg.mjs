import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pgTarget,restartCommand,restartCluster} from './ten-slot-pg.mjs';
import {createHalfLedgerFixture as fixture,HALF_LEDGER_USER as uid} from './lib/half-ledger-fixture.mjs';
const require=createRequire(import.meta.url),{closePaperPosition}=require('../src/lib/engine/paperStore.ts');
const {parseHalfSpotLedgerPage}=require('../src/lib/engine/paperHalfSpotLedger.ts');
const target=pgTarget(),skip=!target.ok?target.reason:!process.env.PAPER_AUTO_POSTGREST_BIN?'PAPER_AUTO_POSTGREST_BIN absent':false;
const other='ac000000-0000-0000-0000-000000000030';
test('actual PostgREST numeric casts, 10 owned accounts, partial ledger, protection failure and closed PnL',{skip},async()=>{
 const f=await fixture();try{
  const own=Array.from({length:10},(_,i)=>f.open(uid,i)),foreign=f.open(other,99),first=own[0];
  let r=await f.read();assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.ledger.rows.length,10);assert.ok(r.ledger.rows.every(x=>typeof x.target==='string'&&x.state==='WAIT_FILL'));assert.ok(!JSON.stringify(r).includes(foreign.account));
  f.step(first,'FILL','1','receipt-1');r=await f.read();let row=r.ledger.rows.find(x=>x.id===first.id);assert.equal(row.state,'PARTIAL');assert.equal(Number(row.filled),1);assert.equal(Number(row.remaining),9);assert.equal(Number(row.partialPnl),9.895);assert.equal(Number(row.partialFees),.105);
  f.step(first,'FILL','4','receipt-2');f.q('ALTER TABLE paper_positions ADD CONSTRAINT ledger_fixture_stop CHECK(stop_loss<100)');assert.throws(()=>f.step(first,'PROTECT'),/ledger_fixture_stop/);
  r=await f.read();row=r.ledger.rows.find(x=>x.id===first.id);assert.equal(row.state,'HALF_FILLED');assert.equal(Number(row.partialPnl),49.475);assert.equal(Number(row.remaining),5);
  f.q('ALTER TABLE paper_positions DROP CONSTRAINT ledger_fixture_stop');f.step(first,'PROTECT');row=(await f.read()).ledger.rows.find(x=>x.id===first.id);assert.equal(row.state,'PAPER_STOP_RECORDED');assert.ok(Number(row.stop)>100);
  if(restartCommand()){restartCluster();let restored;for(let i=0;i<30;i++){restored=await f.read();if(restored.ok)break;await new Promise(r=>setTimeout(r,100));}assert.equal(restored.ok,true);assert.equal(restored.ledger.rows.find(x=>x.id===first.id).state,'PAPER_STOP_RECORDED');}
  const closed=await closePaperPosition(f.sb,first.id,110,'MANUAL');assert.equal(closed.ok,true,JSON.stringify(closed));row=(await f.read()).ledger.rows.find(x=>x.id===first.id);assert.equal(row.state,'CLOSED');assert.equal(row.remaining,'0');assert.equal(Number(row.closedPnl),98.95);assert.equal(Number(row.partialPnl),49.475,'lifetime PnL must not include partial profit twice');
  const theirs=await f.read(other);assert.equal(theirs.ledger.rows.length,1);assert.equal(theirs.ledger.rows[0].accountId,foreign.account);
  console.log(JSON.stringify({actualPostgrest:true,syntheticAuth:true,ownedAccountFixtures:10,foreignFiltered:true,onlyReadMethods:true,half:5,closedPnl:row.closedPnl,partialPnl:row.partialPnl,partialFees:row.partialFees,restart:!!restartCommand(),productionWrites:0}));
 }finally{await f.cleanup();}
});

test('actual PostgREST paginates tied 105 entries, filters open and reads over 500 lots exactly',{skip},async()=>{
 const f=await fixture();try{
  const own=Array.from({length:105},(_,i)=>f.open(uid,i)),outsider=f.open(other,999);
  const x=own[0];
  f.q(`DO $$ BEGIN
    FOR i IN 1..601 LOOP
      PERFORM paper_half_spot_step('${uid}','${x.account}','${x.id}','FILL',110,clock_timestamp(),0.001,'history-'||i);
    END LOOP;
  END $$;`);
  // Exercise the DB time/UUID comparison at both page boundaries, including microseconds.
  f.q(`UPDATE paper_half_spot_plans SET entry_at='2026-11-30T00:00:00.000001Z' WHERE user_id='${uid}'`);
  const exact=f.q(`SELECT position_id FROM paper_half_spot_plans WHERE user_id='${uid}' ORDER BY entry_at DESC,position_id DESC`);
  const closed=await closePaperPosition(f.sb,exact[0],110,'MANUAL');assert.equal(closed.ok,true,JSON.stringify(closed));
  async function collect(filter){
   const rows=[],sizes=[];let page={filter};
   for(let i=0;i<3;i++){
    const r=await f.read(uid,page);assert.equal(r.ok,true,JSON.stringify(r));
    rows.push(...r.ledger.rows);sizes.push(r.ledger.rows.length);
    if(!r.ledger.nextCursor)return {rows,sizes};
    page=parseHalfSpotLedgerPage(filter,r.ledger.nextCursor);assert.equal(page.ok,true);
   }
   assert.fail('pagination did not terminate');
  }
  const all=await collect('all');assert.deepEqual(all.sizes,[50,50,5]);
  assert.deepEqual(all.rows.map(x=>x.id),exact);assert.ok(!all.rows.some(x=>x.accountId===outsider.account));
  const row=all.rows.find(r=>r.id===x.id);
  const normalized=v=>v.includes('.')?v.replace(/0+$/,'').replace(/\.$/,''):v;
  assert.equal(normalized(row.filled),'0.601');assert.equal(normalized(row.partialPnl),'5.946895');assert.equal(normalized(row.partialFees),'0.063105');
  const open=await collect('open');assert.deepEqual(open.sizes,[50,50,4]);assert.deepEqual(open.rows.map(x=>x.id),exact.slice(1));
 }finally{await f.cleanup();}
});
