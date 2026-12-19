// Synthetic offline evidence only. Does not claim authenticated provider reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
registerHooks({resolve(s,c,next){if(s.startsWith('.')&&c.parentURL){const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return next(u.href,c);}return next(s,c);}});
const {verifyBtcSmokeReceipt}=await import('../src/lib/smoke/binanceBtcSmokeReceipt.ts');
const entry='smo-abcdef5678BTCUSDE0';
function fixture(kind='ENTRY') {
  const side=kind==='ENTRY'?'BUY':'SELL';
  return {
    scope:{mode:'TESTNET',isTestnetRaw:true,symbol:'BTCUSDT',userId:'fixture-user',connectionId:'fixture-testnet',runId:'abcdef5678-0000-0000-0000-000000000001',entryClientOrderId:entry,entrySide:'BUY',expectedQuantity:'0.00200000',startedAtMs:100000,observedAtMs:110000},
    target:kind==='ENTRY'?{kind,orderId:'90071992547409931'}:kind==='EXIT'?{kind,orderId:'90071992547409931',clientOrderId:'smo-abcdef5678BTCUSDX0'}:{kind,algoId:'90071992547409930',purpose:'STOP_LOSS'},
    order:{orderId:'90071992547409931',clientOrderId:kind==='ENTRY'?entry:kind==='EXIT'?'smo-abcdef5678BTCUSDX0':'exchange-child',symbol:'BTCUSDT',side,positionSide:'BOTH',reduceOnly:kind!=='ENTRY',status:'FILLED',executedQty:'0.002',time:100100,updateTime:100300},
    trades:[{id:'90071992547409932',orderId:'90071992547409931',symbol:'BTCUSDT',side,positionSide:'BOTH',buyer:side==='BUY',qty:'0.002',price:'62000.00000000',time:100200}],
    algo:{algoId:'90071992547409930',clientAlgoId:'smo-abcdef5678BTCUSDS0',algoType:'CONDITIONAL',orderType:'STOP_MARKET',symbol:'BTCUSDT',side:'SELL',positionSide:'BOTH',closePosition:true,triggerTime:100100,actualOrderId:'90071992547409931',algoStatus:'FINISHED'}
  };
}
for(const kind of ['ENTRY','EXIT','ALGO_EXIT'])test(kind+' requires actual quantity/time receipts',()=>{
  const r=verifyBtcSmokeReceipt(fixture(kind));assert.equal(r.state,'VERIFIED');assert.equal(r.quantity,'0.002');assert.equal(r.orderId,'90071992547409931');assert.equal(r.fills[0].tradeId,'90071992547409932');assert.equal(r.side,kind==='ENTRY'?'BUY':'SELL');
});
const cases=[
 ['LIVE',x=>x.scope.mode='LIVE'],['truthy testnet string',x=>x.scope.isTestnetRaw='true'],['wrong market',x=>x.scope.symbol='ETHUSDT'],
 ['missing user',x=>x.scope.userId=''],['missing connection',x=>x.scope.connectionId=''],['foreign run',x=>x.scope.runId='ffffffffff-0000'],
 ['bad time window',x=>x.scope.observedAtMs=99999],['empty quantity',x=>x.scope.expectedQuantity=''],['quantity number',x=>x.scope.expectedQuantity=.002],['sub-satoshi quantity',x=>x.scope.expectedQuantity='0.000000001'],
 ['flat/ACK without trade',x=>x.trades=[]],['unread trades',x=>x.trades=null],['truncated trade page',x=>x.trades[0].qty='0.001'],
 ['foreign ordinary order',x=>x.order.orderId='42'],['foreign client ID',x=>x.order.clientOrderId='smo-ffffffff00BTCUSDE0'],['wrong order symbol',x=>x.order.symbol='ETHUSDT'],['wrong order side',x=>x.order.side='SELL'],['hedge position',x=>x.order.positionSide='LONG'],['entry reduceOnly',x=>x.order.reduceOnly=true],
 ['missing order time',x=>delete x.order.time],['future order',x=>x.order.time=120000],['order update before creation',x=>x.order.updateTime=100000],['NEW order with quantity',x=>x.order.status='NEW'],['ACK with zero execution',x=>x.order.executedQty='0'],
 ['duplicate fill',x=>x.trades.push({...x.trades[0]})],['foreign trade',x=>x.trades[0].orderId='43'],['wrong trade symbol',x=>x.trades[0].symbol='ETHUSDT'],['wrong trade side',x=>x.trades[0].side='SELL'],['inconsistent buyer',x=>x.trades[0].buyer=false],['wrong trade position',x=>x.trades[0].positionSide='LONG'],
 ['missing trade time',x=>delete x.trades[0].time],['stale trade',x=>x.trades[0].time=99999],['future trade',x=>x.trades[0].time=110001],['trade after order snapshot',x=>x.trades[0].time=100400],['zero price',x=>x.trades[0].price='0'],['NaN price',x=>x.trades[0].price='NaN'],['zero fill',x=>x.trades[0].qty='0'],['excess fill',x=>x.trades[0].qty='0.003'],['rounded trade ID',x=>x.trades[0].id=Number('90071992547409932')],['rounded order ID',x=>x.target.orderId=Number('90071992547409931')],['malformed target kind',x=>x.target.kind='OTHER'],['entry closePosition',x=>x.order.closePosition=true],
];
for(const [name,change]of cases)test('unverified: '+name,()=>{const x=fixture();change(x);assert.equal(verifyBtcSmokeReceipt(x).state,'UNVERIFIED');});
for(const [name,change]of [
 ['foreign algo',x=>x.algo.algoId='41'],['foreign protective client',x=>x.algo.clientAlgoId='smo-ffffffff00BTCUSDS0'],['wrong close side',x=>x.algo.side='BUY'],['wrong kind',x=>x.algo.orderType='LIMIT'],['not closePosition',x=>x.algo.closePosition=false],['untriggered',x=>x.algo.triggerTime=0],['missing actual ID',x=>x.algo.actualOrderId=''],['actual ID mismatch',x=>x.algo.actualOrderId='42'],['trade before trigger',x=>x.algo.triggerTime=100250],['no child receipts',x=>x.trades=[]]
])test('Algo child link unverified: '+name,()=>{const x=fixture('ALGO_EXIT');change(x);assert.equal(verifyBtcSmokeReceipt(x).state,'UNVERIFIED');});
test('partial receipts stay PARTIAL; target price or flatness cannot complete them',()=>{const x=fixture('EXIT');x.order.status='PARTIALLY_FILLED';x.order.executedQty='0.001';x.trades[0].qty='0.001';x.positionZero=true;x.targetPriceReached=true;const r=verifyBtcSmokeReceipt(x);assert.equal(r.state,'PARTIAL');assert.equal(r.quantity,'0.001');});
test('FILLED child for only half the entry is still PARTIAL',()=>{const x=fixture('ALGO_EXIT');x.order.executedQty='0.001';x.trades[0].qty='0.001';assert.equal(verifyBtcSmokeReceipt(x).state,'PARTIAL');});
test('two fills sum exactly, restart/replay is deterministic and does not mutate',()=>{const x=fixture('EXIT');x.trades[0].qty='0.00199999';x.trades.push({...x.trades[0],id:'90071992547409933',qty:'0.00000001',time:100199});const before=structuredClone(x);const first=verifyBtcSmokeReceipt(x);assert.equal(first.state,'VERIFIED');assert.equal(first.quantity,'0.002');assert.deepEqual(first,verifyBtcSmokeReceipt(structuredClone(x)));assert.deepEqual(x,before);assert.equal(first.fills[0].tradeId,'90071992547409933');});
test('short entry BUY close has separate side receipts',()=>{const x=fixture('EXIT');x.scope.entrySide='SELL';x.order.side='BUY';x.trades[0].side='BUY';x.trades[0].buyer=true;assert.equal(verifyBtcSmokeReceipt(x).state,'VERIFIED');});
test('ordinary close cannot use an unrelated client ownership',()=>{const x=fixture('EXIT');x.target.clientOrderId='manual-close';x.order.clientOrderId='manual-close';assert.equal(verifyBtcSmokeReceipt(x).state,'UNVERIFIED');});
test('no I/O or clock dependency',()=>{const f=globalThis.fetch,now=Date.now;globalThis.fetch=()=>assert.fail('no network');Date.now=()=>assert.fail('stored observation time required');try{assert.equal(verifyBtcSmokeReceipt(fixture('ALGO_EXIT')).state,'VERIFIED');}finally{globalThis.fetch=f;Date.now=now;}});
const {verifyBtcSmokeRoundTrip}=await import('../src/lib/smoke/binanceBtcSmokeReceipt.ts');
function roundTrip(){
 const entry=fixture('ENTRY'),exit=fixture('ALGO_EXIT');
 exit.algo.actualOrderId=exit.order.orderId=exit.trades[0].orderId='90071992547409940';exit.trades[0].id='90071992547409941';
 exit.order.time=100400;exit.order.updateTime=100600;exit.trades[0].time=100500;exit.algo.triggerTime=100400;
 return {entry,exit};
}
test('separate owned entry and Algo exit receipts prove a synthetic round trip',()=>{const {entry,exit}=roundTrip();assert.equal(verifyBtcSmokeRoundTrip(entry,exit).state,'VERIFIED');});
for(const [name,change]of [
 ['no sell receipts',x=>x.exit.trades=[]],['foreign user',x=>x.exit.scope.userId='other'],['foreign connection',x=>x.exit.scope.connectionId='other'],['foreign run',x=>x.exit.scope.runId='other'],['different intended qty',x=>x.exit.scope.expectedQuantity='0.001'],['reused entry receipt',x=>{x.exit.order.orderId=x.entry.order.orderId;x.exit.trades[0].orderId=x.entry.order.orderId;x.exit.algo.actualOrderId=x.entry.order.orderId;}],['exit before entry',x=>{x.entry.order.time=100700;x.entry.order.updateTime=100900;x.entry.trades[0].time=100800;}]
])test('round trip unverified: '+name,()=>{const x=roundTrip();change(x);assert.equal(verifyBtcSmokeRoundTrip(x.entry,x.exit).state,'UNVERIFIED');});
test('half close does not prove full round-trip closure',()=>{const x=roundTrip();x.exit.order.executedQty=x.exit.trades[0].qty='0.001';assert.equal(verifyBtcSmokeRoundTrip(x.entry,x.exit).state,'PARTIAL');});

test('one trade ID cannot prove both entry and exit',()=>{const x=roundTrip();x.exit.trades[0].id=x.entry.trades[0].id;assert.equal(verifyBtcSmokeRoundTrip(x.entry,x.exit).state,'UNVERIFIED');});
