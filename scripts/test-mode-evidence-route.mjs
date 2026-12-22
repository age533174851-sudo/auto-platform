// Actual mode GET regression. Only authentication/DB/reconcile I/O is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUTE = path.join(ROOT, 'src/app/api/autotrade/mode/route.ts');
function makeLoader(stubs = {}) {
  const cache = new Map();
  for (const [rel, exports] of Object.entries(stubs)) {
    cache.set(path.join(ROOT, rel), { exports });
  }
  function load(abs) {
    if (cache.has(abs)) return cache.get(abs).exports;
    const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} };
    cache.set(abs, mod);
    const req = (spec) => {
      if (!spec.startsWith('@/') && !spec.startsWith('.')) return require(spec);
      const base = spec.startsWith('@/')
        ? path.join(ROOT, 'src', spec.slice(2))
        : path.resolve(path.dirname(abs), spec);
      for (const ext of ['', '.ts', '.tsx', '/index.ts']) {
        const c = base + ext;
        if (cache.has(c)) return cache.get(c).exports;
        if (fs.existsSync(c) && fs.statSync(c).isFile()) return load(c);
      }
      throw new Error('cannot resolve ' + spec);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
      req, mod, mod.exports, abs, path.dirname(abs));
    return mod.exports;
  }
  return load;
}


