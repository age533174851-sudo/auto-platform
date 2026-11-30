import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const workflow=readFileSync(join(root,'.github/workflows/auto-merge.yml'),'utf8');
// Execute the actual workflow body, not a second implementation of selection.
const block=workflow.match(/id: scope\n[\s\S]*?node --input-type=module <<'NODE'\n([\s\S]*?)\n          NODE/);
assert.ok(block,'workflow PR scope execution is missing');
const code=block[1].replace(/^ {10}/gm,'');
function scopeProbe(event, response={status:200,rows:[]}) {
  const dir=mkdtempSync(join(tmpdir(),'merge-wake-'));
  try {
    const input=join(dir,'event.json'),output=join(dir,'output');writeFileSync(input,JSON.stringify(event));
    const stub=join(dir,'fetch.mjs'),calls=join(dir,'calls.json'),reply=join(dir,'reply.json');
    writeFileSync(reply,JSON.stringify(response));
    writeFileSync(stub,`
      import {readFileSync,writeFileSync} from 'node:fs';
      const calls=[],reply=JSON.parse(readFileSync(process.env.FIXTURE_REPLY,'utf8'));
      process.on('exit',()=>writeFileSync(process.env.FIXTURE_CALLS,JSON.stringify(calls)));
      globalThis.fetch=async(raw,init={})=>{
        const u=new URL(raw),method=init.method??'GET';calls.push({url:u.href,method});
        if(method!=='GET'||u.origin!=='https://api.github.com'
          ||!/^\\/repos\\/fixture\\/repo\\/commits\\/[a-f0-9]{40}\\/pulls$/.test(u.pathname))
          throw Error('fixture forbids unrelated requests and all writes');
        if(reply.status===0)throw Error('fixture transport unavailable');
        return new Response(JSON.stringify(reply.rows),{status:reply.status});
      };`);
    execFileSync(process.execPath,['--import',pathToFileURL(stub).href,'--input-type=module','-e',code],{
      cwd:root,stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,
        GITHUB_EVENT_PATH:input,GITHUB_OUTPUT:output,GITHUB_REPOSITORY:'fixture/repo',
        GITHUB_TOKEN:'fixture-no-authority',FIXTURE_CALLS:calls,FIXTURE_REPLY:reply}});
    return {pr:readFileSync(output,'utf8').trim().replace(/^pr=/,''),calls:JSON.parse(readFileSync(calls,'utf8'))};
  } finally {rmSync(dir,{recursive:true,force:true});}
}
const scope=(event,response)=>scopeProbe(event,response).pr;
const sha='a'.repeat(40),single={status:200,rows:[{number:70,state:'open'}]};
test('known PR events reuse the existing runner input without scanning unrelated PR gates',()=>{
  assert.match(workflow,/PR_NUMBER:\s*\$\{\{ steps\.scope\.outputs\.pr \}\}/);
  for(const event of [
    {pull_request:{number:70}}, {inputs:{pr:'70'}},
    {check_suite:{pull_requests:[{number:70}]}},
    {workflow_run:{pull_requests:[{number:70}]}},
    {inputs:{pr:'70'},workflow_run:{pull_requests:[{number:80}]}},
  ]) assert.equal(scope(event),'70');
});
test('scheduled, missing, malformed and multi-PR association keeps the complete scan',()=>{
  for(const event of [{},{sha:'abc'}, {inputs:{pr:''}},
    {workflow_run:{pull_requests:[]}}, {check_suite:{pull_requests:[{number:70},{number:71}]}},
    {workflow_run:{pull_requests:[{number:'unreadable'}]}},
  ]) assert.equal(scope(event),'');
});
test('invalid explicit input fails rather than emitting an empty successful selection',()=>{
  for(const pr of ['invalid','0','1.5']) assert.throws(()=>scope({inputs:{pr}}),/유효한 PR 번호/);
});

for(const [name,event] of [['status',{sha}],
  ['empty workflow association',{workflow_run:{head_sha:sha,pull_requests:[]}}],
  ['empty check-suite association',{check_suite:{head_sha:sha,pull_requests:[]}}]])
