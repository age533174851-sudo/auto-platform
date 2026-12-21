import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {preparePaperHalfMigration} from './lib/paper-half-policy-replay.mjs';
const dir=resolve(import.meta.dirname,'../supabase/migrations');
const name='20261130123620_paper_half_spot_execution.sql';
const sql=readFileSync(resolve(dir,name),'utf8');
test('execution copy preserves immutable source and PL/pgSQL dollar quoting',()=>{
 const p=preparePaperHalfMigration({name,sql},dir);
 try{
  assert.equal(p.policyReplay,true);assert.notEqual(p.path,resolve(dir,name));
  assert.equal(statSync(p.path).mode&0o777,0o600);
  const copy=readFileSync(p.path,'utf8');
  assert.match(copy,/DO \$\$\nBEGIN/);assert.match(copy,/END \$\$;/);
  const functions=sql.indexOf('CREATE OR REPLACE FUNCTION');
  assert.equal(copy.slice(copy.indexOf('CREATE OR REPLACE FUNCTION')),sql.slice(functions));
  assert.equal(readFileSync(resolve(dir,name),'utf8'),sql);
  assert.equal(createHash('sha256').update(sql).digest('hex'),
   'a5091b7f962149ca9032426a09a33c556747984429ef8895e55cb766700c75b3');
 }finally{p.cleanup();}
 assert.equal(existsSync(p.path),false);p.cleanup();
});
for(const [label,file] of [
 ['different name',{name:'20261130123621_other.sql',sql}],
 ['different source',{name,sql:sql+'\n-- changed'}],
])test('ordinary execution path is retained for '+label,()=>{
 const p=preparePaperHalfMigration(file,dir);
 assert.equal(p.policyReplay,false);assert.equal(p.path,resolve(dir,file.name));p.cleanup();
});