const { NextRequest } = require('next/server');
const done = Array.from({length:10}, (_,i)=>({created_at:`2026-11-${String(i+1).padStart(2,'0')}T00:00:00Z`,status:'FILLED',filled_qty:1}));
function fakeDb(cfg) {
  const queries=[];
  return {queries,from(table) {
    assert(['live_orders','exchange_connections'].includes(table));
    const q={table,ops:[]};queries.push(q);const chain={};
    for(const op of ['select','eq','in','order','limit'])chain[op]=(...args)=>{q.ops.push([op,...args]);return chain;};
    for(const op of ['insert','update','delete','upsert'])chain[op]=()=>{throw Error('UNEXPECTED_WRITE');};
    chain.then=(resolve,reject)=>Promise.resolve().then(()=>{
      if(q.ops.some(o=>o[0]==='select'&&o[2]?.head)) {
        if(cfg.countThrow)throw Error('fixture count rejected');
        return cfg.countRead??{count:0,error:null};
      }
      if(table==='live_orders') {
        if(cfg.doneThrow)throw Error('fixture done rejected');
        return cfg.doneRead??{data:done,error:null};
      }
      if(cfg.connThrow)throw Error('fixture connection rejected');
      return cfg.connRead??{data:[{is_testnet:false}],error:null};
    }).then(resolve,reject);
    return chain;
  }};
}
async function call(cfg) {
  const sb=fakeDb(cfg);let reconciles=0,admins=0;
  const load=makeLoader({
    'src/lib/supabase/admin.ts': {
      getUserIdFromRequest:async auth=>{assert.equal(auth,'Bearer fixture');return cfg.noAuth?null:'fixture-user';},
      getSupabaseAdmin:()=>{admins++;return cfg.noAdmin?null:sb;},
    },
    'src/lib/engine/reconcileCheck.ts': {gatherAndReconcile:async(db,user,testnet)=>{
      reconciles++;assert.equal(db,sb);assert.equal(user,'fixture-user');assert.equal(testnet,true);
      if(cfg.reconcileThrow)throw Error('fixture reconcile rejected');
      return cfg.reconcile??{reachable:true,verdict:{mismatches:[]}};
    }},
  });
  const oldMode=process.env.LADDER_MODE,oldLive=process.env.ALLOW_LIVE_TRADING,oldFetch=globalThis.fetch;
  process.env.LADDER_MODE='TESTNET';delete process.env.ALLOW_LIVE_TRADING;
  globalThis.fetch=async()=>{throw Error('UNEXPECTED_REAL_FETCH');};
  try {
    const {GET}=load(ROUTE);
    const response=await GET(new NextRequest('https://fixture.invalid/api/autotrade/mode',{headers:{authorization:'Bearer fixture'}}));
    const body=await response.json();
    assert.equal(response.status,cfg.status??200);
    for(const q of sb.queries)assert(q.ops.some(o=>o[0]==='eq'&&o[1]==='user_id'&&o[2]==='fixture-user'));
    if(cfg.status){assert.equal(body.ok,false);assert.equal(sb.queries.length,0);assert.equal(reconciles,0);assert.equal(admins,cfg.noAuth?0:1);}
    else {assert.equal(body.ok,true);assert.equal(body.current,'TESTNET');assert.equal(body.next.mode,'SHADOW_LIVE');assert.equal(body.evidence.liveUnlocked,false);assert.equal(reconciles,1);assert.equal(response.headers.get('cache-control'),'no-store');}
    return body;
  } finally {
    if(oldMode===undefined)delete process.env.LADDER_MODE;else process.env.LADDER_MODE=oldMode;
    if(oldLive===undefined)delete process.env.ALLOW_LIVE_TRADING;else process.env.ALLOW_LIVE_TRADING=oldLive;
    globalThis.fetch=oldFetch;
  }
}
const boundaryCases=[
 {name:'clean zero',allow:true,count:0,critical:0},
 {name:'positive unresolved',countRead:{count:3,error:null},allow:false,count:3,critical:0},
 ...[{count:null,error:null},{error:null},{count:0,error:{message:'fixture'}},{count:7,error:{message:'fixture'}},{count:-1,error:null},{count:1.5,error:null},{count:'3',error:null},{count:Infinity,error:null},{count:NaN,error:null}].map((countRead,i)=>({name:'unknown count '+i,countRead,allow:false,count:null,critical:0})),
 {name:'count rejected',countThrow:true,allow:false,count:null,critical:0},
 {name:'done rejected before count',doneThrow:true,allow:false,count:null,critical:0},
 {name:'reconcile unreachable',reconcile:{reachable:false,verdict:null,error:'fixture unavailable'},allow:false,count:0,critical:null,error:'fixture unavailable'},
 {name:'reconcile rejected',reconcileThrow:true,allow:false,count:0,critical:null,error:'fixture reconcile rejected'},
 {name:'missing verdict',reconcile:{reachable:true,verdict:null},allow:false,count:0,critical:null},
 {name:'missing mismatches',reconcile:{reachable:true,verdict:{}},allow:false,count:0,critical:null},
 {name:'nonarray mismatches',reconcile:{reachable:true,verdict:{mismatches:'bad'}},allow:false,count:0,critical:null},
 {name:'critical mismatch',reconcile:{reachable:true,verdict:{mismatches:[{severity:'critical'}]}},allow:false,count:0,critical:1},
 {name:'warning mismatch',reconcile:{reachable:true,verdict:{mismatches:[{severity:'warning'}]}},allow:true,count:0,critical:0},
 {name:'both unavailable',countRead:{count:null,error:{message:'fixture'}},reconcile:{reachable:false,verdict:null},allow:false,count:null,critical:null},
 {name:'unauthenticated',noAuth:true,status:401},
 {name:'unconfigured admin',noAdmin:true,status:503},
];
const contractCases=[
 {name:'done data plus error',doneRead:{data:done,error:{message:'fixture'}},allowed:false,unknown:'완주'},
 {name:'done null plus error',doneRead:{data:null,error:{message:'fixture'}},allowed:false,unknown:'완주'},
 {name:'done missing data',doneRead:{error:null},allowed:false,unknown:'완주'},
 {name:'done nonarray data',doneRead:{data:{rows:done},error:null},allowed:false,unknown:'완주'},
 {name:'connection data plus error',connRead:{data:[{is_testnet:false}],error:{message:'fixture'}},allowed:false,unknown:'키 등록'},
 {name:'connection null plus error',connRead:{data:null,error:{message:'fixture'}},allowed:false,unknown:'키 등록'},
 {name:'connection missing data',connRead:{error:null},allowed:false,unknown:'키 등록'},
 {name:'connection nonarray data',connRead:{data:{is_testnet:false},error:null},allowed:false,unknown:'키 등록'},
 {name:'done rejected',doneThrow:true,allowed:false,unknown:'완주'},
 {name:'connection rejected after count zero',connThrow:true,allowed:false,unknown:'키 등록'},
 {name:'known empty samples',doneRead:{data:[],error:null},allowed:false,known:'표본 부족'},
 {name:'known empty connections',connRead:{data:[],error:null},allowed:false,known:'실계좌 API 키가 등록돼 있지 않습니다'},
 {name:'clean samples connections',allowed:true},
];

for(const cfg of boundaryCases)test('mode GET boundary: '+cfg.name,async()=>{
  const body=await call(cfg);if(cfg.status)return;
  assert.equal(body.next.allowed,cfg.allow);assert.equal(body.evidence.unresolvedOrders,cfg.count);assert.equal(body.evidence.criticalMismatches,cfg.critical);
  if(cfg.error)assert.equal(body.reconcileError,cfg.error);
  if(!cfg.doneThrow){assert.equal(body.evidence.completedTrades,10);assert.equal(body.evidence.daysInMode,10);}
});
for(const cfg of contractCases)test('mode GET sample/key: '+cfg.name,async()=>{
  const body=await call(cfg);assert.equal(body.next.allowed,cfg.allowed);
  const reasons=body.next.reasons.join(' / ');
  if(cfg.unknown){assert(reasons.includes(cfg.unknown),reasons);assert(reasons.includes('확인하지 못'),reasons);}
  if(cfg.known)assert(reasons.includes(cfg.known),reasons);
});
