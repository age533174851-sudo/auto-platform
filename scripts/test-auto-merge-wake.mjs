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
function scope(event) {
  const dir=mkdtempSync(join(tmpdir(),'merge-wake-'));
  try {
    const input=join(dir,'event.json'),output=join(dir,'output');writeFileSync(input,JSON.stringify(event));
    execFileSync(process.execPath,['--input-type=module','-e',code],{cwd:root,stdio:['ignore','pipe','pipe'],
      env:{PATH:process.env.PATH,GITHUB_EVENT_PATH:input,GITHUB_OUTPUT:output}});
    return readFileSync(output,'utf8').trim().replace(/^pr=/,'');
  } finally {rmSync(dir,{recursive:true,force:true});}
}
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
