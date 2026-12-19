// Node >=22.15. No exchange credentials/network; global fetch is fail-by-default.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { createHmac } from 'node:crypto';
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL) {
    const url = new URL(specifier + '.ts', context.parentURL);
    if (url.protocol === 'file:' && existsSync(url)) return next(url.href, context);
  }
  return next(specifier, context);
} });
const {createBinanceBtcSmokeAlgo} = await import('../src/lib/exchanges/binanceFutures.ts');
const stop = {clientAlgoId:'smo-abcdef5678BTCUSDS0',kind:'STOP_MARKET',closeSide:'SELL',trigger:101.5};
const target = {clientAlgoId:'smo-abcdef5678BTCUSDP0',kind:'TAKE_PROFIT_MARKET',closeSide:'SELL',trigger:109.5};
const proof = async () => ({ok:true,found:false,qty:0});
const numericId = '9007199254740993123';

async function withTransport(t, fn) {
  const current = globalThis.fetch;
  const calls = [], book = new Map();
  let mode = 'normal', nextId = BigInt(numericId);
  t.after(() => { globalThis.fetch = current; });
  globalThis.fetch = async (request, opts) => {
    const url = new URL(request), q = new URLSearchParams(url.search);
    const signature = q.get('signature'); q.delete('signature');
    assert.equal(url.origin,'https://demo-fapi.binance.com');
    assert.equal(opts.headers['X-MBX-APIKEY'],'fixture-key');
    assert.equal(signature,createHmac('sha256','fixture-secret').update(q.toString()).digest('hex'));
    calls.push({method:opts.method,path:url.pathname,q});
    const response = data => new Response(JSON.stringify(data),{status:200});
    if (opts.method === 'POST' && url.pathname === '/fapi/v1/algoOrder') {
      const id = String(nextId++);
      const row = { algoId:id, clientAlgoId:q.get('clientAlgoId'), symbol:q.get('symbol'),
        side:q.get('side'), orderType:q.get('type'), algoType:q.get('algoType'), positionSide:q.get('positionSide'),
        closePosition:true,algoStatus:'NEW',workingType:q.get('workingType'),triggerPrice:q.get('triggerPrice')+'000' };
      // Exact trailing-decimal fixture; placement ACK returns an unquoted int64.
      row.triggerPrice = Number(q.get('triggerPrice')).toFixed(4);
      book.set(id,row);
      if (mode==='lost-ack') throw new Error('mock response lost');
      if (mode==='ordinary-only-ack') return response({orderId:id, clientAlgoId:row.clientAlgoId, symbol:'BTCUSDT'});
      return new Response('{"algoId":'+id+',"clientAlgoId":'+JSON.stringify(row.clientAlgoId)+',"symbol":"BTCUSDT"}');
    }
    if (opts.method === 'GET' && url.pathname === '/fapi/v1/openAlgoOrders') {
      assert.equal(q.get('symbol'),'BTCUSDT');
      if (mode==='book-error') return new Response('{"code":-2015,"msg":"mock unauthorized"}',{status:403});
      return response([...book.values()]);
    }
    if (opts.method === 'DELETE' && url.pathname === '/fapi/v1/algoOrder') {
      assert.equal(q.has('orderId'),false);
      assert.equal(q.has('symbol'),false);
      if (mode!=='sticky') book.delete(q.get('algoId'));
      return response({algoId:q.get('algoId'),code:'200'});
    }
    assert.fail('Unexpected exchange transport '+opts.method+' '+url.pathname);
  };
  const api = await createBinanceBtcSmokeAlgo('fixture-key','fixture-secret',true,'BTCUSDT');
  await fn({api,calls,book,setMode:v=>{mode=v}});
}

test('non-BTC, LIVE and unverified credentials do not get an Algo transport', async () => {
  for (const flag of [false,undefined,null,'true',1]) assert.equal(
    await createBinanceBtcSmokeAlgo('fixture-key','fixture-secret',flag,'BTCUSDT'),null);
  assert.equal(await createBinanceBtcSmokeAlgo('fixture-key','fixture-secret',true,'ETHUSDT'),null);
});

