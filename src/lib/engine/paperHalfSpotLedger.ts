import { PAPER_HALF_SPOT_V1 } from './paperHalfSpot';

export interface HalfSpotLedgerRow {
  id:string; accountId:string; symbol:string; state:string; reason:string;
  target:string; filled:string; remaining:string; stop:string;
  partialPnl:string; partialFees:string; closedPnl:string|null;
}
export interface HalfSpotLedger { at:string; rows:HalfSpotLedgerRow[]; hasMore:boolean; }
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

/** Read only. Never evaluates a strategy, creates an account or calls a money RPC. */
export async function readHalfSpotLedger(sb:any,userId:string) {
  try {
    const plans=await sb.from('paper_half_spot_plans').select('position_id,user_id,paper_account_id,policy,target::text,filled::text,entry_at,stop_updated,protected_stop::text')
      .eq('user_id',userId).order('entry_at',{ascending:false}).limit(51);
    if(plans.error||!Array.isArray(plans.data))return denied();
    const selected=plans.data.slice(0,50);
    if(!selected.length)return {ok:true as const,ledger:{at:new Date().toISOString(),rows:[],hasMore:false} as HalfSpotLedger};
    const ids=selected.map((p:any)=>p.position_id),accounts=[...new Set(selected.map((p:any)=>p.paper_account_id))];
    if(new Set(ids).size!==ids.length)return denied();
    const [owned,positionReads,lots]=await Promise.all([
      sb.from('paper_accounts').select('id,user_id,is_default').eq('user_id',userId).in('id',accounts),
      // Each position read names one account; history within that account stays batched.
      Promise.all(accounts.map(accountId=>sb.from('paper_positions').select('id,user_id,paper_account_id,strategy_id,market,side,leverage::text,status,symbol,quantity::text,open_quantity::text,stop_loss::text,realized_pnl::text')
        .eq('user_id',userId).eq('paper_account_id',accountId)
        .in('id',selected.filter((h:any)=>h.paper_account_id===accountId).map((h:any)=>h.position_id)))),
      sb.from('paper_sell_event_lots').select('sell_id,position_id,taken_quantity::text,lot_realized_pnl::text,lot_exit_fee::text,allocated_entry_fee_basis::text,paper_sell_events!inner(user_id,paper_account_id,client_sell_id)')
        .in('position_id',ids).eq('paper_sell_events.user_id',userId).limit(501),
    ]);
    if([owned,lots,...positionReads].some(r=>r.error||!Array.isArray(r.data))||lots.data.length>500)return denied();
    const positions={data:positionReads.flatMap(r=>r.data)};
    const receipts=new Set<string>();
    for(const l of lots.data){const key=l.sell_id+':'+l.position_id;if(receipts.has(key))return denied();receipts.add(key);}
    const rows:HalfSpotLedgerRow[]=selected.map((h:any)=>{
      const a=owned.data.find((a:any)=>a.id===h.paper_account_id);
      const p=positions.data.find((p:any)=>p.id===h.position_id);
      if(h.user_id!==userId||h.policy!==PAPER_HALF_SPOT_V1.id||!a||a.user_id!==userId||a.is_default!==false
        ||!p||p.user_id!==userId||p.paper_account_id!==a.id||p.strategy_id!==h.policy
        ||p.market!=='SPOT'||p.side!=='LONG'||compare(p.leverage,'1')!==0||!['open','closed'].includes(p.status)
        ||typeof p.symbol!=='string'||!p.symbol||typeof h.stop_updated!=='boolean')throw Error('scope required');
      if(compare(h.target,'0')<=0||compare(h.filled,'0')<0||compare(h.filled,h.target)>0
        ||compare(add(h.target,h.target),p.open_quantity)!==0||compare(add(h.filled,p.quantity),p.open_quantity)!==0
        ||compare(p.quantity,'0')<=0||compare(p.stop_loss,'0')<=0)throw Error('quantity changed');
      let sum='0',pnl='0',fees='0';
      for(const l of lots.data.filter((l:any)=>l.position_id===p.id)){
        const e=l.paper_sell_events;
        if(!e||e.user_id!==userId||e.paper_account_id!==a.id||typeof e.client_sell_id!=='string'
          ||!e.client_sell_id.startsWith('half:'+p.id+':')||compare(l.taken_quantity,'0')<=0
          ||compare(l.lot_exit_fee,'0')<0||compare(l.allocated_entry_fee_basis,'0')<0)throw Error('receipt required');
        sum=add(sum,l.taken_quantity);pnl=add(pnl,l.lot_realized_pnl);fees=add(fees,add(l.lot_exit_fee,l.allocated_entry_fee_basis));
      }
      if(compare(sum,h.filled)!==0)throw Error('fill evidence changed');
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
    return {ok:true as const,ledger:{at:new Date().toISOString(),rows,hasMore:plans.data.length>50} as HalfSpotLedger};
  }catch{return denied();}
}
