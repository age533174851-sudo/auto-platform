import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f}).outputText,f);
const {readHalfSpotLedger,parseHalfSpotLedgerPage}=require('../src/lib/engine/paperHalfSpotLedger.ts');
const id='wedom-half-one-r-spot-paper-v1';
function fixture(options={}){
 const data={paper_half_spot_plans:[{position_id:'p',user_id:'u',paper_account_id:'a',policy:id,target:'5',filled:'0',entry_at:new Date().toISOString(),stop_updated:false,protected_stop:null}],
 paper_accounts:[{id:'a',user_id:'u',is_default:false}],paper_positions:[{id:'p',user_id:'u',paper_account_id:'a',strategy_id:id,market:'SPOT',side:'LONG',leverage:'1',status:'open',symbol:'BTCUSDT',quantity:'10',open_quantity:'10',stop_loss:'90',realized_pnl:null}],paper_sell_event_lots:[],...options.data};
 const calls=[],sb={from(table){assert.ok(Object.hasOwn(data,table));const call={table,filters:[],orders:[]};calls.push(call);
  return{select(s){call.select=s;return this},eq(k,v){call.filters.push([k,v]);return this},in(k,v){call.filters.push([k,v]);return this},order(k,opts){call.orders.push([k,opts.ascending]);return this},or(expr){call.or=expr;return this},limit(n){call.limit=n;return this},then(resolve){return Promise.resolve({data:options.query?options.query(data,call):data[table],error:table===options.fail?'private DB detail':null}).then(resolve)}}}};
 const fill=(n='1')=>{data.paper_half_spot_plans[0].filled=n;data.paper_positions[0].quantity=String(10-Number(n));
 data.paper_sell_event_lots=[{sell_id:'sell',position_id:'p',taken_quantity:n,lot_realized_pnl:'9.895',lot_exit_fee:'.055',allocated_entry_fee_basis:'.05',paper_sell_events:{user_id:'u',paper_account_id:'a',client_sell_id:'half:p:r'}}];
 // Real casts have a leading zero, even for small decimals.
 data.paper_sell_event_lots[0].lot_exit_fee='0.055';data.paper_sell_event_lots[0].allocated_entry_fee_basis='0.05';};
 return{data,sb,calls,fill,read:(page)=>readHalfSpotLedger(sb,'u',page)};
}
test('no stored plans is an actual empty result and performs no account creation',async()=>{
 const f=fixture({data:{paper_half_spot_plans:[]}}),r=await f.read();assert.equal(r.ok,true);assert.deepEqual(r.ledger.rows,[]);assert.equal(f.calls.length,1);
});
test('plan and receipt reads constrain the authenticated user; numerics are TEXT',async()=>{
 const f=fixture(),r=await f.read();assert.equal(r.ok,true);assert.equal(r.ledger.rows[0].state,'WAIT_FILL');
 for(const c of f.calls)assert.ok(c.filters.some(([k,v])=>k===(c.table==='paper_sell_event_lots'?'paper_sell_events.user_id':'user_id')&&v==='u'));
 assert.ok(f.calls.find(c=>c.table==='paper_positions').filters.some(([k,v])=>k==='paper_account_id'&&v==='a'),'position queries must name their account before reading its IDs');
 assert.match(f.calls[0].select,/target::text,filled::text/);assert.equal(f.calls[0].limit,51);
});
test('actual partial quantities and allocated ledger costs are displayed without calling half complete',async()=>{
 const f=fixture();f.fill();const r=await f.read(),row=r.ledger.rows[0];assert.equal(r.ok,true);assert.equal(row.state,'PARTIAL');assert.equal(row.filled,'1');assert.equal(row.remaining,'9');assert.equal(row.partialPnl,'9.895');assert.equal(row.partialFees,'0.105');assert.equal(row.closedPnl,null);
});
test('half complete is not recorded as protected before stop readback',async()=>{
 const f=fixture();f.fill('5');assert.equal((await f.read()).ledger.rows[0].state,'HALF_FILLED');
 Object.assign(f.data.paper_half_spot_plans[0],{stop_updated:true,protected_stop:'100.12'});f.data.paper_positions[0].stop_loss='100.12';assert.equal((await f.read()).ledger.rows[0].state,'PAPER_STOP_RECORDED');
 f.data.paper_positions[0].stop_loss='90';assert.equal((await f.read()).ledger.rows[0].state,'PROTECTION_CHANGED');
});
test('closed lifetime PnL is read once, never added to partial PnL again',async()=>{
 const f=fixture();f.fill('5');Object.assign(f.data.paper_positions[0],{status:'closed',realized_pnl:'98.95'});
 const row=(await f.read()).ledger.rows[0];assert.equal(row.state,'CLOSED');assert.equal(row.closedPnl,'98.95');assert.equal(row.partialPnl,'9.895');assert.equal(row.remaining,'0');
});
for(const table of ['paper_half_spot_plans','paper_accounts','paper_positions','paper_sell_event_lots'])test('unreadable '+table+' is DATA_REQUIRED, not empty',async()=>{
 const f=fixture({fail:table}),r=await f.read();assert.equal(r.ok,false);assert.equal(r.code,'DATA_REQUIRED');assert.equal(r.ledger,undefined);assert.doesNotMatch(r.message,/private DB detail/);
});
for(const [table,change] of [
 ['paper_accounts',{user_id:'foreign'}],['paper_accounts',{is_default:true}],['paper_positions',{user_id:'foreign'}],['paper_positions',{paper_account_id:'foreign'}],['paper_positions',{strategy_id:'my-original-v1'}],['paper_positions',{market:'USDM'}],['paper_positions',{side:'SHORT'}],['paper_positions',{quantity:'9.99999999999999999999'}],['paper_half_spot_plans',{user_id:'foreign'}],['paper_half_spot_plans',{filled:'NaN'}],['paper_half_spot_plans',{filled:0}],['paper_half_spot_plans',{stop_updated:true,protected_stop:'100'}],
])test('foreign/changed evidence cannot produce a ledger '+JSON.stringify(change),async()=>{
 const f=fixture();Object.assign(f.data[table][0],change);assert.equal((await f.read()).ok,false);
});
test('a plan claiming fills without receipts is refused',async()=>{const f=fixture();f.data.paper_half_spot_plans[0].filled='1';f.data.paper_positions[0].quantity='9';assert.equal((await f.read()).ok,false);});
test('duplicate and foreign receipt ownership is refused',async()=>{
 for(const foreign of [true,false]){const f=fixture();f.fill();if(foreign)f.data.paper_sell_event_lots[0].paper_sell_events.user_id='other';else f.data.paper_sell_event_lots.push({...f.data.paper_sell_event_lots[0]});assert.equal((await f.read()).ok,false);}
});
test('PAPER numeric precision is retained beyond Number precision',async()=>{
 const f=fixture();f.fill();f.data.paper_sell_event_lots[0].lot_realized_pnl='0.10000000000000000001';assert.equal((await f.read()).ledger.rows[0].partialPnl,'0.10000000000000000001');
});
test('truncated receipt sets and missing arrays remain unknown',async()=>{
 const f=fixture();f.data.paper_sell_event_lots=Array.from({length:501},(_,i)=>({sell_id:'s'+i,position_id:'p'}));assert.equal((await f.read()).ok,false);
 f.data.paper_half_spot_plans=null;assert.equal((await f.read()).ok,false);
});