test('real signed TESTNET transport uses Algo POST, exact readback, and owned DELETE after flat',async t=>withTransport(t,async ({api,calls,book})=>{
  const a=await api.place(stop),b=await api.place(target);
  assert.equal(a.state,'ACK'); assert.equal(b.state,'ACK');
  assert.equal(a.ref.algoId,numericId);
  assert.equal(await api.readBack(a.ref),'VERIFIED');
  assert.equal(await api.readBack(b.ref),'VERIFIED');
  const foreign={...book.get(numericId),algoId:'22',clientAlgoId:'foreign'};
  book.set(foreign.algoId,foreign);
  assert.equal(await api.cancelAfterFlat(a.ref,proof),'CANCELLED');
  assert.equal(await api.cancelAfterFlat(b.ref,proof),'CANCELLED');
  assert.equal(book.size,1); assert.equal(book.get('22'),foreign);
  for(const c of calls.filter(c=>c.method==='POST')) {
    assert.equal(c.q.get('closePosition'),'true'); assert.equal(c.q.has('quantity'),false);
    assert.equal(c.q.has('reduceOnly'),false); assert.equal(c.q.get('positionSide'),'BOTH');
    assert.equal(c.q.has('stopPrice'),false); assert.equal(c.q.has('triggerPrice'),true);
  }
  assert.deepEqual(calls.filter(c=>c.method==='DELETE').map(c=>c.q.get('algoId')),[a.ref.algoId,b.ref.algoId]);
}));

test('lost POST ACK is UNKNOWN and never retried or converted into a regular order', async t=>withTransport(t,async ({api,calls,book,setMode})=>{
  setMode('lost-ack');
  assert.deepEqual(await api.place(stop),{state:'UNKNOWN',ref:null});
  assert.equal(book.size,1); assert.equal(calls.length,1);
  assert.equal(calls[0].method,'POST');
}));

test('mere HTTP success with only ordinary orderId is not an Algo ACK',async t=>withTransport(t,async ({api,setMode})=>{
  setMode('ordinary-only-ack');
  assert.deepEqual(await api.place(stop),{state:'UNKNOWN',ref:null});
}));

test('exact readback and pre-delete proof reject wrong owner, malformed book, open and unknown positions',async t=>withTransport(t,async ({api,calls,book,setMode})=>{
  const a=await api.place(stop),row=book.get(a.ref.algoId);
  row.clientAlgoId='other';
  assert.equal(await api.readBack(a.ref),'UNKNOWN');
  assert.equal(await api.cancelAfterFlat(a.ref,proof),'UNKNOWN');
  row.clientAlgoId=a.ref.clientAlgoId;
  row.orderType='TAKE_PROFIT_MARKET';
  assert.equal(await api.readBack(a.ref),'UNKNOWN');
  row.orderType='STOP_MARKET';
  for(const p of [{ok:true,found:true,qty:0.001},{ok:true,found:false,qty:null},{ok:false,found:false,qty:0}])
    assert.equal(await api.cancelAfterFlat(a.ref,async()=>p),'NOT_FLAT');
  setMode('book-error');
  assert.equal(await api.readBack(a.ref),'UNKNOWN');
  assert.equal(await api.cancelAfterFlat(a.ref,proof),'UNKNOWN');
  assert.equal(calls.some(c=>c.method==='DELETE'),false);
}));

test('cancel ACK with residual is PRESENT; genuine absence requires a valid fresh book',async t=>withTransport(t,async ({api,book,setMode})=>{
  const a=await api.place(stop);
  setMode('sticky');
  assert.equal(await api.cancelAfterFlat(a.ref,proof),'PRESENT');
  book.clear();
  assert.equal(await api.cancelAfterFlat(a.ref,proof),'ABSENT');
  assert.equal(await api.readBack(a.ref),'MISSING');
}));

test('entry evidence refuses origQty, partial and missing-price ACK, and keeps a true fill', async () => {
  const { fillFactsOf, binanceBtcSmokeFillFacts } = await import('../src/lib/engine/orderFillFacts.ts');
  const result = raw => binanceBtcSmokeFillFacts(fillFactsOf(raw));
  assert.deepEqual(result({status:'NEW',origQty:'0.01',executedQty:'0',avgPrice:'0'}),
    { settled:false, filledQty:0, avgPrice:undefined });
  assert.equal(result({status:'PARTIALLY_FILLED',executedQty:'0.005',avgPrice:'123'}).settled,false);
  assert.equal(result({status:'FILLED',executedQty:'0.005',avgPrice:null}).settled,false);
  assert.deepEqual(result({status:'FILLED',executedQty:'0.005',avgPrice:'123'}),
    { settled:true, filledQty:0.005, avgPrice:123 });
});
