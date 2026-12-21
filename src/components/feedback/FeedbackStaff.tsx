'use client';

import { useEffect, useRef, useState } from 'react';
import { watchAuthToken } from '@/lib/auth/authToken';
import { readClaims } from '@/lib/auth/adminGate';
import { BODY_MAX, STATUS_LABEL, type Status } from '@/lib/feedback/ticket';
import { T } from '@/lib/constants';

type Ticket = { id: string; ref: number; title: string; status: Status };
type Message = { id: string; author: string; body: string };
type Choice = { owner: string; id: string };
type Draft = Choice & { text: string; requestId: string; attempted?: boolean };

export default function FeedbackStaff() {
  const [auth, setAuth] = useState<string | null>(null);
  const owner = auth ? readClaims(auth.replace(/^Bearer\s+/i, ''))?.sub ?? auth : null;
  const currentOwner = useRef(owner); currentOwner.current = owner;
  const [list, setList] = useState<{ auth: string | null; rows: Ticket[] | null; error: string }>({auth:null,rows:null,error:''});
  const [choice, setChoice] = useState<Choice | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [thread, setThread] = useState<{ auth: string; id: string; ticket: Ticket; messages: Message[] } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<(Choice & { text: string }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => watchAuthToken(setAuth), []);
  useEffect(() => { setChoice(null); setDraft(null); setThread(null); setError(''); setNotice(null); setBusy(null); }, [owner]);
  useEffect(() => {
    if (!auth) return;
    const abort = new AbortController();
    void (async () => {
      try {
        const r = await fetch('/api/admin/feedback', {headers:{Authorization:auth},cache:'no-store',signal:abort.signal});
        const d = await r.json();
        if (!r.ok || d.ok !== true || !Array.isArray(d.tickets)) throw Error(d.message || d.error || '문의 목록을 확인하지 못했습니다');
        if (!abort.signal.aborted) setList({auth,rows:d.tickets,error:''});
      } catch (e) { if (!abort.signal.aborted) setList({auth,rows:null,error:e instanceof Error?e.message:'조회 실패'}); }
    })();
    return () => abort.abort();
  }, [auth,refresh]);
  const id = choice?.owner === owner ? choice.id : null;
  const currentId = useRef(id); currentId.current = id;
  useEffect(() => {
    if (!auth || !id) return;
    const abort = new AbortController(); setError('');
    void (async () => {
      try {
        const r = await fetch('/api/admin/feedback/'+id, {headers:{Authorization:auth},cache:'no-store',signal:abort.signal});
        const d = await r.json();
        if (!r.ok || d.ok !== true || !Array.isArray(d.messages)) throw Error(d.message || d.error || '대화를 확인하지 못했습니다');
        if (!abort.signal.aborted) setThread({auth,id,ticket:d.ticket,messages:d.messages});
      } catch(e) { if (!abort.signal.aborted) setError(e instanceof Error?e.message:'조회 실패'); }
    })();
    return () => abort.abort();
  }, [auth,id,refresh]);

  const ready = list.auth === auth && list.rows !== null;
  const shown = ready && thread?.auth === auth && thread.id === id ? thread : null;
  const writing = draft?.owner === owner && draft.id === id ? draft : null;
  async function send() {
    if (!auth || !owner || !shown || !writing?.text.trim() || busy) return;
    const held = {...writing}; setBusy(held.requestId); setError('');
    setDraft(prev=>prev?.requestId===held.requestId?{...prev,attempted:true}:prev);
    try {
      const r = await fetch('/api/admin/feedback/'+held.id, {method:'POST',
        headers:{Authorization:auth,'Content-Type':'application/json'},
        body:JSON.stringify({requestId:held.requestId,body:held.text})});
      if (currentOwner.current !== held.owner) return;
      if (r.status===403) {
        setList({auth,rows:null,error:'관리자 권한을 확인해 주세요'});
        throw Error('관리자 권한을 확인해 주세요');
      }
      const d = await r.json();
      if (!r.ok && (r.status===400 || r.status===409)) setDraft(prev=>prev?.requestId===held.requestId?{...prev,attempted:false}:prev);
      if (!r.ok || d.ok !== true) throw Error(d.message || '답변 전송 결과를 확인하지 못했습니다');
      setNotice({owner:held.owner,id:held.id,text:d.redactionNotice || '사용자에게 보이는 답변을 저장했습니다'});
      setDraft(prev=>prev?.requestId===held.requestId?{...prev,text:'',requestId:crypto.randomUUID(),attempted:false}:prev);
      setRefresh(n=>n+1);
    } catch(e) { if(currentOwner.current===held.owner && currentId.current===held.id) setError(e instanceof Error?e.message:'전송 결과 확인 실패'); }
    finally { setBusy(prev=>prev===held.requestId?null:prev); }
  }
  const button = {minHeight:44,padding:'8px 12px',border:`1px solid ${T.border}`,borderRadius:8,background:T.card,color:T.txt,cursor:'pointer'};
  return <main style={{maxWidth:1000,margin:'0 auto',padding:16,color:T.txt,background:T.bg,minHeight:'100dvh'}}>
    <a href="/?tab=admin" style={{...button,display:'inline-flex',alignItems:'center',color:T.acl}}>관리자 화면</a>
    <h1 style={{fontSize:22}}>지원팀 문의 답변</h1>
    <p>최근 문의 최대 50개 · 선택한 문의의 최근 공개 대화 최대 200개</p>
    {!auth && <p role="status">관리자 계정으로 로그인해 주세요. <a href="/" style={{color:T.acl}}>사이트 열기</a></p>}
    {auth && <>
      <button type="button" onClick={()=>setRefresh(n=>n+1)} style={button}>목록 새로고침</button>
      {!ready && <p role="status">{list.auth===auth && list.error ? list.error : '관리자 권한과 문의를 확인 중입니다'}</p>}
      {ready && <>
        {list.rows!.length===0 && <p>접수된 문의가 없습니다</p>}
        <nav aria-label="접수 문의" style={{display:'grid',gap:8,marginTop:12}}>
          {list.rows!.map(t=><button key={t.id} type="button" style={{...button,textAlign:'left',overflowWrap:'anywhere'}}
            onClick={()=>{setChoice({owner:owner!,id:t.id});setError('');setDraft(prev=>prev?.owner===owner&&prev.id===t.id?prev:{owner:owner!,id:t.id,text:'',requestId:crypto.randomUUID()});}}>
            #{t.ref} · {STATUS_LABEL[t.status]} · {t.title}
          </button>)}
        </nav>
        {id && !shown && <p role="status">{error || '대화 확인 중입니다'}</p>}
        {shown && <section aria-label="문의 답변" style={{marginTop:20}}>
          <h2 style={{fontSize:18}}>{shown.ticket.title}</h2>
          <p>진행 상태: {STATUS_LABEL[shown.ticket.status]}</p>
          {shown.messages.map(m=><article key={m.id} style={{padding:12,marginBottom:8,border:`1px solid ${T.border}`,borderRadius:8}}>
            <strong>{m.author==='USER'?'사용자':'지원팀'}</strong><p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{m.body}</p>
          </article>)}
          {error && <p role="alert">{error}</p>}
          {notice?.owner===owner && notice.id===id && <p role="status">{notice.text}</p>}
          {shown.ticket.status==='CLOSED' ? <p>종료된 문의입니다</p> : <>
            <label style={{display:'grid',gap:6}}>사용자에게 보낼 답변
              <textarea aria-label="지원팀 답변" rows={5} maxLength={BODY_MAX} value={writing?.text??''} disabled={!!busy||!!writing?.attempted}
                onChange={e=>setDraft(prev=>prev&&prev.owner===owner&&prev.id===id?{...prev,text:e.target.value}:prev)}
                style={{width:'100%',boxSizing:'border-box',padding:10,background:T.card,color:T.txt,border:`1px solid ${T.border}`,borderRadius:8}} />
            </label>
            <p>연락처·인증 정보는 저장 전에 가려집니다.</p>
            <button type="button" style={button} disabled={!!busy||!writing?.text.trim()} onClick={()=>void send()}>
              {busy?'전송 결과 확인 중…':writing?.attempted?'전송 결과 다시 확인':'사용자에게 답변 보내기'}
            </button>
          </>}
        </section>}
      </>}
    </>}
  </main>;
}
