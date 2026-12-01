import { PAPER_HALF_SPOT_V1 } from './paperHalfSpot';

export interface HalfSpotLedgerRow {
  id:string; accountId:string; symbol:string; state:string; reason:string;
  target:string; filled:string; remaining:string; stop:string;
  partialPnl:string; partialFees:string; closedPnl:string|null;
}
export type HalfSpotLedgerFilter = 'all' | 'open';
export interface HalfSpotLedger { at:string; rows:HalfSpotLedgerRow[]; hasMore:boolean; nextCursor:string|null; }
type PlanCursor = { at:string; id:string };
const PAGE_SIZE=50, LOT_BATCH=200;
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
// Keep PostgreSQL's full timestamp precision in the cursor; Date round-tripping would truncate it.
const entryTime=(v:unknown):v is string=>typeof v==='string'&&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(v)&&Number.isFinite(Date.parse(v));
function encodeCursor(c:PlanCursor,filter:HalfSpotLedgerFilter){
  return Buffer.from(JSON.stringify([filter,c.at,c.id])).toString('base64url');
}
const badPage=()=>({ok:false as const,code:'INVALID_PAGE' as const,message:'실행 장부 페이지 또는 필터가 올바르지 않습니다.'});
export function parseHalfSpotLedgerPage(filter:string|null,cursor:string|null) {
  if(filter!==null&&filter!=='all'&&filter!=='open')return badPage();
  const mode:HalfSpotLedgerFilter=filter==='open'?'open':'all';
  if(cursor===null)return {ok:true as const,filter:mode,cursor:null};
  if(!/^[A-Za-z0-9_-]{1,220}$/.test(cursor))return badPage();
  try{
    const decoded=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));
    if(!Array.isArray(decoded)||decoded.length!==3||decoded[0]!==mode||!entryTime(decoded[1])||!uuid(decoded[2]))return badPage();
    const key={at:decoded[1],id:decoded[2]};
    if(encodeCursor(key,mode)!==cursor)return badPage();
    return {ok:true as const,filter:mode,cursor:key};
  }catch{return badPage();}
}
// PostgREST casts NUMERIC to TEXT. Compare recorded quantities without JS rounding.
function decimal(value:unknown):[bigint,number] {
  if(typeof value!=='string'||! /^-?\d{1,80}(?:\.\d{1,80})?$/.test(value))throw Error('numeric text required');
  return [BigInt(value.replace('.','')),value.split('.')[1]?.length??0];
}
function pair(a:string,b:string){const [x,s]=decimal(a),[y,t]=decimal(b),k=Math.max(s,t);return [x*BigInt("1"+"0".repeat(k-s)),y*BigInt("1"+"0".repeat(k-t)),k] as const;}
function compare(a:string,b:string){const [x,y]=pair(a,b);return x<y?-1:x>y?1:0;}
function add(a:string,b:string){const [x,y,k]=pair(a,b),n=x+y,sign=n<BigInt(0)?'-':'',v=(n<BigInt(0)?-n:n).toString().padStart(k+1,'0');return sign+(k?v.slice(0,-k)+'.'+v.slice(-k):v);}
const denied=()=>({ok:false as const,code:'DATA_REQUIRED' as const,
  message:'실행 장부를 확인하지 못했습니다. 저장된 포지션이 없다는 뜻은 아닙니다.'});

