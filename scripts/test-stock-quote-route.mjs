import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
const require=createRequire(import.meta.url);
const now=Date.parse('2026-12-01T15:00:00Z');
const snapshot=(over={})=>({ticker:'AAPL',day:{c:100},lastTrade:{p:100,t:now*1e6},prevDay:{c:100},todaysChangePerc:0,...over});
const code=String.raw`
 const Module=require('node:module'),fs=require('node:fs'),ts=require('typescript');
 const f=JSON.parse(fs.readFileSync(0,'utf8')),fixed=Date.parse('2026-12-01T15:00:00Z');Date.now=()=>fixed;
 const original=Module._load;Module._load=function(request,parent,...args){
  if(request==='next/server')return{NextResponse:Response};
  if(request.startsWith('@/'))request=process.cwd()+'/src/'+request.slice(2);
  return original.call(this,request,parent,...args);
 };
 require.extensions['.ts']=(m,p)=>m._compile(ts.transpileModule(fs.readFileSync(p,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:p}).outputText,p);
 const calls=[];let stocks;
 globalThis.fetch=async raw=>{
  const u=new URL(raw);calls.push({host:u.hostname,path:u.pathname});
  if(u.hostname==='localhost'&&u.pathname==='/api/crypto')return Response.json({source:'fixture-crypto',status:'live',data:[{id:'BTC',price:10,priceUsd:10,change24h:0,volume24h:1,status:'live'}]});
  if(u.hostname==='localhost'&&u.pathname==='/api/stocks')return Response.json(stocks);
  if(u.hostname==='api.exchangerate-api.com')return Response.json(f.fx===undefined?{base:'USD',rates:{KRW:1300}}:f.fx);
  if(u.hostname==='api.polygon.io')return Response.json(f.polygon??{});
  if(u.hostname==='finnhub.io')return Response.json(f.finnhub??{});
  if(u.hostname==='eodhd.com')return Response.json(f.eodhd??{});
  throw Error('fixture forbids all other I/O');
 };
 (async()=>{
  stocks=await require('./src/app/api/stocks/route.ts').GET(new Request('http://localhost/api/stocks?ids='+(f.ids??'AAPL')));
  const headers=Object.fromEntries(stocks.headers);stocks=await stocks.json();
  let market=null;if(f.market)market=await(await require('./src/app/api/market/route.ts').GET(new Request('http://localhost/api/market?category=stock&tab='+(f.tab??'list')))).json();
  console.log(JSON.stringify({stocks,market,calls,headers}));
 })().catch(e=>{console.error(e);process.exitCode=1;});
`;
function probe(f,provider='polygon'){
 // A fresh child receives only synthetic provider keys, never the caller's credential environment.
 return JSON.parse(execFileSync(process.execPath,['-e',code],{cwd:process.cwd(),input:JSON.stringify(f),encoding:'utf8',
  env:{PATH:process.env.PATH,NODE_PATH:require.resolve('typescript').split('/typescript/')[0],
   POLYGON_API_KEY:provider==='polygon'||provider==='all'?'fixture-polygon':'',FINNHUB_API_KEY:provider==='finnhub'||provider==='all'?'fixture-finnhub':'',EODHD_API_KEY:provider==='eodhd'||provider==='all'?'fixture-eodhd':''}}));
}
const row=r=>r.stocks.data[0];
test('pre-open day close zero cannot hide the actual last trade or manufacture LIVE authority',()=>{
 const r=probe({ids:'NVDA',polygon:{tickers:[snapshot({ticker:'NVDA',day:{c:0},lastTrade:{p:224.31,t:now*1e6}})]}}),q=row(r);
 assert.equal(q.priceUsd,224.31);assert.notEqual(q.status,'live');assert.equal(q.quote.entitlement,'UNKNOWN');assert.equal(q.eligibleForPaper,false);
});
test('last trade is preferred to the older day aggregate',()=>{
 const r=probe({polygon:{tickers:[snapshot({day:{c:90},lastTrade:{p:100,t:now*1e6}})]}});assert.equal(row(r).priceUsd,100);
});
for(const [label,payload]of [['empty',{ticker:'AAPL'}],['previous close only',{ticker:'AAPL',prevDay:{c:192.5}}],['day aggregate only',{ticker:'AAPL',day:{c:192.5}}]])
test(label+' has no current quote or fake fallback price',()=>{
 const r=probe({polygon:{tickers:[payload]}}),q=row(r);assert.equal(q.priceUsd,null);assert.equal(q.price,null);assert.notEqual(q.status,'live');assert.equal(q.eligibleForPaper,false);
 if(payload.prevDay)assert.equal(q.quote.previousCloseUsd,192.5);
});
for(const provider of ['polygon','finnhub','eodhd'])test(provider+' old positive prices remain delayed and cannot fill PAPER',()=>{
 const t=now-3600000,f=provider==='polygon'?{polygon:{tickers:[snapshot({lastTrade:{p:100,t:t*1e6}})]}}:provider==='finnhub'?{finnhub:{c:100,dp:0,pc:100,t:t/1000}}:{eodhd:{code:'AAPL.US',close:100,change_p:0,previousClose:100,timestamp:t/1000}};
 const q=row(probe(f,provider));assert.equal(q.priceUsd,100);assert.equal(q.status,'delayed');assert.equal(q.quote.asOf,new Date(t).toISOString());assert.equal(q.eligibleForPaper,false);
});
for(const provider of ['polygon','finnhub','eodhd'])test(provider+' genuine zero change is preserved',()=>{
 const f=provider==='polygon'?{polygon:{tickers:[snapshot()]}}:provider==='finnhub'?{finnhub:{c:100,dp:0,pc:100,t:now/1000}}:{eodhd:{code:'AAPL.US',close:100,change_p:0,previousClose:100,timestamp:now/1000}};
 assert.equal(row(probe(f,provider)).change24h,0);
});
test('missing trade timestamp is not replaced by retrieval time',()=>{
 const q=row(probe({finnhub:{c:100,dp:0,pc:100}},'finnhub'));assert.equal(q.quote.asOf,null);assert.ok(q.quote.issues.includes('TIMESTAMP_REQUIRED'));assert.notEqual(q.status,'live');
});
test('future trade timestamp is retained as a failed observation, never a fresh quote',()=>{
 const q=row(probe({finnhub:{c:100,dp:0,t:(now+10000)/1000}},'finnhub'));assert.ok(q.quote.issues.includes('FUTURE_TIMESTAMP'));assert.equal(q.eligibleForPaper,false);assert.notEqual(q.status,'live');
});
test('unsupported provider realtime claim cannot prove session, currency or entitlement',()=>{
 const q=row(probe({finnhub:{c:100,dp:0,t:now/1000,entitlement:'REALTIME'}},'finnhub'));
 assert.equal(q.quote.entitlement,'UNKNOWN');assert.equal(q.quote.session.verified,false);assert.equal(q.quote.session.holidaysKnown,false);assert.equal(q.eligibleForPaper,false);assert.notEqual(q.status,'live');
});
test('foreign ticker or currency cannot produce this symbol USD price',()=>{
 for(const p of [{c:100,dp:0,t:now/1000,symbol:'MSFT'},{c:100,dp:0,t:now/1000,currency:'EUR'}]){
  const q=row(probe({finnhub:p},'finnhub'));assert.equal(q.priceUsd,null);assert.equal(q.eligibleForPaper,false);
 }
});
test('sample payload never enters the canonical quote fields',()=>{
 const q=row(probe({polygon:{tickers:[snapshot({status:'mock'})]}}));assert.equal(q.priceUsd,null);assert.equal(q.eligibleForPaper,false);assert.equal(q.status,'mock');
});
test('unknown FX never becomes a fixed-rate KRW quote',()=>{
 const q=row(probe({polygon:{tickers:[snapshot()]},fx:{rates:{KRW:0}}}));assert.equal(q.priceUsd,100);assert.equal(q.price,null);
});
test('no provider configuration never invents AAPL prices or volume',()=>{
 const q=row(probe({},'none'));assert.equal(q.priceUsd,null);assert.equal(q.price,null);assert.equal(q.change24h,null);assert.equal(q.eligibleForPaper,false);
});
test('small positive USD quote is not rounded to zero',()=>{
 const q=row(probe({polygon:{tickers:[snapshot({day:{c:.001},lastTrade:{p:.001,t:now*1e6}})]}}));assert.equal(q.priceUsd,.001);
});
test('stock-filtered aggregate preserves unknown price, evidence and non-LIVE status despite live crypto',()=>{
 const r=probe({polygon:{tickers:[{ticker:'AAPL',prevDay:{c:100}}]},market:true});assert.equal(r.market.data[0].priceUsd,null);assert.equal(r.market.data[0].quote.previousCloseUsd,100);assert.notEqual(r.market.status,'live');assert.equal(r.market.data[0].eligibleForPaper,false);
});
test('stock aggregate preserves observed timestamps and real change zero without promoting entitlement',()=>{
 const r=probe({polygon:{tickers:[snapshot()]},market:true});const q=r.market.data[0];assert.equal(q.change24h,0);assert.equal(q.quote.asOf,new Date(now).toISOString());assert.equal(r.market.status,'unverified');assert.equal(q.eligibleForPaper,false);
});
test('missing one ticker falls through existing providers without relabeling another ticker',()=>{
 const r=probe({ids:'NVDA,AAPL',polygon:{tickers:[snapshot({ticker:'NVDA'})]},finnhub:{c:123,dp:0,t:now/1000}},'all');
 assert.deepEqual(r.stocks.data.map(q=>[q.id,q.priceUsd,q.source]),[['NVDA',100,'polygon'],['AAPL',123,'finnhub']]);
 assert.equal(r.stocks.source,'mixed');assert.equal(r.calls.filter(c=>c.host==='finnhub.io').length,1);assert.equal(r.calls.filter(c=>c.host==='eodhd.com').length,0);
});
test('malformed numeric prices cannot pass through JavaScript coercion',()=>{
 for(const c of [true,[],{},'','0x64','Infinity','1e999',0,-1]){
  const q=row(probe({finnhub:{c,t:now/1000}},'finnhub'));assert.equal(q.priceUsd,null);assert.equal(q.change24h,null);
 }
});
test('missing change stays null unless a known previous close supports calculation',()=>{
 assert.equal(row(probe({finnhub:{c:100,t:now/1000}},'finnhub')).change24h,null);
 assert.equal(row(probe({finnhub:{c:110,pc:100,t:now/1000}},'finnhub')).change24h,10);
});
test('quote freshness display preset boundary is explicit and not realtime authority',()=>{
 for(const age of [60000,60001]){
  const q=row(probe({finnhub:{c:100,t:(now-age)/1000}},'finnhub'));
  assert.equal(q.status,age===60000?'unverified':'delayed');assert.equal(q.eligibleForPaper,false);
 }
});
test('session comes from observed trade time, with unknown holidays; absent time stays UNKNOWN',()=>{
 const t=Date.parse('2026-12-01T13:00:00Z');
 const q=row(probe({finnhub:{c:100,t:t/1000}},'finnhub'));assert.equal(q.quote.session.phase,'PRE');assert.equal(q.quote.session.verified,false);
 assert.equal(row(probe({finnhub:{c:100}},'finnhub')).quote.session.phase,'UNKNOWN');
});
test('unknown changes sort after observations instead of becoming synthetic zero gainers',()=>{
 for(const tab of ['gainers','losers','trending']){
  const r=probe({ids:'AMD,AAPL',market:true,tab,polygon:{tickers:[snapshot({todaysChangePerc:-2})]}});
  assert.deepEqual(r.market.data.map(q=>[q.id,q.change24h]),[['AAPL',-2],['AMD',null]]);
  assert.deepEqual(r.market.source,['polygon']);
 }
});
test('unverified stock observations and their aggregate cannot be served from a stale cache',()=>{
 const r=probe({polygon:{tickers:[snapshot()]}});assert.equal(r.headers['cache-control'],'no-store');
});