test('SHA wake resolves exactly one open PR before selecting: '+name,()=>{
 const r=scopeProbe(event,single);assert.equal(r.pr,'70');assert.equal(r.calls.length,1);
 assert.equal(r.calls[0].method,'GET');assert.ok(r.calls[0].url.endsWith('/'+sha+'/pulls?per_page=100'));
});
test('closed associations do not make one confirmed open PR ambiguous',()=>{
 assert.equal(scope({sha},{status:200,rows:[{number:69,state:'closed'},...single.rows]}),'70');
});
test('explicit and already-linked PRs keep precedence without an association request',()=>{
 for(const event of [{inputs:{pr:'70'},sha},{pull_request:{number:70},sha},
   {sha,check_suite:{pull_requests:[{number:70}]}}]){
  const r=scopeProbe(event,{status:200,rows:[{number:80,state:'open'}]});
  assert.equal(r.pr,'70');assert.equal(r.calls.length,0);
 }
});
test('multiple linked PRs do not narrow even when a SHA lookup could select one',()=>{
 const r=scopeProbe({sha,check_suite:{pull_requests:[{number:70},{number:71}]}},single);
 assert.equal(r.pr,'');assert.equal(r.calls.length,0);
});
for(const [name,response] of [['unavailable',{status:403,rows:{message:'limited'}}],
 ['transport',{status:0,rows:null}],['unreadable',{status:200,rows:null}],
 ['none open',{status:200,rows:[{number:70,state:'closed'}]}],
 ['multiple open',{status:200,rows:[...single.rows,{number:71,state:'open'}]}],
 ['unknown row',{status:200,rows:[...single.rows,{number:71,state:'unreadable'}]}],
 ['unknown number',{status:200,rows:[...single.rows,{number:'71',state:'closed'}]}],
 ['duplicate row',{status:200,rows:[...single.rows,...single.rows]}],
 ['full page',{status:200,rows:Array.from({length:100},(_,i)=>({number:i+1,state:i===69?'open':'closed'}))}]])
test('unconfirmed SHA association preserves the complete scan: '+name,()=>{
 const r=scopeProbe({sha},response);assert.equal(r.pr,'');assert.equal(r.calls.length,1);
 assert.ok(r.calls.every(c=>c.method==='GET'));
});

function runActualRunner(pr) {
  const dir=mkdtempSync(join(tmpdir(),'merge-runner-http-'));
  try {
    const stub=join(dir,'fetch.mjs'),counts=join(dir,'calls.json');
    writeFileSync(stub,`
      import {writeFileSync} from 'node:fs';
      const calls=[];
      process.on('exit',()=>writeFileSync(process.env.FIXTURE_CALLS,JSON.stringify(calls)));
      globalThis.fetch=async(raw,init={})=>{
        const u=new URL(raw),method=init.method??'GET';calls.push({path:u.pathname,method});
        if(method!=='GET')throw Error('fixture forbids all writes');
        let body;
        if(u.pathname==='/repos/fixture/repo/pulls'){
          const page=Number(u.searchParams.get('page'));
          const all=Array.from({length:180},(_,i)=>({number:i+1,head:{sha:(i+1).toString(16).padStart(40,'0')},labels:[]}));
          body=all.slice((page-1)*100,page*100);
        }else if(u.pathname.endsWith('/check-runs')){
          body={total_count:1,check_runs:[{id:1,name:'auto-merge-gate',status:'completed',conclusion:'success'}]};
        }else throw Error('unexpected fixture endpoint');
        return new Response(JSON.stringify(body),{status:200});
      };`);
    execFileSync(process.execPath,['--import',pathToFileURL(stub).href,'scripts/auto-merge.mjs'],{
      cwd:root,stdio:['ignore','pipe','pipe'],timeout:60000,
      env:{PATH:process.env.PATH,GITHUB_TOKEN:'fixture-no-authority',GITHUB_REPOSITORY:'fixture/repo',PR_NUMBER:pr,FIXTURE_CALLS:counts},
    });
    return JSON.parse(readFileSync(counts,'utf8'));
  } finally {rmSync(dir,{recursive:true,force:true});}
}
test('actual runner reduces 182 fixture reads to 3 and preserves all-PR safety net; writes stay zero',()=>{
  const all=runActualRunner(scope({}));
  const one=runActualRunner(scope({workflow_run:{pull_requests:[{number:70}]}}));
  assert.equal(all.length,182);assert.equal(one.length,3);
  assert.equal(all.filter(x=>x.path.endsWith('/check-runs')).length,180);
  assert.equal(one.filter(x=>x.path.endsWith('/check-runs')).length,1);
  assert.ok([...all,...one].every(x=>x.method==='GET'));
});
test('actual SHA wake plus runner uses 4 reads instead of 182, without writes',()=>{
 const resolved=scopeProbe({sha},single),calls=runActualRunner(resolved.pr);
 assert.equal(resolved.pr,'70');assert.equal(resolved.calls.length+calls.length,4);
 assert.equal(calls.filter(c=>c.path.endsWith('/check-runs')).length,1);
 assert.ok([...resolved.calls,...calls].every(c=>c.method==='GET'));
});