// The lot PK is (sell_id,position_id). Keyset pages avoid offset shifts and never
// sum a truncated receipt set. Keep each read constrained to its owning account.
type ReceiptTotals = {quantity:string;pnl:string;fees:string};
const emptyTotals=():ReceiptTotals=>({quantity:'0',pnl:'0',fees:'0'});
async function readLots(sb:any,userId:string,accountId:string,ids:string[]){
  const receipts=new Map<string,ReceiptTotals>();
  const allowed=new Set(ids);
  let previousKey:string|null=null;
  let after:{sell:string;position:string}|null=null;
  for(;;){
    let q=sb.from('paper_sell_event_lots').select('sell_id,position_id,taken_quantity::text,lot_realized_pnl::text,lot_exit_fee::text,allocated_entry_fee_basis::text,paper_sell_events!inner(user_id,paper_account_id,client_sell_id)')
      .in('position_id',ids).eq('paper_sell_events.user_id',userId).eq('paper_sell_events.paper_account_id',accountId)
      .order('sell_id',{ascending:true}).order('position_id',{ascending:true});
    if(after)q=q.or(`sell_id.gt.${after.sell},and(sell_id.eq.${after.sell},position_id.gt.${after.position})`);
    const batch=await q.limit(LOT_BATCH);
    if(batch.error||!Array.isArray(batch.data)||batch.data.length>LOT_BATCH)throw Error('lot page required');
    for(const l of batch.data){
      const e=l.paper_sell_events,key=l.sell_id+':'+l.position_id;
      if((previousKey!==null&&key<=previousKey)||!allowed.has(l.position_id)||!e||e.user_id!==userId||e.paper_account_id!==accountId
        ||typeof e.client_sell_id!=='string'||!e.client_sell_id.startsWith('half:'+l.position_id+':')
        ||compare(l.taken_quantity,'0')<=0||compare(l.lot_exit_fee,'0')<0
        ||compare(l.allocated_entry_fee_basis,'0')<0)throw Error('receipt required');
      previousKey=key;
      const total=receipts.get(l.position_id)??emptyTotals();
      total.quantity=add(total.quantity,l.taken_quantity);
      total.pnl=add(total.pnl,l.lot_realized_pnl);
      total.fees=add(total.fees,add(l.lot_exit_fee,l.allocated_entry_fee_basis));
      receipts.set(l.position_id,total);
    }
    if(batch.data.length<LOT_BATCH)return receipts;
    const last=batch.data[batch.data.length-1];
    if(!uuid(last.sell_id)||!uuid(last.position_id))throw Error('invalid lot cursor');
    after={sell:last.sell_id,position:last.position_id};
  }
}

