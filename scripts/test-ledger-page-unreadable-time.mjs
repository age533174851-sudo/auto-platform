// 못 읽은 시각 한 건이 "이 구간을 다 읽었다"를 만들던 자리
// (src/lib/ledger/incomePaging.ts)
//
// 그 파일 머리말이 막으려던 고장이 바로 이것이다:
//
//   실제 1,200건 → 첫 페이지 1,000건 → covered_to = NOW
//   → **나머지 200건은 영원히 안 읽힌다** → "빠진 수수료는 전부 수익으로 보인다"
//
// 기준 SHA 5c29f5d2 에서 상한 5 · 5건 페이지로, 한 건의 시각만 바꿔 실측:
//
//   전부 읽힘    -> order ASCENDING · code ADVANCE  · complete false   (정상)
//   NaN          -> order ASCENDING · code COMPLETE · complete **true**
//   문자열 'x'   -> order ASCENDING · code COMPLETE · complete **true**
//   undefined    -> order ASCENDING · code COMPLETE · complete **true**
//   null         -> Number(null)===0 이라 1970년 시각으로 읽혀 UNORDERED (우연히 안전)
//
// 원인은 `.filter(Number.isFinite)` 다. 구멍을 빼면 길이가 limit - 1 이
// 되어 "포화가 아니다 = 다 읽었다"가 되고, `api/ledger/sync/route.ts` 가
// 그 `complete: true` 로 `covered_to` 를 전진시킨다.
//
// 왜 scripts/ 인가 — 이 모듈의 시험은 `src/lib/ledger/ingestPipeline.test.ts`
// 에 있는데 그 파일을 열린 PR #840 이 잡고 있다. `run-tests.mjs` 등록표도
// 열린 PR 92개가 함께 잡고 있다. `node --test scripts/test-*.mjs` 는
// 글롭으로 찾으므로(ci.yml 이 돌린다) 재배치 충돌을 만들지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

/** 이 모듈은 import 가 없는 leaf 다 */
function load(rel) {
  const file = resolve(root, rel);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(require, module, module.exports);
  return module.exports;
}

const { pageOrderOf, pageVerdictOf } = load('src/lib/ledger/incomePaging.ts');
const L = 5;
const verdict = times => pageVerdictOf({ times, limit: L, windowFromMs: 0 });

test('상한만큼 꽉 찬 페이지에서 한 건의 시각을 못 읽으면 "다 읽었다"가 아니다', () => {
  for (const [label, bad] of [['NaN', Number.NaN], ["문자열", 'x'],
                              ['undefined', undefined], ['null', null]]) {
    const v = verdict([100, 200, bad, 400, 500]);
    assert.equal(v.complete, false, `${label}: 다 읽었다고 적었다`);
    assert.equal(v.code, 'UNPROVEN', `${label}: ${v.code}`);
    assert.equal(v.order, 'UNKNOWN', `${label}: ${v.order}`);
    assert.equal(v.nextFromMs, null);
    assert.equal(v.provenThroughMs, null);
    assert.match(v.reason, /읽지 못/);
  }
});

test('못 읽은 건 수를 사유에 적는다', () => {
  const v = verdict([100, Number.NaN, 'x', 400, 500]);
  assert.match(v.reason, /5건 중 2건/);
});

test('전부 읽힌 포화 페이지는 예전과 같이 전진한다 (기존 동작 유지)', () => {
  const v = verdict([100, 200, 300, 400, 500]);
  assert.equal(v.order, 'ASCENDING');
  assert.equal(v.code, 'ADVANCE');
  assert.equal(v.complete, false);
  assert.equal(v.nextFromMs, 500);
  assert.equal(v.provenThroughMs, 499);
});

test('포화가 아닌 페이지는 예전과 같이 완전하다', () => {
  const v = verdict([100, 200, 300]);
  assert.equal(v.code, 'COMPLETE');
  assert.equal(v.complete, true);
});

test('pageOrderOf 는 구멍을 빼고 방향을 증명하지 않는다', () => {
  assert.equal(pageOrderOf([100, Number.NaN, 300]), 'UNKNOWN');
  assert.equal(pageOrderOf([500, 'x', 300]), 'UNKNOWN');
  assert.equal(pageOrderOf([100, null, 300]), 'UNKNOWN');
  assert.equal(pageOrderOf([100, undefined, 300]), 'UNKNOWN');
});

