import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const require=createRequire(import.meta.url),ts=require('typescript'),Module=require('node:module');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f}).outputText,f);
const root=resolve(import.meta.dirname,'..'),original=Module._load;
let f;
Module._load=function(request,parent,...rest){
 if(request==='next/server')return{NextResponse:Response};
 if(request==='@/lib/supabase/server')return{resolveUserId:async auth=>auth==='Bearer fixture'?'fixture-user':null,getSupabaseAdmin:()=>({from(){f.dbReads++;const filters={};return{select(){return this},eq(k,v){filters[k]=v;return this},async maybeSingle(){assert.equal(filters.user_id,'fixture-user');return{data:filters.id==='owned'?{exchange_id:'binance',api_key:'fixture',api_secret_enc:'fixture',is_testnet:true}:null};}};}})};
 if(request==='@/lib/exchanges/crypto')return{decryptSecret:()=> 'fixture-no-authority'};
 if(request==='@/lib/exchanges/binance')return{binanceBase:({testnet})=>{assert.equal(testnet,true);return'https://testnet.binance.vision';},getSpotTrades:async(key,secret,sym,limit,testnet)=>{f.tradeReads++;assert.equal(testnet,true);assert.equal(sym,f.symbol);return f.trades;}};
 if(request.startsWith('@/'))request=resolve(root,'src',request.slice(2));
 return original.call(this,request,parent,...rest);
};
globalThis.fetch=async url=>{const u=new URL(url);f.metadataReads++;assert.equal(u.origin,'https://testnet.binance.vision');assert.equal(u.pathname,'/api/v3/exchangeInfo');assert.equal(u.searchParams.get('symbol'),f.symbol);return Response.json(f.metadata,{status:f.metadataStatus});};
const {GET}=require('../src/app/api/binance/spot/trades/route.ts');
const {computeCostBasis}=require('../src/lib/markets/costBasis.ts');
const near=(a,b)=>assert.ok(a!==null&&Math.abs(a-b)<1e-10,`${a} != ${b}`);
function row(isBuyer,qty,price,commission=0,commissionAsset='USDT',time=1000){return{id:time,orderId:time,time,isBuyer,qty,price,commission,commissionAsset,baseAsset:'BTC',quoteAsset:'USDT'};}
function reset(symbol='BTCUSDT',base='BTC',quote='USDT',trades=[]){f={symbol,trades,dbReads:0,metadataReads:0,tradeReads:0,metadataStatus:200,metadata:{symbols:[{symbol,baseAsset:base,quoteAsset:quote}]}};return f;}
async function request(auth='Bearer fixture',connection='owned'){const url=new URL('http://fixture.invalid/api/binance/spot/trades?connectionId='+connection+'&symbol='+f.symbol);const req=new Request(url,{headers:auth?{authorization:auth}:{}});req.nextUrl=url;const r=await GET(req);return{status:r.status,body:await r.json()};}
const bnbRows=()=>[row(true,1,100),row(false,1,100.05,.0002,'BNB',2000)];
test('third-currency sell fee without fill-time FX never becomes 0.0002 USDT',async()=>{reset('BTCUSDT','BTC','USDT',bnbRows());const {body}=await request();assert.equal(body.costBasis.realizedPnl,null);assert.equal(body.costBasis.feePaid,null);assert.equal(body.costBasis.feeComplete,false);near(body.costBasis.feesByAsset.BNB,.0002);});
test('synthetic matching fill-time 600 rate gives net -0.07 in quote currency',()=>{const rows=bnbRows();rows[1].commissionQuoteEvidence={asset:'BNB',quoteAsset:'USDT',rate:600,at:2000,tradeId:2000,source:'EXCHANGE_TRADE',provenance:'SYNTHETIC'};const r=computeCostBasis(rows,{allowSyntheticFeeEvidence:true});near(r.realizedPnl,-.07);near(r.feePaid,.12);assert.equal(r.feeComplete,true);});
for(const [label,change]of [['wrong asset',{asset:'ETH'}],['wrong quote',{quoteAsset:'BTC'}],['wrong fill time',{at:2001}],['wrong fill id',{tradeId:999}],['missing source',{source:null}],['bad rate',{rate:0}]])test(label+' cannot price a third-asset commission',()=>{const rows=bnbRows();rows[1].commissionQuoteEvidence={asset:'BNB',quoteAsset:'USDT',rate:600,at:2000,tradeId:2000,source:'EXCHANGE_TRADE',provenance:'SYNTHETIC',...change};assert.equal(computeCostBasis(rows,{allowSyntheticFeeEvidence:true}).realizedPnl,null);});
test('synthetic conversion cannot enter the default production calculation',()=>{const rows=bnbRows();rows[1].commissionQuoteEvidence={asset:'BNB',quoteAsset:'USDT',rate:600,at:2000,tradeId:2000,source:'EXCHANGE_TRADE',provenance:'SYNTHETIC'};assert.equal(computeCostBasis(rows).realizedPnl,null);});
test('ETHBTC base fee uses exact exchange metadata and receives 0.999 ETH',async()=>{reset('ETHBTC','ETH','BTC',[row(true,1,.04,.001,'ETH')]);const {body}=await request();near(body.costBasis.qty,.999);assert.equal(body.pair.baseAsset,'ETH');assert.equal(body.pair.quoteAsset,'BTC');near(body.costBasis.feePaid,.00004);assert.equal(body.trades[0].commissionAsset,'ETH');});
test('quote fee paid on a buy is capitalized in moving-average cost',async()=>{reset('BTCUSDT','BTC','USDT',[row(true,1,100,.12,'USDT'),row(false,1,100.05,0,'USDT',2000)]);const {body}=await request();near(body.costBasis.realizedPnl,-.07);near(body.costBasis.feePaid,.12);});
test('raw fees in different assets are never arithmetically summed',()=>{const r=computeCostBasis([row(true,1,100,.01,'BTC'),row(false,.5,120,.2,'USDT',2000)]);near(r.feesByAsset.BTC,.01);near(r.feesByAsset.USDT,.2);near(r.feePaid,1.2);});
test('unpriced third-asset buy fee makes average cost and later net incomplete',()=>{const r=computeCostBasis([row(true,1,100,.0002,'BNB'),row(false,.5,120,0,'USDT',2000)]);assert.equal(r.avgPrice,null);assert.equal(r.realizedPnl,null);assert.equal(r.costComplete,false);near(r.qty,.5);});
test('#905 base sell fee quantity and known cost remain 0.9 and +10',async()=>{reset('BTCUSDT','BTC','USDT',[row(true,2,100),row(false,1,120,.1,'BTC',2000)]);const {body}=await request();near(body.costBasis.qty,.9);near(body.costBasis.realizedPnl,10);});
test('missing pair metadata cannot fall back to suffix guessing',async()=>{const x=reset('ETHBTC','ETH','BTC',[row(true,1,.04,.001,'ETH')]);x.metadata={symbols:[]};const r=await request();assert.equal(r.status,502);assert.equal(r.body.error,'pair_metadata_unavailable');assert.equal(x.tradeReads,0);});
test('wrong, ambiguous or inconsistent exchange pair metadata is rejected',async()=>{for(const symbols of [[{symbol:'ETHBTC',baseAsset:'ETHBTC',quoteAsset:'BTC'}],[{symbol:'BTCUSDT',baseAsset:'BTC',quoteAsset:'USDT'}],[{symbol:'ETHBTC',baseAsset:'ETH',quoteAsset:'BTC'},{symbol:'ETHBTC',baseAsset:'ETH',quoteAsset:'BTC'}]]){reset('ETHBTC','ETH','BTC');f.metadata={symbols};assert.equal((await request()).status,502);}});
test('raw venue payload cannot grant itself a conversion authority',async()=>{const rows=bnbRows();rows[1].commissionQuoteEvidence={asset:'BNB',quoteAsset:'USDT',rate:600,at:2000,tradeId:2000,source:'EXCHANGE_TRADE',provenance:'REAL'};reset('BTCUSDT','BTC','USDT',rows);assert.equal((await request()).body.costBasis.realizedPnl,null);});
test('actual zero fees and net zero remain numeric zero',async()=>{reset('BTCUSDT','BTC','USDT',[row(true,1,100),row(false,1,100,0,'USDT',2000)]);const {body}=await request();assert.equal(body.costBasis.realizedPnl,0);assert.equal(body.costBasis.feePaid,0);});
test('authorization and ownership precede both metadata and private reads',async()=>{const x=reset();assert.equal((await request(null)).status,401);assert.equal(x.dbReads,0);assert.equal((await request('Bearer fixture','foreign')).status,404);assert.equal(x.metadataReads,0);assert.equal(x.tradeReads,0);});
test('bounded trade history is labeled without claiming full account net profit',async()=>{reset('BTCUSDT','BTC','USDT',[row(true,1,100)]);const {body}=await request();assert.equal(body.history.complete,false);assert.equal(body.history.limit,500);assert.equal(body.costBasis.scope,'RETURNED_TRADES_ONLY');});
test('missing, coercible or negative commission cannot be displayed as a verified zero fee',async()=>{for(const commission of [null,'',true,[],{},-.1]){reset('BTCUSDT','BTC','USDT',[row(true,1,100,commission)]);const {body}=await request();assert.equal(body.costBasis.feePaid,null);assert.equal(body.costBasis.realizedPnl,null);assert.equal(body.costBasis.avgPrice,null);}});
test('raw source fee details survive response serialization without conversion fabrication',async()=>{reset('BTCUSDT','BTC','USDT',bnbRows());const {body}=await request();const t=body.trades.find(t=>!t.isBuyer);assert.equal(t.commission,.0002);assert.equal(t.commissionAsset,'BNB');assert.equal(t.commissionQuoteEvidence,undefined);});
test('actual notice distinguishes incomplete net profit, raw currencies and bounded history',()=>{
 require.extensions['.tsx']=(m,p)=>m._compile(ts.transpileModule(readFileSync(p,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.React,esModuleInterop:true},fileName:p}).outputText,p);
 const React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),{SpotCostBasisNotice}=require('../src/components/terminal/SpotCostBasisNotice.tsx');
 const incomplete=renderToStaticMarkup(React.createElement(SpotCostBasisNotice,{basis:computeCostBasis(bnbRows())}));assert.ok(incomplete.includes('순손익 불완전'));assert.ok(incomplete.includes('0.0002 BNB'));assert.ok(!incomplete.includes('+0.0498'));
 const known=renderToStaticMarkup(React.createElement(SpotCostBasisNotice,{basis:computeCostBasis([row(true,1,100)])}));assert.ok(known.includes('전체 이력 미확인'));assert.ok(known.includes('조회 체결에서 0'));
 assert.ok(readFileSync(resolve(root,'src/components/terminal/SpotOrderPanel.tsx'),'utf8').includes('<SpotCostBasisNotice basis={held}/>'));
});
