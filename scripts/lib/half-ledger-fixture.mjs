import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,readdirSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {createHmac} from 'node:crypto';
import {pgTarget,createScratchDb,dropScratchDb,psql} from '../ten-slot-pg.mjs';
const require=createRequire(import.meta.url),ts=require('typescript');
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:f}).outputText,f);
const {readHalfSpotLedger}=require('../../src/lib/engine/paperHalfSpotLedger.ts');
const {createClient}=require('@supabase/supabase-js');
const target=pgTarget();
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..'),files=readdirSync(resolve(root,'supabase/migrations'));
const migrations=[10,25,33,71,72,74,75,81,82,83,84,85,86,87,88].map(i=>resolve(root,'supabase/migrations',files.find(n=>n.startsWith(String(i).padStart(3,'0')+'_'))));
for(const suffix of ['_paper_close_snapshot.sql','_paper_half_spot_execution.sql'])migrations.push(resolve(root,'supabase/migrations',files.find(n=>n.endsWith(suffix))));
export const HALF_LEDGER_USER='ac000000-0000-0000-0000-000000000029';
export async function createHalfLedgerFixture({userId=HALF_LEDGER_USER}={}){
 const uid=userId;
 const db=createScratchDb(target,'half_ledger',migrations),q=s=>psql(target,db,s),dir=mkdtempSync(resolve(tmpdir(),'half-ledger-http-'));
 let child;const cleanup=async()=>{if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(r=>child.once('close',r));}dropScratchDb(target,db);rmSync(dir,{recursive:true,force:true});};
 try{
  q('GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role');
  const server=createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
  const url=new URL(target.url);url.pathname='/'+db;const secret='local-synthetic-ledger-jwt-secret-at-least-32-characters';
  const config=resolve(dir,'postgrest.conf');writeFileSync(config,`db-uri = "${url}"\ndb-schemas = "public"\ndb-anon-role = "anon"\njwt-secret = "${secret}"\nserver-host = "127.0.0.1"\nserver-port = ${port}\n`);
  let log='';child=spawn(process.env.PAPER_AUTO_POSTGREST_BIN,[config],{stdio:['ignore','pipe','pipe']});child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
  let ready=false;for(let i=0;i<100;i++){try{if((await fetch(`http://127.0.0.1:${port}/`)).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,50));}assert.ok(ready,log.slice(-1500));
  const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),unsigned=b64({alg:'HS256',typ:'JWT'})+'.'+b64({role:'service_role',exp:Math.floor(Date.now()/1000)+600}),jwt=unsigned+'.'+createHmac('sha256',secret).update(unsigned).digest('base64url');
  const restFetch=(url,init)=>{const u=new URL(url);u.pathname=u.pathname.replace(/^\/rest\/v1/,'');return fetch(u,init);};
  const reads=[],clientOptions={auth:{persistSession:false,autoRefreshToken:false},global:{fetch:restFetch}};
  const sb=createClient(`http://127.0.0.1:${port}`,jwt,clientOptions);
  const readClient=createClient(`http://127.0.0.1:${port}`,jwt,{...clientOptions,global:{fetch:async(url,init)=>{reads.push({method:init?.method??'GET',url:String(url)});const response=await restFetch(url,init);if(!response.ok)console.log('local fixture read HTTP failure',response.status,await response.clone().text());return response;}}});
  function open(user=uid,n=0){const a=q(`INSERT INTO paper_accounts(user_id,is_default,balance,initial_balance,started_at) VALUES('${user}',false,20000,20000,clock_timestamp()) RETURNING id`)[0];
   const o=JSON.parse(q(`SELECT paper_half_spot_open('${user}','${a}','entry-${n}','BTCUSDT',10,100,90,clock_timestamp()-interval '1 second')`)[0]);assert.equal(o.code,'OPENED');return {account:a,id:o.positionId,user};}
  const step=(f,action,quantity='NULL',receipt='NULL')=>q(`SELECT paper_half_spot_step('${f.user}','${f.account}','${f.id}','${action}',110,clock_timestamp(),${quantity},${receipt==='NULL'?receipt:"'"+receipt+"'"})`);
  const read=async(user=uid,page)=>{reads.length=0;const r=await readHalfSpotLedger(readClient,user,page);assert.ok(reads.every(r=>r.method==='GET'),'ledger must never issue POST/PATCH/RPC');return r;};
  return{db,q,sb,readClient,read,reads,open,step,cleanup,restPort:port,serviceToken:jwt};
 }catch(e){await cleanup();throw e;}
}