function route(sb,token='Bearer fixture'){
 const path=new URL('../src/app/api/paper/research/half-spot/route.ts',import.meta.url),module={exports:{}};
 const js=ts.transpileModule(readFileSync(path,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 new Function('require','module','exports',js)(name=>name==='@/lib/supabase/admin'?{getSupabaseAdmin:()=>sb,getUserIdFromRequest:async h=>h===token?'u':null}:name==='@/lib/engine/paperHalfSpotLedger'?{readHalfSpotLedger,parseHalfSpotLedgerPage}:require(name),module,module.exports);
 return module.exports.GET;
}
test('actual route authenticates header, ignores supplied userId, and never writes',async()=>{
 const {NextRequest}=require('next/server'),f=fixture(),get=route(f.sb);
 for(const headers of [{},{authorization:'Bearer wrong','x-user-id':'u'}])assert.equal((await get(new NextRequest('http://localhost/api/paper/research/half-spot?userId=u',{headers}))).status,401);
 assert.equal(f.calls.length,0);
 const r=await get(new NextRequest('http://localhost/api/paper/research/half-spot?userId=foreign',{headers:{authorization:'Bearer fixture'}}));assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');assert.equal((await r.json()).ledger.rows[0].accountId,'a');
});
test('actual route exposes unavailable DB and missing schema as 503, never an empty success',async()=>{
 const {NextRequest}=require('next/server'),req=()=>new NextRequest('http://localhost/api/paper/research/half-spot',{headers:{authorization:'Bearer fixture'}});
 assert.equal((await route(null)(req())).status,503);assert.equal((await route(fixture({fail:'paper_half_spot_plans'}).sb)(req())).status,503);
});

const uid=(i)=>'00000000-0000-0000-0000-'+String(i).padStart(12,'0');
const cmp=(a,b)=>a<b?-1:a>b?1:0;
function executeQuery(data,call){
 const field=(r,k)=>{
   if(k.startsWith('position.'))return data.paper_positions.find(x=>x.id===r.position_id)?.[k.slice(9)];
   return k.split('.').reduce((value,key)=>value?.[key],r);
 };
 let rows=data[call.table].filter(r=>call.filters.every(([k,v])=>Array.isArray(v)?v.includes(field(r,k)):field(r,k)===v));
 if(call.or){
   const m=/^([a-z_]+)\.(lt|gt)\.([^,]+),and\(\1\.eq\.\3,([a-z_]+)\.\2\.([^,)]+)\)$/.exec(call.or);
   assert.ok(m,'two-column keyset expected: '+call.or);
   const [,key,op,value,tie,id]=m,sign=op==='lt'?-1:1;
   rows=rows.filter(r=>cmp(r[key],value)===sign||(r[key]===value&&cmp(r[tie],id)===sign));
 }
 rows.sort((a,b)=>{for(const [k,asc] of call.orders){const c=cmp(a[k],b[k]);if(c)return asc?c:-c;}return 0;});
 return call.limit===undefined?rows:rows.slice(0,call.limit);
}
function historyFixture(){
 const f=fixture({query:executeQuery}),plan=f.data.paper_half_spot_plans[0],pos=f.data.paper_positions[0];
 f.data.paper_accounts.push({id:'b',user_id:'u',is_default:false},{id:'private',user_id:'other',is_default:false});
 f.data.paper_half_spot_plans=Array.from({length:123},(_,i)=>({...plan,position_id:uid(i+1),paper_account_id:i%2?'a':'b',
  entry_at:i<100?'2026-11-30T00:00:00.000001+00:00':'2026-11-30T00:00:00.000002+00:00'}));
 f.data.paper_positions=f.data.paper_half_spot_plans.map((p,i)=>({...pos,id:p.position_id,paper_account_id:p.paper_account_id,status:i<12?'open':'closed',realized_pnl:i<12?null:'19.99'}));
 f.data.paper_half_spot_plans.push({...plan,position_id:uid(999),user_id:'other',paper_account_id:'private',entry_at:'2026-12-01T00:00:00+00:00'});
 f.data.paper_positions.push({...pos,id:uid(999),user_id:'other',paper_account_id:'private'});
 return f;
}
test('three keyset pages across a same-timestamp boundary preserve all 123 owned rows; open mode reaches old positions',async()=>{
 const f=historyFixture(),seen=[];
 const first=await f.read();assert.equal(first.ok,true);
 let r=first;
 for(const size of [50,50,23]){
   assert.equal(r.ledger.rows.length,size);seen.push(...r.ledger.rows.map(x=>x.id));
   if(r.ledger.nextCursor){
     const next=parseHalfSpotLedgerPage('all',r.ledger.nextCursor);assert.equal(next.ok,true);
     r=await f.read(next);assert.equal(r.ok,true);
   }else assert.equal(r.ledger.hasMore,false);
 }
 assert.deepEqual(seen,Array.from({length:123},(_,i)=>uid(123-i)));
 assert.ok(f.calls.filter(x=>x.table==='paper_positions').every(x=>x.filters.some(([k,id])=>k==='paper_account_id'&&['a','b'].includes(id))));
 const filtered=await f.read({filter:'open'});assert.equal(filtered.ok,true);
 assert.deepEqual(filtered.ledger.rows.map(x=>x.id),Array.from({length:12},(_,i)=>uid(12-i)));
 assert.ok(filtered.ledger.rows.every(row=>row.state==='WAIT_FILL'));
 assert.equal(parseHalfSpotLedgerPage('open',first.ledger.nextCursor).ok,false);
 assert.equal(parseHalfSpotLedgerPage('all','disallowed ),"').ok,false);
});
test('601 authenticated lots span four pages with exact signed PnL and fees and no foreign receipt leak',async()=>{
 const f=historyFixture(),p=f.data.paper_half_spot_plans[122],position=f.data.paper_positions[122];
 p.filled='0.601';position.quantity='9.399';
 f.data.paper_sell_event_lots=Array.from({length:601},(_,i)=>({
   sell_id:uid(i+1),position_id:p.position_id,taken_quantity:'0.001',lot_realized_pnl:i===600?'-0.00000000000000000001':'0.00000000000000000002',
   lot_exit_fee:'0.00000000000000000004',allocated_entry_fee_basis:'0.00000000000000000001',
   paper_sell_events:{user_id:'u',paper_account_id:p.paper_account_id,client_sell_id:'half:'+p.position_id+':r'+i},
 }));
 // Same authenticated user, but another account and the same position ID are not authoritative.
 f.data.paper_sell_event_lots.push({...f.data.paper_sell_event_lots[0],sell_id:uid(9999),paper_sell_events:{user_id:'u',paper_account_id:'a',client_sell_id:'half:'+p.position_id+':foreign'}});
 const r=await f.read();assert.equal(r.ok,true);
 const row=r.ledger.rows[0];assert.equal(row.id,p.position_id);assert.equal(row.filled,'0.601');
 assert.equal(row.partialPnl,'0.00000000000000001199');assert.equal(row.partialFees,'0.00000000000000003005');
 assert.equal(row.closedPnl,'19.99');assert.equal(row.remaining,'0');
 const lotReads=f.calls.filter(x=>x.table==='paper_sell_event_lots'&&x.filters.some(([k,v])=>k==='paper_sell_events.paper_account_id'&&v===p.paper_account_id));
 assert.equal(lotReads.length,4);
 f.data.paper_sell_event_lots.pop();f.data.paper_sell_event_lots.pop();
 assert.equal((await f.read()).ok,false,'missing later lot must fail closed');
});
test('actual GET passes cursor and open filter and rejects invalid pages before querying',async()=>{
 const {NextRequest}=require('next/server'),f=historyFixture(),get=route(f.sb);
 const req=params=>new NextRequest('http://localhost/api/paper/research/half-spot?'+new URLSearchParams(params),{headers:{authorization:'Bearer fixture'}});
 assert.equal((await get(req({filter:'unsupported'}))).status,400);assert.equal(f.calls.length,0);
 const first=await (await get(req({userId:'other',accountId:'private'}))).json();assert.equal(first.ledger.rows[0].id,uid(123));
 const next=await (await get(req({cursor:first.ledger.nextCursor}))).json();assert.equal(next.ledger.rows[0].id,uid(73));
 const open=await (await get(req({filter:'open'}))).json();assert.equal(open.ledger.rows.length,12);
});
