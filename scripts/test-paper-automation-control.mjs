// Real POST handler and config parsers; auth/database I/O alone are fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve,dirname} from 'node:path';
const require=createRequire(import.meta.url),ts=require('typescript');
const root=resolve(import.meta.dirname,'..');
const uid='30000000-0000-4000-8000-000000000001';
const saved={signal:'breakout',timeframe:'5m',leverage:20,riskPctPerTrade:.25,
  stopPct:1.25,takeProfitPct:0,maxHoldHours:18,maxOpenPositions:1,
  independentPolicy:{id:'fixture-policy',version:'fixture-1',enabled:false}};
function fixture(options={}){
 const reads=[],writes=[];let cfg=structuredClone(Object.hasOwn(options,'config')?options.config:saved);
 const sb={from(table){const filters=[];return {select(){return this},eq(k,v){filters.push([k,v]);return this},
  async maybeSingle(){reads.push({table,filters});if(options.throwRead)throw Error('fixture unavailable');
   return options.failRead?{data:null,error:{message:'fixture unavailable'}}:
    {data:options.missing?null:{config:structuredClone(cfg)},error:null};}}},
  async rpc(name,args){writes.push({name,args});if(options.failWrite)return {data:null,error:{message:'fixture failed'}};
   if(args.p_enabled)cfg=structuredClone(args.p_config);return {data:{enabled:args.p_enabled,config:cfg},error:null};}};
 const cache=new Map();
 function load(file){if(cache.has(file))return cache.get(file).exports;
  const module={exports:{}};cache.set(file,module);
  const js=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:file}).outputText;
  const local=name=>{
   if(name==='@/lib/supabase/admin')return {resolveUserId:async auth=>auth==='Bearer valid'?uid:null,getSupabaseAdmin:()=>options.noDb?null:sb};
   if(name==='next/server')return {NextResponse:{json:(b,i)=>Response.json(b,i)}};
   if(name.startsWith('@/'))return load(resolve(root,'src',name.slice(2))+'.ts');
   if(name.startsWith('.'))return load(resolve(dirname(file),name)+'.ts');return require(name);
  };
  new Function('require','module','exports',js)(local,module,module.exports);return module.exports;
 }
 const {POST}=load(resolve(root,'src/app/api/paper/automation/route.ts'));
 const defaults=load(resolve(root,'src/lib/engine/paperRunner.ts')).readRunnerConfig(k=>process.env[k]);
 const post=(body={},auth='Bearer valid')=>POST({headers:new Headers(auth?{authorization:auth}:{}),json:async()=>({action:'start',botId:'fixture-bot',symbol:'BTCUSDT',interval:60,...body})});
 return {post,reads,writes,defaults,defaultSignal:load(resolve(root,'src/lib/engine/entrySignals.ts')).DEFAULT_ENTRY_SIGNAL,defaultTimeframe:load(resolve(root,'src/lib/risk/bars.ts')).DEFAULT_BAR_INTERVAL,config:()=>cfg};
}
test('restarting an existing bot preserves its risk, exits, leverage and independent policy',async()=>{
 const f=fixture();const r=await f.post();assert.equal(r.status,200);assert.deepEqual(f.config(),saved);
 assert.equal(f.reads.length,1);assert.deepEqual(f.reads[0],{table:'paper_automation_settings',filters:[['user_id',uid],['bot_id','fixture-bot']]});
 assert.equal(f.writes[0].args.p_user_id,uid);assert.equal(f.writes[0].args.p_bot_id,'fixture-bot');
});
test('explicit strategy/timeframe/leverage edits preserve every unrelated saved setting',async()=>{
 const f=fixture();assert.equal((await f.post({signal:'trend-follow',timeframe:'1h',leverage:3})).status,200);
 assert.deepEqual(f.config(),{...saved,signal:'trend-follow',timeframe:'1h',leverage:3});assert.equal(f.reads.length,1);
});
test('repeated restart requests keep zero TP and do not compound or reset saved risk',async()=>{
 const f=fixture();for(let i=0;i<3;i++){assert.equal((await f.post()).status,200);assert.deepEqual(f.config(),saved);}
});
for(const failure of ['failRead','throwRead'])test(`${failure} blocks a fully specified start without overwriting old settings`,async()=>{
 const f=fixture({[failure]:true});const r=await f.post({signal:'trend-follow',timeframe:'1d',leverage:5});
 assert.equal(r.status,503);assert.equal(f.writes.length,0);assert.deepEqual(f.config(),saved);
});
for(const [field,value] of [['signal','unknown-policy'],['timeframe','not-a-bar'],['leverage',0]]){
 test(`omitted ${field} cannot silently repair a malformed saved value into a default`,async()=>{
  const f=fixture({config:{...saved,[field]:value}});const r=await f.post();
  assert.equal(r.status,409);assert.equal((await r.json()).error,'saved_config_invalid');assert.equal(f.writes.length,0);
 });
 test(`an explicit valid ${field} repairs only that invalid saved field`,async()=>{
  const values={signal:'trend-follow',timeframe:'1h',leverage:3};const f=fixture({config:{...saved,[field]:value}});
  assert.equal((await f.post({[field]:values[field]})).status,200);assert.deepEqual(f.config(),{...saved,[field]:values[field]});
 });
}
for(const config of [null,false,true,[], 'invalid-config',42])test(`non-object saved config ${JSON.stringify(config)} is not treated as an empty new bot`,async()=>{
 const f=fixture({config});assert.equal((await f.post()).status,503);assert.equal(f.writes.length,0);
});
test('a new bot uses canonical defaults and keeps the one-position slot contract',async()=>{
 const f=fixture({missing:true});assert.equal((await f.post()).status,200);
 assert.deepEqual(f.config(),{...f.defaults,maxOpenPositions:1,signal:f.defaultSignal,timeframe:f.defaultTimeframe,leverage:f.defaults.leverage});
});
test('stopping requires no config read, so a settings outage cannot prevent Stop',async()=>{
 const f=fixture({throwRead:true});const r=await f.post({action:'stop'});assert.equal(r.status,200);
 assert.equal(f.reads.length,0);assert.equal(f.writes.length,1);assert.equal(f.writes[0].args.p_enabled,false);assert.deepEqual(f.config(),saved);
});
test('malformed saved swing settings are rejected rather than silently changing the strategy',async()=>{
 const f=fixture({config:{...saved,signal:'swing-reclaim',timeframe:'1d',leverage:5}});
 assert.equal((await f.post()).status,400);assert.equal(f.writes.length,0);
 assert.equal((await f.post({leverage:1})).status,200);assert.equal(f.config().signal,'swing-reclaim');
});
test('auth, invalid input and unavailable DB never reach a control write',async()=>{
 for(const opts of [{auth:null,status:401},{auth:'Bearer invalid',status:401},{noDb:true,status:503},{body:{leverage:999},status:400}]){
  const f=fixture(opts);assert.equal((await f.post(opts.body,opts.auth)).status,opts.status);assert.equal(f.writes.length,0);
 }
});
test('a failed config save is exposed as failure, not successful start',async()=>{
 const f=fixture({failWrite:true});assert.equal((await f.post()).status,409);assert.deepEqual(f.config(),saved);
});