test('pageOrderOf 의 기존 판정은 그대로다', () => {
  assert.equal(pageOrderOf([]), 'EMPTY');
  assert.equal(pageOrderOf([5]), 'SINGLE');
  assert.equal(pageOrderOf([1, 2, 3]), 'ASCENDING');
  assert.equal(pageOrderOf([3, 2, 1]), 'DESCENDING');
  assert.equal(pageOrderOf([1, 3, 2]), 'UNORDERED');
  assert.equal(pageOrderOf([7, 7, 7]), 'SINGLE');
  assert.equal(pageOrderOf(null), 'EMPTY');
});

test('UNKNOWN 과 UNORDERED 를 구분한다', () => {
  // UNORDERED 는 "오르내리는 것을 봤다"는 증명이고,
  // UNKNOWN 은 "아무것도 증명하지 못했다"다. 화면·진단이 둘을 같게
  // 적으면 시세 경로를 봐야 하는지 거래소 정렬을 봐야 하는지 모른다.
  assert.equal(pageOrderOf([100, 300, 200]), 'UNORDERED');
  assert.equal(pageOrderOf([100, Number.NaN, 200]), 'UNKNOWN');
  assert.notEqual(verdict([100, 300, 200, 500, 400]).order, 'UNKNOWN');
});

test('상한을 못 읽으면 시각 판정보다 그것이 먼저다 (기존 동작 유지)', () => {
  const v = pageVerdictOf({ times: [1, 2], limit: 0, windowFromMs: 0 });
  assert.equal(v.code, 'UNPROVEN');
  assert.equal(pageVerdictOf({ times: [1, 2], limit: Number.NaN, windowFromMs: 0 }).complete, false);
});

// 실제 POST와 장부 모듈, 메모리 owner SDK만 실행한다. 운영 DB/거래소/환경 키는 읽지 않는다.
const NOW = Date.parse('2026-12-02T21:30:00Z');
const T = NOW - 60000;
class Clock extends Date { static now() { return NOW; } }

