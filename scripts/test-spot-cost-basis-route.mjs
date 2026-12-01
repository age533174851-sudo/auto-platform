import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const require=createRequire(import.meta.url),ts=require('typescript'),Module=require('node:module');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{
 compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f,
}).outputText,f);
const original=Module._load,root=resolve(import.meta.dirname,'..');
let fixture;
Module._load=function(request,parent,isMain){
 if(request==='next/server')return{NextResponse:Response};
 if(request==='@/lib/supabase/server')return{
  resolveUserId:async auth=>auth==='Bearer isolated-fixture'?'fixture-user':null,
  getSupabaseAdmin:()=>{fixture.adminReads++;return{from(table){assert.equal(table,'exchange_connections');const filters={};
   return{select(){return this},eq(k,v){filters[k]=v;return this},async maybeSingle(){
    fixture.filters.push(filters);assert.equal(filters.user_id,'fixture-user');
    return{data:filters.id==='owned-testnet'?{id:'owned-testnet',exchange_id:'binance',api_key:'fixture-public',
     api_secret_enc:'fixture-cipher',is_testnet:true,has_withdrawal:false}:null};
   }};
  }};},
 };
 if(request==='@/lib/exchanges/crypto')return{decryptSecret:raw=>{assert.equal(raw,'fixture-cipher');return'fixture-no-authority';}};
 if(request==='@/lib/exchanges/binance')return{binanceBase:({testnet})=>{assert.equal(testnet,true);return'https://testnet.binance.vision';},getSpotTrades:async(key,secret,symbol,limit,testnet)=>{
  fixture.venueReads++;assert.equal(key,'fixture-public');assert.equal(secret,'fixture-no-authority');
  assert.equal(symbol,'BTCUSDT');assert.equal(limit,500);assert.equal(testnet,true);
  if(fixture.error)throw Error('fixture venue read unavailable');return fixture.trades;
 }};
 if(typeof request==='string'&&request.startsWith('@/'))request=resolve(root,'src',request.slice(2));
 return original.call(this,request,parent,isMain);
};
globalThis.fetch=async url=>{const u=new URL(url);assert.equal(u.origin,'https://testnet.binance.vision');assert.equal(u.pathname,'/api/v3/exchangeInfo');assert.equal(u.searchParams.get('symbol'),'BTCUSDT');return Response.json({symbols:[{symbol:'BTCUSDT',baseAsset:'BTC',quoteAsset:'USDT'}]});};
const {GET}=require('../src/app/api/binance/spot/trades/route.ts');
function reset(trades=[]){fixture={trades,filters:[],venueReads:0,adminReads:0,error:false};return fixture;}
function row(isBuyer,qty,price,commission=0,commissionAsset='USDT',time=1){return{isBuyer,qty:String(qty),price:String(price),commission:String(commission),commissionAsset,time,id:time,orderId:time};}
async function request({auth='Bearer isolated-fixture',connection='owned-testnet',symbol='BTC/USDT'}={}){
 const url=new URL('http://fixture.invalid/api/binance/spot/trades');url.searchParams.set('connectionId',connection);
 if(symbol!==null)url.searchParams.set('symbol',symbol);
 const req=new Request(url,{headers:auth?{authorization:auth}:{}});req.nextUrl=url;
 const response=await GET(req);return{response,body:await response.json()};
}
const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-9,`${actual} != ${expected}`);
test('actual owned TESTNET read route removes base sell fee from holdings and allocated cost',async()=>{
 // Unsorted venue fixture proves route sorting happens before the real cost-basis calculation.
 const f=reset([row(false,1,120,.1,'BTC',2),row(true,2,100,0,'USDT',1)]);
 const {response,body}=await request();assert.equal(response.status,200);assert.equal(body.ok,true);
 near(body.costBasis.qty,.9);near(body.costBasis.avgPrice,100);near(body.costBasis.realizedPnl,10);
 assert.equal(body.symbol,'BTCUSDT');assert.equal(response.headers.get('cache-control'),'no-store');
 assert.deepEqual(body.trades.map(t=>t.time),[2,1]);assert.equal(f.venueReads,1);
 assert.deepEqual(f.filters,[{id:'owned-testnet',user_id:'fixture-user'}]);
});
test('actual route has no ghost position when sale plus base fee consumes the holding',async()=>{
 reset([row(true,.9,100,0,'USDT',1),row(false,.8,120,.1,'BTC',2)]);
 const {body}=await request();assert.equal(body.costBasis.qty,0);assert.equal(body.costBasis.avgPrice,null);near(body.costBasis.realizedPnl,6);
});
test('quote-asset sale fee keeps the existing quantity, average and net-profit behavior',async()=>{
 reset([row(true,2,100,0,'USDT',1),row(false,1,120,.5,'USDT',2)]);
 const {body}=await request();near(body.costBasis.qty,1);near(body.costBasis.avgPrice,100);near(body.costBasis.realizedPnl,19.5);
});
test('unauthenticated request cannot read connections or venue history',async()=>{
 const f=reset();const {response}=await request({auth:null});assert.equal(response.status,401);assert.equal(f.adminReads,0);assert.equal(f.venueReads,0);
});
test('foreign connection remains unavailable without a venue read',async()=>{
 const f=reset();const {response}=await request({connection:'foreign'});assert.equal(response.status,404);assert.equal(f.venueReads,0);
});
test('missing symbol and venue-read errors never return fabricated zero holdings',async()=>{
 const f=reset();let r=await request({symbol:null});assert.equal(r.response.status,400);assert.equal(f.venueReads,0);
 f.error=true;r=await request();assert.equal(r.response.status,502);assert.equal(r.body.ok,false);assert.equal(r.body.costBasis,undefined);
});