test('saved zero TP differs from the deployment default and explicit null risk is never defaulted',async()=>{
 const f=fixture();assert.notEqual(f.defaults.takeProfitPct,saved.takeProfitPct);
 assert.notEqual(f.defaults.riskPctPerTrade,saved.riskPctPerTrade);
 assert.notEqual(f.defaults.stopPct,saved.stopPct);assert.notEqual(f.defaults.maxHoldHours,saved.maxHoldHours);
 assert.equal((await f.post()).status,200);assert.equal(f.config().takeProfitPct,0);
});
test('an existing empty config receives canonical defaults rather than becoming unreadable',async()=>{
 const f=fixture({config:{}});assert.equal((await f.post()).status,200);
 assert.deepEqual(f.config(),{...f.defaults,maxOpenPositions:1,signal:f.defaultSignal,timeframe:f.defaultTimeframe,leverage:f.defaults.leverage});
});
for(const field of ['riskPctPerTrade','stopPct','maxHoldHours','takeProfitPct'])for(const value of [null,false,'1',-1,NaN,Infinity])
 test(`${field}=${String(value)} blocks restart without rewriting the stored policy`,async()=>{
  const original={...saved,[field]:value};const f=fixture({config:original});
  assert.equal((await f.post()).status,409);assert.equal(f.writes.length,0);assert.deepEqual(f.config(),original);
  assert.equal((await f.post({action:'stop'})).status,200);assert.deepEqual(f.config(),original);
 });
for(const field of ['riskPctPerTrade','stopPct','maxHoldHours'])test(`zero ${field} is rejected; it is not the explicit zero-TP policy`,async()=>{
 const f=fixture({config:{...saved,[field]:0}});assert.equal((await f.post()).status,409);assert.equal(f.writes.length,0);
});
