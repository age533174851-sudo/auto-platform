import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

// Load the production planner AND its async consumer in a separate process.
// Only venue I/O is replaced; no credentials, network or database are used.
const rows = JSON.parse(execFileSync(process.execPath, ['-e', `
  const fs = require('node:fs');
  const Module = require('node:module');
  const ts = require('typescript');
  require.extensions['.ts'] = (mod, filename) => mod._compile(ts.transpileModule(
    fs.readFileSync(filename, 'utf8'), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    } }).outputText + (filename.endsWith('/exit-monitor/route.ts')
      ? '\\nexports.fixtureRunPositionGuards = runPositionGuards;' : ''), filename);
  globalThis.fetch = async () => { throw Error('fixture forbids network'); };
  const owned = { id: '123', initial: { text: 'unparseable' } };
  let reads = 0, cancels = [], orders = [owned], leftover = [];
  let positionReads = 0, freshPosition, leaseChecks = 0;
  let gateSize;
  const originalLoad = Module._load;
  Module._load = function(request, parent, ...rest) {
    if (request === '../exchanges/gateFutures' && parent.filename.endsWith('/venuePositionOps.ts')) return {
      getPositionGateFutures: async () => ({contract:'BTC_USDT',size:gateSize}),
      getGateContractSpec: async () => ({quantoMultiplier:0.001}),
    };
    if (request === '@/lib/engine/venuePositionOps') return {
      readGuardSnapshot: async () => ({ok:true,found:false}),
      readOpenPosition: async () => { positionReads++; return freshPosition; },
    };
    if (request === '@/lib/exchanges/crypto') return {decryptSecret:() => 'fixture'};
    if (request === './venuePositionOps' && parent.filename.endsWith('/protectionCleanup.ts')) {
      return {
        readProtectiveOrders: async () => { reads++; return orders; },
        cancelExact: async (_venue, _symbol, ids) => {
          cancels.push(...ids);
          return { attempts: ids.map(id => ({ id, requested: true, httpOk: true,
            response: null, tries: 1 })), leftover, rounds: 1 };
        },
      };
    }
    if (request.startsWith('@/')) request = process.cwd()+'/src/'+request.slice(2);
    return originalLoad.call(this, request, parent, ...rest);
  };
  const { orphanCleanupPlan, residualVerdict } = require('./src/lib/engine/orderOwnership.ts');
  const { flatCleanupPlan, flatCleanupVerdict } = require('./src/lib/engine/flatCleanup.ts');
  const { orphanCancelGate } = require('./src/lib/engine/protectionLedger.ts');
  const { cleanupOwnedProtectionWhenFlat } = require('./src/lib/engine/protectionCleanup.ts');
  const invalid = [
    ['positive residual', {ok:true,found:false,qty:0.5}],
    ['negative residual', {ok:true,found:false,qty:-0.5}],
    ['missing quantity', {ok:true,found:false}],
    ['null quantity', {ok:true,found:false,qty:null}],
    ['NaN quantity', {ok:true,found:false,qty:NaN}],
    ['infinite quantity', {ok:true,found:false,qty:Infinity}],
    ['string zero', {ok:true,found:false,qty:'0'}],
    ['boolean zero', {ok:true,found:false,qty:false}],
    ['missing found', {ok:true,qty:0}],
    ['null found', {ok:true,found:null,qty:0}],
    ['numeric found', {ok:true,found:0,qty:0}],
    ['empty found', {ok:true,found:'',qty:0}],
    ['failed read', {ok:false,found:false,qty:0}],
    ['failed read with stale found', {ok:false,found:true,qty:0.5}],
    ['missing read', null],
  ].map(([name, position]) => ({name,position,expected:'unknown'}));
  const scenarios = [...invalid,
    {name:'open position',position:{ok:true,found:true,qty:0.5},expected:'open'},
    {name:'confirmed zero',position:{ok:true,found:false,qty:0},expected:'clean'},
    {name:'confirmed negative zero',position:{ok:true,found:false,qty:-0},expected:'clean'},
    {name:'confirmed zero empty orders',position:{ok:true,found:false,qty:0},expected:'empty',orders:[]},
    {name:'confirmed zero unreadable orders',position:{ok:true,found:false,qty:0},expected:'orders',orders:null},
    {name:'cancel accepted but still present',position:{ok:true,found:false,qty:0},expected:'present',leftover:[owned]},
    {name:'cancel accepted but readback missing',position:{ok:true,found:false,qty:0},expected:'readback',leftover:null},
    {name:'unowned order stays untouched',position:{ok:true,found:false,qty:0},expected:'unowned',orders:[{id:'456'}]},
  ];
  (async () => {
    const out = [];
    for (const scenario of scenarios) {
      reads=0; cancels=[];
      orders = Object.hasOwn(scenario,'orders') ? scenario.orders : [owned];
      leftover = Object.hasOwn(scenario,'leftover') ? scenario.leftover : [];
      const input = {position:scenario.position,orders,myStrategyId:'fixture',ownedIds:['123'],ownedOnly:true};
      const orphan = orphanCleanupPlan(input), flat = flatCleanupPlan(input);
      const residual = residualVerdict({...input,orders:[]});
      const gate = orphanCancelGate({position:scenario.position,ledgerReadable:true,
        orders:[{id:'123',ownership:'MINE',namespace:'REGULAR'}],asked:['123']});
      const result = await cleanupOwnedProtectionWhenFlat({exchange:'gate',apiKey:'fixture',
        apiSecret:'fixture',testnet:true},'BTCUSDT',input);
      out.push({name:scenario.name,expected:scenario.expected,orphan,flat,residual,gate,
        verdict:flatCleanupVerdict({plan:flat,ledger:null}),result,reads,cancels});
    }
    const {fixtureRunPositionGuards} = require('./src/app/api/autotrade/exit-monitor/route.ts');
    for (const [name, position, lease] of [
      ['guard confirmed zero',{ok:true,found:false,qty:0},true],
      ['guard reopened position',{ok:true,found:true,qty:0.5},true],
      ['guard unreadable position',{ok:false,found:false,qty:null},true],
      ['guard loses lease after fresh read',{ok:true,found:false,qty:0},false],
    ]) {
      reads=0; cancels=[]; positionReads=0;leaseChecks=0;orders=[owned];leftover=[];
      freshPosition=position;
      const chain = {select:()=>chain,eq:()=>chain,order:()=>chain,
        limit:async()=>({data:[{sl_order_id:'123'}]})};
      const cleanups=[];
      await fixtureRunPositionGuards({from:()=>chain},
        [{tradeId:'fixture',userId:'fixture',symbol:'BTCUSDT',side:'LONG'}],true,
        async()=>({key:'fixture',secret:'fixture',testnet:true,exchange:'gate'}),cleanups,
        async()=>{leaseChecks++;return lease && positionReads===1;});
      out.push({name,expected:'guard',reads,cancels,positionReads,leaseChecks,
        result:cleanups[0],code:position.ok===false?'POSITION_UNKNOWN':position.found?'NOT_FLAT':'CLEAN',lease});
    }
    const {readOpenPosition} = require('./src/lib/engine/venuePositionOps.ts');
    const venue={exchange:'gate',apiKey:'fixture',apiSecret:'fixture',testnet:true};
    for (const [label,raw,kind] of [
      ['null',null,'unknown'],['missing',undefined,'unknown'],['empty','','unknown'],
      ['blank','  ','unknown'],['false',false,'unknown'],['true',true,'unknown'],
      ['array',[],'unknown'],['object',{},'unknown'],['hex zero','0x0','unknown'],
      ['junk zero','0junk','unknown'],['junk quantity','1.2junk','unknown'],
      ['positive underflow','1e-9999','unknown'],['negative underflow','-1e-9999','unknown'],
      ['NaN',NaN,'unknown'],['Infinity',Infinity,'unknown'],
      ['numeric zero',0,'zero'],['string zero','0','zero'],['signed decimal zero','-0.000','zero'],
      ['exponent zero','0e10','zero'],['long contracts',2,'open'],['short contracts','-2','open'],
      ['decimal contracts','1e-3','open'],
    ]) {
      gateSize=raw;reads=0;cancels=[];orders=[owned];leftover=[];
      const position=await readOpenPosition(venue,'BTCUSDT');
      const result=await cleanupOwnedProtectionWhenFlat(venue,'BTCUSDT',
        {position,myStrategyId:'fixture',ownedIds:['123'],ownedOnly:true});
      out.push({name:'Gate quantity: '+label,expected:'gate',kind,position,result,reads,cancels});
    }
    process.stdout.write(JSON.stringify(out));
  })().catch(e => { console.error(e);process.exitCode=1; });
`], { encoding: 'utf8', maxBuffer: 1024 * 1024 }));

