import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';

const require=createRequire(import.meta.url),ts=require('typescript');
const root=resolve(import.meta.dirname,'..');
const id='a0000000-0000-4000-8000-00000000000a';
const key='b0000000-0000-4000-8000-00000000000b';
const uid='30000000-0000-4000-8000-000000000001';
function fixture(options={}) {
  const reports=[{id,user_id:uid,ref:1,title:'문의',status:options.closed?'CLOSED':'RECEIVED'}],comments=[];
  const calls=[];let lose=options.loseReply;
  const sb={auth:{getUser:async token=>({data:{user:token==='valid'?{id:uid}:null},error:null})},from(table){
    calls.push(table);let payload,filters=[],orderBy=null,limit=Infinity;
    const rows=()=>table==='profiles'?[{id:uid,role:options.role??'admin'}]:table==='feedback_reports'?reports:comments;
    const matches=r=>filters.every(([k,v])=>['id','report_id','user_id'].includes(k)&&typeof r[k]==='string'&&typeof v==='string'?r[k].toLowerCase()===v.toLowerCase():r[k]===v);
    const read=()=>rows().filter(matches).slice().sort((a,b)=>orderBy?(orderBy.ascending?1:-1)*String(a[orderBy.key]).localeCompare(String(b[orderBy.key])):0).slice(0,limit);
    const query={select(){return query},eq(k,v){filters.push([k,v]);return query},order(k,v){orderBy={key:k,...v};return query},limit(n){limit=n;return query},
      insert(v){payload=v;return query},update(v){payload={update:v};return query},
      async single(){return this.maybeSingle()},async maybeSingle(){
        if(options.failRead&&payload===undefined&&table!=='profiles')return {data:null,error:{message:'fixture read failed'}};
        if(payload?.update){for(const r of read())Object.assign(r,payload.update);return {data:null,error:null}}
        if(payload){
          if(comments.some(r=>r.id.toLowerCase()===String(payload.id).toLowerCase()))return {data:null,error:{code:'23505'}};
          const row={id:payload.id??crypto.randomUUID(),created_at:new Date().toISOString(),...payload};for(const k of ['id','report_id','user_id'])if(typeof row[k]==='string')row[k]=row[k].toLowerCase();comments.push(row);
          if(lose){lose=false;return {data:null,error:{message:'reply lost after commit'}}}
          return {data:{...row},error:null};
        }
        return {data:read()[0]??null,error:null};
      },then(a,b){return Promise.resolve(options.failRead&&table!=='profiles'?{data:null,error:{message:'fixture unreadable'}}:{data:read(),error:null}).then(a,b)}
    };return query;
  }};
  const cache=new Map();
  function load(file){
    if(cache.has(file))return cache.get(file).exports;
    const module={exports:{}};cache.set(file,module);
    const text=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
    const local=name=>{
      if(['@/lib/supabase/server','@/lib/supabase/admin'].includes(name))return {getSupabaseAdmin:()=>sb,resolveUserId:async auth=>auth==='Bearer valid'?uid:null};
      if(name==='next/server')return {NextResponse:{json:(body,init)=>Response.json(body,init)}};
      if(name.startsWith('@/'))return load(resolve(root,'src',name.slice(2))+'.ts');
      if(name.startsWith('.'))return load(resolve(dirname(file),name)+'.ts');
      return require(name);
    };
    new Function('require','exports','module',text)(local,module.exports,module);return module.exports;
  }
  const list=load(resolve(root,'src/app/api/admin/feedback/route.ts'));
  const detail=load(resolve(root,'src/app/api/admin/feedback/[id]/route.ts'));
  const user=load(resolve(root,'src/app/api/feedback/reports/[id]/route.ts'));
  const req=(body,auth='Bearer valid')=>({headers:new Headers(auth?{authorization:auth}:{}),json:async()=>body});
  const post=(body={requestId:key,body:'지원팀 답변'},auth)=>detail.POST(req(body,auth),{params:{id}});
  return {reports,comments,calls,list,detail,user,req,post};
}