/** Read only. Never evaluates a strategy, creates an account or calls a money RPC. */
export async function readHalfSpotLedger(sb:any,userId:string,{filter='all',cursor=null}:{filter?:HalfSpotLedgerFilter;cursor?:PlanCursor|null}={}) {
  try {
    const embed=filter==='open'?',position:paper_positions!paper_half_spot_plans_position_id_fkey!inner(status,user_id)':'';
    let planQuery=sb.from('paper_half_spot_plans').select('position_id,user_id,paper_account_id,policy,target::text,filled::text,entry_at,stop_updated,protected_stop::text'+embed)
      .eq('user_id',userId).order('entry_at',{ascending:false}).order('position_id',{ascending:false});
    if(filter==='open')planQuery=planQuery.eq('position.status','open').eq('position.user_id',userId);
    if(cursor){
      if(!entryTime(cursor.at)||!uuid(cursor.id))return denied();
      planQuery=planQuery.or(`entry_at.lt.${cursor.at},and(entry_at.eq.${cursor.at},position_id.lt.${cursor.id})`);
    }
    const plans=await planQuery.limit(PAGE_SIZE+1);
    if(plans.error||!Array.isArray(plans.data)||plans.data.length>PAGE_SIZE+1)return denied();
    const selected=plans.data.slice(0,PAGE_SIZE);
    const last=selected.at(-1);
    let nextCursor:string|null=null;
    if(plans.data.length>PAGE_SIZE){
      if(!last||!entryTime(last.entry_at)||!uuid(last.position_id))return denied();
      nextCursor=encodeCursor({at:last.entry_at,id:last.position_id},filter);
    }
    const page=(rows:HalfSpotLedgerRow[]):HalfSpotLedger=>({at:new Date().toISOString(),rows,hasMore:nextCursor!==null,nextCursor});
    if(!selected.length)return {ok:true as const,ledger:page([])};
    const ids=selected.map((p:any)=>p.position_id),accounts=[...new Set<string>(selected.map((p:any)=>p.paper_account_id))];
    if(new Set(ids).size!==ids.length)return denied();
    const groups=new Map(accounts.map(accountId=>[accountId,selected.filter((p:any)=>p.paper_account_id===accountId).map((p:any)=>p.position_id) as string[]]));
    const [owned,positionReads]=await Promise.all([
      sb.from('paper_accounts').select('id,user_id,is_default').eq('user_id',userId).in('id',accounts),
      Promise.all(accounts.map(accountId=>sb.from('paper_positions').select('id,user_id,paper_account_id,strategy_id,market,side,leverage::text,status,symbol,quantity::text,open_quantity::text,stop_loss::text,realized_pnl::text')
        .eq('user_id',userId).eq('paper_account_id',accountId).in('id',groups.get(accountId)))),
    ]);
    if([owned,...positionReads].some(r=>r.error||!Array.isArray(r.data)))return denied();
    const accountsById=new Map<string,any>(owned.data.map((a:any)=>[a.id,a]));
    const positions=new Map<string,any>(positionReads.flatMap((r):[string,any][]=>r.data.map((p:any)=>[p.id,p])));
    if(accounts.some(id=>accountsById.get(id)?.user_id!==userId||accountsById.get(id)?.is_default!==false))return denied();
    const lotsByPosition=new Map<string,ReceiptTotals>((await Promise.all(accounts.map(id=>readLots(sb,userId,id,groups.get(id)!)))).flatMap(entries=>[...entries]));
    const rows:HalfSpotLedgerRow[]=selected.map((h:any)=>{
      const a=accountsById.get(h.paper_account_id);
      const p=positions.get(h.position_id);
      if(h.user_id!==userId||h.policy!==PAPER_HALF_SPOT_V1.id||!a||a.user_id!==userId||a.is_default!==false
        ||!p||p.user_id!==userId||p.paper_account_id!==a.id||p.strategy_id!==h.policy
        ||p.market!=='SPOT'||p.side!=='LONG'||compare(p.leverage,'1')!==0||!['open','closed'].includes(p.status)||(filter==='open'&&p.status!=='open')
        ||typeof p.symbol!=='string'||!p.symbol||typeof h.stop_updated!=='boolean')throw Error('scope required');
      if(compare(h.target,'0')<=0||compare(h.filled,'0')<0||compare(h.filled,h.target)>0
        ||compare(add(h.target,h.target),p.open_quantity)!==0||compare(add(h.filled,p.quantity),p.open_quantity)!==0
        ||compare(p.quantity,'0')<=0||compare(p.stop_loss,'0')<=0)throw Error('quantity changed');
      const {quantity,pnl,fees}=lotsByPosition.get(p.id)??emptyTotals();
      if(compare(quantity,h.filled)!==0)throw Error('fill evidence changed');
      let state='WAIT_FILL',reason='절반 수량의 체결 기록을 기다립니다. 목표 도달만으로 체결을 계산하지 않습니다.';
      if(compare(h.filled,'0')>0){state='PARTIAL';reason='일부 체결이 기록됐습니다. 절반 목표의 나머지 수량을 기다립니다.';}
      if(compare(h.filled,h.target)===0){state='HALF_FILLED';reason='절반 체결 완료 · 잔여 보호 갱신은 아직 확인되지 않았습니다.';}
      if(h.stop_updated){
        if(compare(h.filled,h.target)!==0)throw Error('half not filled');
        if(h.protected_stop==null||compare(h.protected_stop,'0')<=0||compare(p.stop_loss,h.protected_stop)<0){state='PROTECTION_CHANGED';reason='저장된 잔여 보호와 현재 손절이 다릅니다. 보호 확인이 필요합니다.';}
        else {state='PAPER_STOP_RECORDED';reason='절반 체결 뒤 비용을 반영한 잔여 PAPER 손절이 저장돼 있습니다.';}
      }
      if(p.status==='closed'){decimal(p.realized_pnl);state='CLOSED';reason='잔여 포지션의 PAPER 청산이 기록됐습니다.';}
      return {id:p.id,accountId:a.id,symbol:p.symbol,state,reason,target:h.target,filled:h.filled,
        remaining:p.status==='closed'?'0':p.quantity,stop:p.stop_loss,partialPnl:pnl,partialFees:fees,
        closedPnl:p.status==='closed'?p.realized_pnl:null};
    });
    return {ok:true as const,ledger:page(rows)};
  }catch{return denied();}
}