for (const r of rows) test(r.name, t => {
  t.diagnostic(JSON.stringify({reads:r.reads,cancelIds:r.cancels,result:r.result.code}));
  if (r.expected === 'gate') {
    if(r.kind==='zero'){
      assert.equal(r.position.ok,true);assert.equal(r.position.found,false);assert.equal(r.position.qty,0);
      assert.equal(r.result.code,'CLEAN');assert.equal(r.reads,1);assert.deepEqual(r.cancels,['123']);
    }else{
      assert.equal(r.position.found,true,'unreadable quantity must preserve possible exposure');
      if(r.kind==='unknown')assert.equal(r.position.qty,null);
      else assert.ok(r.position.qty>0);
      assert.equal(r.reads,0);assert.deepEqual(r.cancels,[]);
    }
  } else if (r.expected === 'guard') {
    assert.equal(r.positionReads,1,'exit monitor must read quantity before cleanup');
    assert.equal(r.leaseChecks,1,'lease is checked after the fresh read');
    assert.equal(r.result.code,r.lease?r.code:'LEASE_LOST');
    assert.equal(r.reads,r.lease && r.code==='CLEAN'?1:0);
    assert.deepEqual(r.cancels,r.lease && r.code==='CLEAN'?['123']:[]);
  } else if (r.expected === 'unknown') {
    assert.equal(r.gate.ok, false, 'existing last cancel gate rejects this evidence');
    assert.equal(r.reads, 0, 'unconfirmed flat must not read venue orders');
    assert.deepEqual(r.cancels, [], 'unconfirmed flat must not cancel protection');
    assert.equal(r.orphan.code, 'POSITION_UNKNOWN');
    assert.deepEqual(r.orphan.cancel, []);
    assert.equal(r.flat.code, 'POSITION_UNKNOWN');
    assert.equal(r.flat.blockEntry, true);
    assert.equal(r.verdict.ok, false);
    assert.equal(r.result.blockEntry, true);
    assert.equal(r.result.ok, false);
    assert.equal(r.residual.code, 'POSITION_NOT_ZERO');
    assert.equal(r.residual.ok, false);
    assert.doesNotMatch(r.residual.reason, /포지션이 남아 있습니다/,
      'unconfirmed evidence must not claim a confirmed remaining position');
  } else if (r.expected === 'open') {
    assert.equal(r.reads, 0); assert.deepEqual(r.cancels, []);
    assert.equal(r.orphan.code, 'POSITION_OPEN');
    assert.equal(r.result.code, 'NOT_FLAT'); assert.equal(r.result.blockEntry, false);
    assert.equal(r.residual.ok, false);
  } else {
    assert.equal(r.reads, 1);
    const expected = {clean:'CLEAN',empty:'NOTHING_TO_DO',orders:'ORDERS_UNKNOWN',
      present:'STILL_PRESENT',readback:'CANCEL_UNKNOWN',unowned:'NOTHING_TO_DO'}[r.expected];
    assert.equal(r.result.code, expected);
    const cancels = ['clean','present','readback'].includes(r.expected) ? ['123'] : [];
    assert.deepEqual(r.cancels, cancels, 'only the exact owned ID can be cancelled');
    assert.equal(r.result.ok, ['clean','empty','unowned'].includes(r.expected));
    assert.equal(r.result.blockEntry, ['orders','present','readback'].includes(r.expected));
    assert.equal(r.residual.ok, true);
    if (r.expected === 'clean') assert.deepEqual(r.result.cancelled, ['123']);
    if (r.expected === 'unowned') assert.equal(r.result.kept[0].id, '456');
  }
});