test('실제 관리자 guard: 무인증·잘못된 JWT·일반 사용자·알 수 없는 역할은 읽기/쓰기 모두403',async()=>{
  for(const spec of [{auth:null},{auth:'Bearer invalid'},{role:'user'},{role:'unrecognized'}]){
    const f=fixture(spec),auth='auth' in spec?spec.auth:'Bearer valid';
    assert.equal((await f.list.GET(f.req(null,auth))).status,403);
    assert.equal((await f.post(undefined,auth)).status,403);
    assert.ok(!f.calls.some(x=>x.startsWith('feedback_')));assert.equal(f.comments.length,0);
  }
});
test('admin/developer/super_admin은 최근 목록을 실제로 읽는다',async()=>{
  for(const role of ['admin','developer','super_admin']){
    const f=fixture({role}),r=await f.list.GET(f.req());assert.equal(r.status,200);
    const d=await r.json();assert.equal(d.tickets.length,1);assert.equal(d.limit,50);
  }
});
test('읽기 실패는 빈 목록·없는 문의로 꾸미지 않는다',async()=>{
  const f=fixture({failRead:true});
  assert.equal((await f.list.GET(f.req())).status,503);
  assert.equal((await f.detail.GET(f.req(),{params:{id}})).status,503);
  assert.equal((await f.post()).status,503);assert.equal(f.comments.length,0);
});
test('공개 답변은 가림 정본을 거쳐 STAFF/공개로 한 번 저장한다',async()=>{
  const f=fixture(),r=await f.post({requestId:key,body:'문의 답변입니다. contact@fixture.invalid'});
  assert.equal(r.status,201);assert.equal(f.comments.length,1);
  assert.equal(f.comments[0].author,'STAFF');assert.equal(f.comments[0].internal,false);
  assert.ok(!f.comments[0].body.includes('contact@fixture.invalid'));assert.ok(f.comments[0].redactions.length);
  assert.equal(f.reports[0].status,'RECEIVED','답변을 보냈다고 해결 완료로 만들지 않는다');
});
test('형식 오류·빈 답변·내부메모/작성자 위조는 저장 전에 거절한다',async()=>{
  const f=fixture();for(const body of [null,{requestId:'bad',body:'x'},{requestId:key,body:'  '},{requestId:key,body:'x',internal:true},{requestId:key,body:'x',author:'USER'}])assert.equal((await f.post(body)).status,400);
  assert.equal(f.comments.length,0);
});
test('같은 전송 번호 재시도는 한 줄이고 내용/문의 불일치는409',async()=>{
  const f=fixture();assert.equal((await f.post()).status,201);const r=await f.post();
  assert.equal(r.status,200);assert.equal((await r.json()).replayed,true);assert.equal(f.comments.length,1);
  assert.equal((await f.post({requestId:key,body:'다른 답변'})).status,409);
  f.comments[0].report_id='40000000-0000-4000-8000-000000000001';assert.equal((await f.post()).status,409);
});
test('저장 뒤 응답 유실은503이고 같은 번호로 조회·복구해 중복0',async()=>{
  const f=fixture({loseReply:true});assert.equal((await f.post()).status,503);assert.equal(f.comments.length,1);
  const r=await f.post();assert.equal(r.status,200);assert.equal((await r.json()).replayed,true);assert.equal(f.comments.length,1);
});
test('동시에 같은 번호를 보내도 한 번만 저장한다',async()=>{
  const f=fixture();const replies=await Promise.all(Array.from({length:8},()=>f.post()));
  assert.ok(replies.every(r=>[200,201].includes(r.status)));assert.equal(f.comments.length,1);
});
test('종료된 문의 새 답변은409, 이미 저장한 답변 재확인은200',async()=>{
  const f=fixture({closed:true});assert.equal((await f.post()).status,409);assert.equal(f.comments.length,0);
  f.reports[0].status='RECEIVED';await f.post();f.reports[0].status='CLOSED';assert.equal((await f.post()).status,200);
});
test('지원팀 상세에도 내부 메모를 섞지 않는다',async()=>{
  const f=fixture();await f.post();f.comments.push({id:'c0000000-0000-4000-8000-00000000000c',report_id:id,author:'STAFF',internal:true,body:'PRIVATE',created_at:'2026-01-01'});
  const r=await f.detail.GET(f.req(),{params:{id}});assert.equal(r.status,200);
  const d=await r.json();assert.equal(d.messages.length,1);assert.ok(d.messages.every(m=>m.body!=='PRIVATE'));
});
test('기존 사용자 후속 답장 API와 같은 문의·메시지 장부를 쓴다',async()=>{
  const f=fixture();await f.post();const r=await f.user.POST(f.req({body:'사용자 후속 문의'}),{params:{id}});
  assert.equal(r.status,201);assert.equal(f.comments.length,2);assert.equal(f.comments[1].author,'USER');assert.equal(f.reports.length,1);
});

test('PostgreSQL UUID 표준화: 허용한 대문자 UUID도 같은 전송을 재확인한다',async()=>{
  const f=fixture(),input={requestId:key.toUpperCase(),body:'UUID reply'},params={id:id.toUpperCase()};
  assert.equal((await f.detail.POST(f.req(input),{params})).status,201);
  const retry=await f.detail.POST(f.req(input),{params});assert.equal(retry.status,200);
  assert.equal((await retry.json()).replayed,true);assert.equal(f.comments.length,1);assert.equal(f.comments[0].id,key);
});

// ── 긴 대화에서 사용자가 보는 창과 지원팀이 보는 창이 같아야 한다 ──
// 사용자 경로는 오래된 200건을 읽었고 지원팀 경로는 최근 200건을 읽었다.
// 200건을 넘으면 사용자는 새 답장(지원팀 답장 포함)을 영영 보지 못했다.
test('200건을 넘는 대화에서 사용자도 최신 답장을 본다 — 지원팀 상세와 같은 창',async()=>{
  const f=fixture();
  for(let i=0;i<250;i++){
    f.comments.push({id:`m-${String(i).padStart(3,'0')}`,report_id:id,author:i%2?'STAFF':'USER',internal:false,
      body:`줄 ${i}`,created_at:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString()});
  }
  const u=await (await f.user.GET(f.req(),{params:{id}})).json();
  const s=await (await f.detail.GET(f.req(),{params:{id}})).json();
  assert.equal(u.ok,true);
  assert.equal(u.messages.at(-1).body,'줄 249','가장 최근 답장이 보여야 한다');
  assert.deepEqual(u.messages.map(m=>m.id),s.messages.map(m=>m.id),'사용자와 지원팀이 같은 대화 창을 본다');
  const times=u.messages.map(m=>m.created_at);
  assert.deepEqual(times,[...times].sort(),'시간 순서로 그린다');
});