async function exercise(rawTimes, exchange = 'binance', overlap = false) {
  const previous = new Date(NOW - 3600000).toISOString();
  let state = {covered_from: new Date(NOW - 86400000).toISOString(), covered_to: previous};
  const events = [], venueReads = [], keys = new Set();
  const db = {from(table) {
    if (table === 'exchange_connections') return {select(columns) {
      assert.equal(columns, 'id, exchange_id, is_testnet, is_active');
      const q = {eq(k,v) {assert.ok((k === 'user_id' && v === 'fixture-user') || (k === 'is_active' && v === true));return q;},
        then(resolve) {return Promise.resolve({data:[{id:'fixture-connection',exchange_id:exchange,is_testnet:true,is_active:true}],error:null}).then(resolve);}};
      return q;
    }};
    if (table === 'ledger_ingest_state') return {
      select(columns) {assert.equal(columns,'covered_from, covered_to');const q={eq(k,v) {
        assert.equal(v, {user_id:'fixture-user',connection_id:'fixture-connection',env:'TESTNET'}[k]);return q;
      },async maybeSingle(){return {data:{...state},error:null};}};return q;},
      async upsert(row, options) {assert.equal(row.user_id,'fixture-user');assert.equal(row.connection_id,'fixture-connection');assert.equal(row.env,'TESTNET');assert.equal(options.onConflict,'user_id,connection_id,env');state={...state,...row};return {error:null};},
    };
    if (table === 'ledger_events') return {async insert(row) {
      assert.equal(row.user_id,'fixture-user');assert.equal(row.connection_id,'fixture-connection');assert.equal(row.env,'TESTNET');
      if(keys.has(row.idempotency_key))return {error:{message:'duplicate key'}};
      keys.add(row.idempotency_key);events.push(row);return {error:null};
    }};
    throw new Error('Unexpected fixture table '+table);
  }};
  const rawRows = rawTimes.map((time,index)=>({incomeType:'COMMISSION',income:'-0.1',time,symbol:'BTCUSDT',tranId:String(index)}));
  const cache = new Map();
  const stubs = {
    'next/server':{NextResponse:{json(body,options={}){return {status:options.status??200,async json(){return body;}};}}},
    '@/lib/supabase/admin':{getSupabaseAdmin:()=>db,resolveUserId:async()=> 'fixture-user'},
    '@/lib/exchanges/loadCreds':{loadFuturesCreds:async()=>({ok:true,key:'fixture-only',secret:'fixture-only',testnet:true})},
    '@/lib/exchanges/binanceFutures':{getFuturesIncome:async(key,secret,testnet,options)=>{
      assert.equal(key,'fixture-only');assert.equal(secret,'fixture-only');assert.equal(testnet,true);venueReads.push(options);
      return venueReads.length === 1 ? rawRows : overlap && venueReads.length === 2 ? [rawRows.at(-1), {...rawRows.at(-1), time:Number(rawRows.at(-1).time)+1, tranId:'tail-next'}] : [];
    }},
    '@/lib/exchanges/gateFutures':{getGateAccountBook:async(key,secret,testnet,options)=>{
      assert.equal(testnet,true);venueReads.push(options);return venueReads.length === 1 ? rawRows : [];
    }},
  };
  function load(file) {
    if(cache.has(file))return cache.get(file).exports;
    const module={exports:{}};cache.set(file,module);
    const req=(id)=>{
      if(Object.hasOwn(stubs,id))return stubs[id];
      if(id === 'crypto' || id.startsWith('node:'))return require(id);
      const target=id.startsWith('@/')?resolve(root,'src',id.slice(2)):id.startsWith('.')?resolve(dirname(file),id):null;
      if(!target)throw new Error('Unapproved module '+id);
      return load(target.endsWith('.ts')?target:target+'.ts');
    };
    const js=ts.transpileModule(readFileSync(file,'utf8'),{fileName:file,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText;
    new Function('require','module','exports','process','Date',js)(req,module,module.exports,{env:{}},Clock);
    return module.exports;
  }
  const route=load(resolve(root,'src/app/api/ledger/sync/route.ts'));
  const response=await route.POST({headers:{get:()=>null},json:async()=>({})});
  const body=await response.json();assert.equal(body.scanned,1);assert.equal(body.results[0].env,'TESTNET');
  return {status:response.status,result:body.results[0],state,events,previous,venueReads};
}

test('구조체·공백·hex·0 시각은 부분/포화 페이지에서 완전성을 증명하지 않는다', () => {
  for (const bad of [' \t', [], [200], '0xc8', true, false, 0, -1, Infinity, 8640000000000001]) {
    assert.equal(pageOrderOf([100, bad, 300]), 'UNKNOWN');
    const v=verdict([100,bad,300]);
    assert.equal(v.complete,false);assert.equal(v.nextFromMs,null);assert.equal(v.provenThroughMs,null);
  }
});

test('정상 숫자·십진/지수 시각과 빈 페이지는 기존 판정을 유지한다', () => {
  assert.equal(pageOrderOf(['100','2e2',300]),'ASCENDING');
  assert.equal(pageOrderOf([100.5,200.25,300]),'ASCENDING');
  assert.equal(verdict([]).complete,true);
  assert.equal(verdict([100,200,300]).complete,true);
});

test('실제 POST는 원시 시각이 미확인인 짧은 페이지의 covered_to를 전진시키지 않는다', async () => {
  for(const bad of [null,' \t',[],[T],'0x'+T.toString(16),true,0,undefined]) {
    const r=await exercise([T-1000,bad]);
    assert.equal(r.status,200);
    assert.equal(r.result.advanced,false);
    assert.equal(r.result.truncated,true);
    assert.equal(r.state.covered_to,r.previous);
    assert.equal(r.events.length,1,'미확인 원시 시각의 사건을 지어 적지 않는다');
    assert.match(r.state.last_error,/시각을 읽지 못/);
  }
});

test('실제 POST는 정상·빈 페이지, Gate 단위, 포화 inclusive cursor와 중복 차감을 보존한다', async () => {
  const good=await exercise([String(T-1000),T]);
  assert.equal(good.result.truncated,false);assert.equal(good.result.advanced,true);assert.equal(good.events.length,2);
  assert.equal(good.state.covered_to,new Date(NOW).toISOString());
  const empty=await exercise([]);assert.equal(empty.result.advanced,true);assert.equal(empty.events.length,0);
  const gate=await exercise([T-1000,T],'gate');assert.equal(gate.result.truncated,false);assert.equal(gate.events.length,2);
  assert.equal(gate.venueReads[0].fromSec,Math.floor((NOW-3600000-600000)/1000));
  const full=await exercise(Array.from({length:1000},(_,i)=>T-2000+i),'binance',true);
  assert.equal(full.venueReads.length,2);assert.equal(full.venueReads[1].startTime,T-1001);
  assert.equal(full.result.truncated,false);assert.equal(full.events.length,1001);assert.equal(full.result.duplicate,1);
});
