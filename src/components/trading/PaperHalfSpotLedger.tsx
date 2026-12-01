'use client';
import { useCallback,useEffect,useRef,useState } from 'react';
import { watchAuthToken } from '../../lib/auth/authToken';
import type { HalfSpotLedger, HalfSpotLedgerFilter } from '../../lib/engine/paperHalfSpotLedger';
const quantityText=(value:string)=>value.includes('.')?value.replace(/0+$/,'').replace(/\.$/,''):value;

export default function PaperHalfSpotLedger(){
  const [auth,setAuth]=useState<string|null>(null),[ledger,setLedger]=useState<HalfSpotLedger|null>(null);
  const [filter,setFilter]=useState<HalfSpotLedgerFilter>('all');
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const epoch=useRef(0),sequence=useRef(0),pending=useRef<AbortController|null>(null);
  useEffect(()=>watchAuthToken(token=>{epoch.current++;pending.current?.abort();setLedger(null);setError('');setBusy(false);setAuth(token);}),[]);
  const reload=useCallback(async(cursor:string|null=null)=>{
    if(!auth)return;
    const generation=epoch.current,request=++sequence.current,controller=new AbortController();
    pending.current?.abort();pending.current=controller;setBusy(true);setError('');
    const current=()=>generation===epoch.current&&request===sequence.current&&!controller.signal.aborted;
    try{
      const params=new URLSearchParams();
      if(filter==='open')params.set('filter',filter);
      if(cursor)params.set('cursor',cursor);
      const query=params.toString();
      const r=await fetch('/api/paper/research/half-spot'+(query?'?'+query:''),{headers:{authorization:auth},cache:'no-store',signal:controller.signal});
      const data=await r.json();
      if(!r.ok||data.ok!==true||!Array.isArray(data.ledger?.rows))throw Error(data.message||'실행 장부 응답을 확인하지 못했습니다.');
      if(current())setLedger(data.ledger);
    }catch(e){if(current())setError(e instanceof Error?e.message:'실행 장부를 읽지 못했습니다.');}
    finally{if(current())setBusy(false);}
  },[auth,filter]);
  useEffect(()=>{void reload();return()=>pending.current?.abort();},[reload]);
  return <section aria-label="독립 SPOT PAPER 실행 장부" data-testid="paper-half-spot-ledger" style={{marginTop:16,padding:12,border:'1px solid #475569',borderRadius:8,overflowWrap:'anywhere'}}>
    <strong>독립 SPOT PAPER · 반익반본 장부</strong>
    <p>+1R · 절반 체결 · research-1. 저장된 PAPER 체결과 잔여 손절을 조회합니다.</p>
    <p><small>기존 운영 봇과 별도이며 거래소 주문·보호 상태가 아닙니다.</small></p>
    {auth===null?<p role="status">로그인 확인 중</p>:!auth?<p role="status">로그인 후 실행 장부를 확인할 수 있습니다.</p>:<>
      <label><input type="checkbox" checked={filter==='open'} onChange={e=>{
        // Immediately invalidate the old request and its rows, before the filter effect runs.
        sequence.current++;pending.current?.abort();setLedger(null);setError('');
        setFilter(e.currentTarget.checked?'open':'all');
      }}/> 미청산 포지션만</label>
      <button type="button" onClick={()=>void reload()} disabled={busy} style={{minHeight:44,padding:'8px 12px'}}>{busy?'실행 장부 조회 중…':'실행 장부 새로고침'}</button>
      {error&&<p role="alert">{error}{ledger?' 아래 값은 마지막 조회 기록입니다.':''}</p>}
      {ledger&&<><p>조회 시각 {ledger.at} · 이 페이지 {ledger.rows.length}건</p>
        {!ledger.rows.length?<p role="status">{filter==='open'?'이 페이지에 미청산 포지션이 없습니다.':'이 페이지에 저장된 독립 SPOT PAPER 진입 기록이 없습니다.'}</p>:<ul aria-label="독립 반익반본 체결 기록" style={{paddingLeft:20}}>{ledger.rows.map(row=><li key={row.id} data-testid="half-spot-ledger-row" data-state={row.state} style={{marginBottom:16}}>
          <strong>{row.symbol}</strong><p>{row.reason}</p>
          <dl style={{margin:0}}>{[
            ['누적 부분 체결 / 절반 목표',quantityText(row.filled)+' / '+quantityText(row.target)],['잔여 수량',quantityText(row.remaining)],['저장된 PAPER 손절',quantityText(row.stop)],
            ['부분매도 확정 손익',quantityText(row.partialPnl)],['부분매도 귀속 수수료',quantityText(row.partialFees)],
            ['전체 포지션 확정 손익',row.closedPnl==null?'잔여 청산 전':quantityText(row.closedPnl)],['별도 계좌',row.accountId],
          ].map(([label,value])=><div key={label} style={{display:'flex',justifyContent:'space-between',gap:12,flexWrap:'wrap'}}><dt>{label}</dt><dd style={{margin:0,fontVariantNumeric:'tabular-nums'}}>{value}</dd></div>)}</dl>
        </li>)}</ul>}
        {ledger.nextCursor&&<button type="button" onClick={()=>void reload(ledger.nextCursor)} disabled={busy} style={{minHeight:44,padding:'8px 12px'}}>이전 거래 보기</button>}
      </>}
    </>}
  </section>;
}
