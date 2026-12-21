import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// This immutable migration was committed by another deployment path before the
// product migration ledger recorded it. Pin the complete original source.
const NAME='20261130123620_paper_half_spot_execution.sql';
const HASH='a5091b7f962149ca9032426a09a33c556747984429ef8895e55cb766700c75b3';
const POLICY=`CREATE POLICY paper_half_spot_service ON public.paper_half_spot_plans
  FOR ALL TO service_role USING (true) WITH CHECK (true);`;
const GUARDED=`DO $$
BEGIN
  ${POLICY}
EXCEPTION WHEN duplicate_object THEN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname='public' AND tablename='paper_half_spot_plans'
      AND policyname='paper_half_spot_service'
      AND roles=ARRAY['service_role']::name[] AND cmd='ALL'
      AND permissive='PERMISSIVE' AND qual='true' AND with_check='true'
  ) THEN
    RAISE EXCEPTION 'PAPER_HALF_SPOT_POLICY_MISMATCH: existing policy differs';
  END IF;
END $$;`;

/** Keep the tracked SQL and its ledger checksum unchanged. Only this exact
 * source gets a temporary execution copy with a duplicate-policy guard. The
 * runner still executes, verifies and records the complete migration. */
export function preparePaperHalfMigration(file,migrationDir){
 const original={path:join(migrationDir,file.name),policyReplay:false,cleanup(){}};
 const sql=String(file.sql).replace(/\r\n/g,'\n');
 if(file.name!==NAME||createHash('sha256').update(sql).digest('hex')!==HASH)return original;
 const dir=mkdtempSync(join(tmpdir(),'paper-half-migration-'));
 const cleanup=()=>rmSync(dir,{recursive:true,force:true});
 try{
  const path=join(dir,NAME);
  writeFileSync(path,sql.replace(POLICY,()=>GUARDED),{mode:0o600});
  return{path,policyReplay:true,cleanup};
 }catch(error){cleanup();throw error;}
}
