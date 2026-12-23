'use client';
import { A } from '@/lib/theme/colors';
import React, { useState, useEffect } from 'react';
import { type UserRole, canAccessDeveloper, ROLE_INFO } from '@/lib/auth';
import { getSessionAndRole } from '@/lib/auth/clientRole';
import { fetchProviderStatus, type ProviderStatus } from '@/lib/api/client';

// 팔레트는 공용 하나만 쓴다. 복사본을 두면 테마를 바꿨을 때
// 이 화면만 옛 색으로 남고, 그 차이를 아무도 눈치채지 못한다.
import { T } from '@/lib/constants';

function Card({children,style}:{children?:React.ReactNode;style?:React.CSSProperties;[key:string]:any}) {
  return <div style={{background:T.card,border:`1px solid ${T.border}`,borderRadius:16,...style}}>{children}</div>;
}
function Bdg({c,ch}:{c:string;ch:string}) {
  return <span style={{background:c+'20',color:c,fontSize:9,fontWeight:700,padding:'2px 7px',borderRadius:99,border:`1px solid ${c}30`,whiteSpace:'nowrap'}}>{ch}</span>;
}
function Dot({c}:{c:string}) {
  return <div style={{width:8,height:8,borderRadius:'50%',background:c,boxShadow:`0 0 6px ${c}80`}}/>;
}
function Toggle({on,onChange}:{on:boolean;onChange:(v:boolean)=>void}) {
  return (
    <button onClick={()=>onChange(!on)} style={{width:40,height:22,borderRadius:11,background:on?T.grn:'var(--t-border)',border:'none',cursor:'pointer',position:'relative',transition:'background .2s',flexShrink:0}}>
      <div style={{position:'absolute',top:3,left:on?20:3,width:16,height:16,borderRadius:8,background:'#fff',transition:'left .2s'}}/>
    </button>
  );
}

const MOCK_ERRORS = [
  {id:'e1',level:'warn',msg:'Binance WS reconnect #3',file:'api/prices/route.ts',time:'09:32:14',count:3},
  {id:'e2',level:'info',msg:'Asset cache miss: PLTR — fetching mock',file:'lib/assetSearch.ts',time:'09:31:05',count:1},
  {id:'e3',level:'info',msg:'GlobalSearch: 8 results from mock provider',file:'app/page.tsx',time:'09:30:44',count:12},
  {id:'e4',level:'error',msg:'supabase not configured — using mock session',file:'lib/auth.ts',time:'09:30:01',count:1},
];

// API 상태는 **서버에 물어본다**(`/api/providers/status` · 정본 리더는
// `fetchProviderStatus`). 여기에 있던 `API_STATUS` 는 여섯 줄이 전부 상수였다:
//
//   Binance REST       정상 · 응답 142ms · 가동률 99.8%
//   Binance WebSocket  저하 · 응답 892ms · 가동률 94.2%
//   Supabase           미설정
//
// 셋 다 측정한 적이 없다. 거래소가 멈춰도 「정상 142ms」 가 떴고, Supabase
// 가 붙어 있어도 「미설정」 이 떴다 — **운영 화면이 거꾸로 알려 준다.**
//
// 응답·가동률은 이 저장소에서 아무도 재지 않는다. 그래서 **적지 않는다** —
// 지어낸 수를 띄우느니 칸을 비우는 쪽이 맞다.

export default function DeveloperPage() {
  // role은 서버가 확인해 준 값만 쓴다.
  //
  // 예전에는 getMockSession()으로 localStorage의 JSON을 읽어 role을 봤다.
  // 콘솔에서 그 값을 바꾸면 이 화면이 그대로 열렸다 — 문지기가 방문자의
  // 주머니에 들어 있던 셈이다. 이제 lib/auth/clientRole.ts가 /api/auth/me에
  // 물어보고, 그 앞에서 미들웨어가 페이지 진입 자체를 막는다.
  const [role,setRole]=useState<string|null>(null);
  const [who,setWho]=useState<string|null>(null);
  const [loading,setLoading]=useState(true);
  const [tab,setTab]=useState<'status'|'logs'|'flags'|'deploy'>('status');
  const [testMode,setTestMode]=useState(true);
  const [logFilter,setLogFilter]=useState<'all'|'error'|'warn'|'info'>('all');
  const [flags,setFlags]=useState({
    mockAuth:true, mockPrices:true, mockOrders:true,
    supabase:false, realTradingApi:false,
    debugBanner:true, verboseLog:false, performanceMetrics:false,
  });
  // 여기 있던 `uptime` 은 `{hours:4,builds:127,deploys:14}` 상수였다. 화면에는
  // 「서버 상태 정상 · 빌드 #127 · 가동 4h · 배포 14회」 로 떴고 **넷 다 측정한
  // 적이 없다.** 빌드 번호·가동 시간·배포 횟수는 이 저장소 어디에도 출처가
  // 없으므로 칸 자체를 없애고, 실제로 재는 것만 적는다.
  const [providers,setProviders]=useState<Record<string,ProviderStatus>|null>(null);
  const [providersReason,setProvidersReason]=useState('공급자 상태를 불러오는 중입니다');
  const [deploy,setDeploy]=useState<any|null>(null);
  const [deployReason,setDeployReason]=useState('배포 상태를 불러오는 중입니다');

  useEffect(()=>{
    let alive=true;
    getSessionAndRole().then(r=>{
      if(!alive) return;
      setRole(r.role);
      setWho(r.displayName ?? r.email);
      setLoading(false);
    });
    // 공급자 상태 — 정본 리더를 쓴다. 실패하면 `data` 가 `{}` 로 오는데
    // 그것을 「공급자 0개」 로 적지 않는다. `status` 로 가른다.
    fetchProviderStatus().then(r=>{
      if(!alive) return;
      if(r.status==='live'&&r.data&&typeof r.data==='object'&&Object.keys(r.data).length>0){
        setProviders(r.data); setProvidersReason('');
      } else {
        setProviders(null);
        setProvidersReason(`공급자 상태를 읽지 못했습니다 — ${r.message??r.status}`);
      }
    }).catch(e=>{
      if(!alive) return;
      setProviders(null);
      setProvidersReason(`공급자 상태를 읽지 못했습니다 — ${String(e?.message??e).slice(0,120)}`);
    });
    // 배포 사실 — `/api/system/deployment`(인증 없는 경로). 못 읽으면 숫자를 적지 않는다.
    (async()=>{
      try{
        const r=await fetch('/api/system/deployment',{cache:'no-store'});
        const j=await r.json().catch(()=>null);
        if(!alive) return;
        if(r.ok&&j&&j.ok===true){ setDeploy(j); setDeployReason(''); }
        else { setDeploy(null); setDeployReason(`배포 상태를 읽지 못했습니다 — HTTP ${r.status}`); }
      }catch(e:any){
        if(!alive) return;
        setDeploy(null);
        setDeployReason(`배포 상태를 읽지 못했습니다 — ${String(e?.message??e).slice(0,120)}`);
      }
    })();
    return ()=>{alive=false;};
  },[]);

  if(loading) return <div style={{minHeight:'100vh',background:T.bg,display:'flex',alignItems:'center',justifyContent:'center'}}><div style={{color:T.muted,fontSize:13}}>로딩 중…</div></div>;

  if(!canAccessDeveloper(role as UserRole|undefined)) {
    return (
      <div style={{minHeight:'100vh',background:T.bg,display:'flex',alignItems:'center',justifyContent:'center',padding:20,fontFamily:"'Sora',sans-serif"}}>
        <div style={{textAlign:'center',maxWidth:360}}>
          <div style={{fontSize:48,marginBottom:16}}>🔒</div>
          <div style={{color:T.txt,fontWeight:800,fontSize:20,marginBottom:8}}>개발자 전용 페이지</div>
          <div style={{color:T.muted,fontSize:13,lineHeight:1.6,marginBottom:20}}>
            developer 또는 super_admin 계정이 필요합니다.
            {/* 현재 역할을 보여준다. 안 보여주면 '로그인은 했는데 왜 막히지'가 된다 */}
            {role && <><br/><span style={{fontSize:11}}>현재 역할: <span style={{color:T.ylw}}>{role}</span></span></>}
          </div>
          <a href="/auth" style={{display:'inline-block',padding:'12px 24px',background:T.acc,color:'#fff',borderRadius:12,fontWeight:700,fontSize:13,textDecoration:'none',marginRight:8}}>로그인</a>
          <a href="/" style={{display:'inline-block',padding:'12px 24px',background:T.card,color:T.muted,border:`1px solid ${T.border}`,borderRadius:12,fontWeight:700,fontSize:13,textDecoration:'none'}}>홈으로</a>
        </div>
      </div>
    );
  }

  const ri=ROLE_INFO[role as UserRole];
  const filteredLogs=logFilter==='all'?MOCK_ERRORS:MOCK_ERRORS.filter(e=>e.level===logFilter);

  return (
    <div style={{minHeight:'100vh',background:T.bg,fontFamily:"'Sora',sans-serif",color:T.txt}}>
      {/* Top bar */}
      <div style={{background:T.surf,borderBottom:`1px solid ${T.border}`,padding:'12px 16px',display:'flex',justifyContent:'space-between',alignItems:'center',position:'sticky',top:0,zIndex:50}}>
        <div style={{display:'flex',alignItems:'center',gap:10}}>
          <div style={{width:32,height:32,borderRadius:8,background:`linear-gradient(135deg,${T.prp},#5B21B6)`,display:'flex',alignItems:'center',justifyContent:'center',fontSize:16}}>⚙️</div>
          <div>
            <div style={{color:T.txt,fontWeight:800,fontSize:13}}>TRAIGO 개발자 대시보드</div>
            <div style={{color:T.muted,fontSize:10}}>{who ?? '개발자'} · {ri.label}</div>
          </div>
        </div>
        <div style={{display:'flex',gap:8,alignItems:'center'}}>
          {testMode&&<Bdg c={T.ylw} ch="🧪 테스트 모드"/>}
          <a href="/admin" style={{background:A(T.grn,'20'),color:T.grn,border:`1px solid ${A(T.grn,'40')}`,borderRadius:8,padding:'5px 10px',fontSize:11,fontWeight:700,textDecoration:'none'}}>🛡️ 관리자</a>
          <a href="/" style={{background:T.acg,color:T.acl,border:`1px solid ${A(T.acl,'40')}`,borderRadius:8,padding:'5px 10px',fontSize:11,fontWeight:700,textDecoration:'none'}}>🏠</a>
        </div>
      </div>

      <div style={{maxWidth:800,margin:'0 auto',padding:'16px 16px 80px'}}>
        {/* System health mini bar */}
        <div style={{display:'grid',gridTemplateColumns:'repeat(4,1fr)',gap:8,marginBottom:16}}>
          {[
            {l:'웹 커밋',v:deploy?.vercel?.short ?? '확인 못 함',c:deploy?.vercel?.short?T.grn:T.muted,icon:'🌐'},
            {l:'워커 커밋',v:deploy?.fly?.short ?? '확인 못 함',c:deploy?.fly?.short?T.grn:T.muted,icon:'⚙️'},
            {l:'워커',
             v:deploy?.scheduler?.alive===true?'살아 있음':deploy?.scheduler?.alive===false?'응답 없음':'확인 못 함',
             c:deploy?.scheduler?.alive===true?T.grn:deploy?.scheduler?.alive===false?T.red:T.muted,icon:'💓'},
            {l:'밀린 마이그레이션',
             v:typeof deploy?.migrations?.pendingCount==='number'?`${deploy.migrations.pendingCount}건`:'확인 못 함',
             c:deploy?.migrations?.pendingCount===0?T.grn:typeof deploy?.migrations?.pendingCount==='number'?T.ylw:T.muted,icon:'🗂'},
          ].map(s=>(
            <Card key={s.l} style={{padding:'10px 8px',textAlign:'center'}}>
              <div style={{fontSize:14,marginBottom:2}}>{s.icon}</div>
              <div style={{color:s.c,fontSize:13,fontWeight:900,fontFamily:'monospace'}}>{s.v}</div>
              <div style={{color:T.muted,fontSize:9,marginTop:1}}>{s.l}</div>
            </Card>
          ))}
        </div>
        {/* 못 읽었으면 이유를 적는다 — 「확인 못 함」만 띄우고 끝내지 않는다 */}
        {deploy==null&&(
          <div style={{color:T.muted,fontSize:10.5,lineHeight:1.5,marginBottom:16,marginTop:-8}}>{deployReason}</div>
        )}

        {/* Tabs */}
        <div style={{display:'flex',gap:6,marginBottom:16,overflowX:'auto'}}>
          {([['status','📡 시스템 상태'],['logs','📋 에러 로그'],['flags','🚩 개발 플래그'],['deploy','🚀 배포']] as const).map(([id,label])=>(
            <button key={id} onClick={()=>setTab(id)} style={{flexShrink:0,padding:'8px 14px',background:tab===id?A(T.prp,'25'):'transparent',color:tab===id?T.prp:T.muted,border:`1px solid ${tab===id?T.prp:T.border}`,borderRadius:10,fontWeight:700,fontSize:12,cursor:'pointer'}}>{label}</button>
          ))}
        </div>

        {/* STATUS */}
        {tab==='status'&&(
          <div>
            <Card style={{padding:'16px',marginBottom:12}}>
              <div style={{color:T.txt,fontWeight:700,marginBottom:12}}>📡 API 상태</div>
              {providers==null?(
                <div style={{color:T.sub,fontSize:11,lineHeight:1.5}}>
                  {providersReason}
                  <div style={{color:T.muted,fontSize:10.5,marginTop:4}}>
                    읽지 못한 것을 「미설정」 으로 적지 않습니다 — 연결이 없다는 뜻이 아닙니다.
                  </div>
                </div>
              ):(() => {
                const rows=Object.values(providers);
                return rows.map((api,i)=>(
                <div key={api.name} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'10px 0',borderBottom:i<rows.length-1?`1px solid ${T.border}`:'none'}}>
                  <div style={{display:'flex',gap:8,alignItems:'center'}}>
                    <Dot c={api.connected?T.grn:T.muted}/>
                    <div>
                      <div style={{color:T.txt,fontSize:12,fontWeight:600}}>{api.name} <span style={{color:T.muted,fontWeight:400}}>· {api.type}</span></div>
                      <div style={{color:T.muted,fontSize:10}}>{api.note}</div>
                    </div>
                  </div>
                  <Bdg c={api.connected?T.grn:T.muted} ch={api.connected?'연결됨':'미설정'}/>
                </div>
                ));
              })()}
              <div style={{color:T.muted,fontSize:10,lineHeight:1.5,marginTop:10}}>
                서버가 키 설정 여부로 판정한 값입니다. 응답 시간·가동률은 재지 않으므로 적지 않습니다.
              </div>
            </Card>

            <Card style={{padding:'16px',marginBottom:12}}>
              <div style={{color:T.txt,fontWeight:700,marginBottom:12}}>🗄️ 데이터베이스 상태</div>
              {[
                {name:'Supabase (PostgreSQL)',status:false,note:'NEXT_PUBLIC_SUPABASE_URL 미설정'},
                {name:'Redis Cache',status:false,note:'KV 저장소 미연결'},
                {name:'localStorage (폴백)',status:true,note:'클라이언트 로컬 캐시 — 활성'},
                {name:'메모리 캐시',status:true,note:'assetCache.ts — 활성'},
              ].map((db,i)=>(
                <div key={db.name} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'9px 0',borderBottom:i<3?`1px solid ${T.border}`:'none'}}>
                  <div style={{display:'flex',gap:8,alignItems:'center'}}>
                    <Dot c={db.status?T.grn:T.muted}/>
                    <div><div style={{color:T.txt,fontSize:12,fontWeight:600}}>{db.name}</div><div style={{color:T.muted,fontSize:10}}>{db.note}</div></div>
                  </div>
                  <Bdg c={db.status?T.grn:T.muted} ch={db.status?'활성':'비활성'}/>
                </div>
              ))}
            </Card>

            <Card style={{padding:'16px',border:`1px solid ${A(T.ylw,'30')}`}}>
              <div style={{color:T.ylw,fontWeight:700,marginBottom:10}}>⚠️ 설정 필요 항목</div>
              {[
                {l:'NEXT_PUBLIC_SUPABASE_URL',desc:'Supabase 프로젝트 URL'},
                {l:'NEXT_PUBLIC_SUPABASE_ANON_KEY',desc:'Supabase anon 키'},
                {l:'POLYGON_API_KEY',desc:'미국주식 실시간 검색'},
                {l:'KIS_APP_KEY',desc:'한국주식 (KIS Open API)'},
              ].map((env,i)=>(
                <div key={env.l} style={{display:'flex',justifyContent:'space-between',padding:'7px 0',borderBottom:i<3?`1px solid ${T.border}`:'none'}}>
                  <div><div style={{color:T.txt,fontSize:11,fontFamily:'monospace'}}>{env.l}</div><div style={{color:T.muted,fontSize:10}}>{env.desc}</div></div>
                  <Bdg c={T.ylw} ch="미설정"/>
                </div>
              ))}
              <div style={{color:T.muted,fontSize:10,marginTop:8}}>→ .env.local 파일에 추가하세요</div>
            </Card>
          </div>
        )}

        {/* LOGS */}
        {tab==='logs'&&(
          <div>
            <div style={{display:'flex',gap:6,marginBottom:12}}>
              {(['all','error','warn','info'] as const).map(f=>(
                <button key={f} onClick={()=>setLogFilter(f)} style={{padding:'5px 10px',background:logFilter===f?(f==='error'?T.red:f==='warn'?T.ylw:f==='info'?T.acl:T.prp)+'25':'transparent',color:logFilter===f?(f==='error'?T.red:f==='warn'?T.ylw:f==='info'?T.acl:T.prp):T.muted,border:`1px solid ${logFilter===f?(f==='error'?T.red:f==='warn'?T.ylw:f==='info'?T.acl:T.prp):T.border}`,borderRadius:8,fontSize:11,fontWeight:700,cursor:'pointer'}}>
                  {f==='all'?'전체':f.toUpperCase()}
                </button>
              ))}
            </div>
            {filteredLogs.map(log=>(
              <Card key={log.id} style={{padding:'12px 14px',marginBottom:8,border:`1px solid ${log.level==='error'?T.red:log.level==='warn'?T.ylw:T.border}30`}}>
                <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:4}}>
                  <span style={{background:(log.level==='error'?T.red:log.level==='warn'?T.ylw:T.acl)+'20',color:(log.level==='error'?T.red:log.level==='warn'?T.ylw:T.acl),fontSize:9,fontWeight:700,padding:'2px 6px',borderRadius:5,fontFamily:'monospace'}}>{log.level.toUpperCase()}</span>
                  <span style={{color:T.muted,fontSize:9,fontFamily:'monospace'}}>{log.time} ×{log.count}</span>
                </div>
                <div style={{color:T.txt,fontSize:12,fontFamily:'monospace',marginBottom:3}}>{log.msg}</div>
                <div style={{color:T.muted,fontSize:10}}>{log.file}</div>
              </Card>
            ))}
          </div>
        )}

        {/* FLAGS */}
        {tab==='flags'&&(
          <div>
            <div style={{background:A(T.ylw,'12'),border:`1px solid ${A(T.ylw,'30')}`,borderRadius:10,padding:'10px 14px',marginBottom:12}}>
              <div style={{color:T.ylw,fontWeight:700,fontSize:11}}>🧪 개발 플래그 — 프로덕션에서 비활성화</div>
            </div>
            <Card style={{padding:'16px',marginBottom:12}}>
              <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:12}}>
                <div style={{color:T.txt,fontWeight:700}}>테스트 모드 (전역)</div>
                <Toggle on={testMode} onChange={setTestMode}/>
              </div>
              <div style={{color:T.muted,fontSize:11,marginBottom:0}}>모의매매 기본값, API 키 없이 동작, mock 데이터 사용</div>
            </Card>
            <Card style={{padding:'16px'}}>
              <div style={{color:T.txt,fontWeight:700,marginBottom:12}}>개별 플래그</div>
              {(Object.entries(flags) as [string,boolean][]).map(([key,val],i,arr)=>{
                const labels:Record<string,{l:string;d:string;danger:boolean}> = {
                  mockAuth:{l:'Mock 인증',d:'localStorage 세션 사용',danger:false},
                  mockPrices:{l:'Mock 시세',d:'Binance API 대신 시뮬레이션',danger:false},
                  mockOrders:{l:'Mock 주문',d:'모든 주문이 모의로 처리됨',danger:false},
                  supabase:{l:'Supabase 연결',d:'실제 DB 연결 활성화',danger:true},
                  realTradingApi:{l:'실제 거래 API',d:'⚠️ 실제 자금 이동 가능',danger:true},
                  debugBanner:{l:'디버그 배너',d:'UI 경고 배너 표시',danger:false},
                  verboseLog:{l:'상세 로그',d:'콘솔 상세 출력',danger:false},
                  performanceMetrics:{l:'성능 지표',d:'렌더링 성능 측정',danger:false},
                };
                const info=labels[key]||{l:key,d:'',danger:false};
                return (
                  <div key={key} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'10px 0',borderBottom:i<arr.length-1?`1px solid ${T.border}`:'none'}}>
                    <div>
                      <div style={{display:'flex',gap:5,alignItems:'center'}}>
                        <span style={{color:info.danger?T.red:T.txt,fontSize:12,fontWeight:600}}>{info.l}</span>
                        {info.danger&&<Bdg c={T.red} ch="위험"/>}
                      </div>
                      <div style={{color:T.muted,fontSize:10}}>{info.d}</div>
                    </div>
                    <Toggle on={val} onChange={v=>setFlags(p=>({...p,[key]:v}))}/>
                  </div>
                );
              })}
            </Card>
          </div>
        )}

        {/* DEPLOY */}
        {tab==='deploy'&&(
          <div>
            <Card style={{padding:'16px',marginBottom:12,border:`1px solid ${A(T.grn,'30')}`}}>
              <div style={{color:T.txt,fontWeight:700,marginBottom:12}}>🚀 배포 현황</div>
              {[
                {env:'Production',branch:'main',commit:'a1b2c3d',time:'2025-05-13 09:00',status:'deployed'},
                {env:'Preview',branch:'feature/subscription',commit:'e4f5g6h',time:'2025-05-12 18:30',status:'building'},
                {env:'Development',branch:'dev',commit:'local',time:'지금',status:'local'},
              ].map((d,i)=>(
                <div key={d.env} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'10px 0',borderBottom:i<2?`1px solid ${T.border}`:'none'}}>
                  <div>
                    <div style={{display:'flex',gap:5,alignItems:'center'}}>
                      <span style={{color:T.txt,fontSize:12,fontWeight:700}}>{d.env}</span>
                      <Bdg c={d.status==='deployed'?T.grn:d.status==='building'?T.ylw:T.acl} ch={d.status==='deployed'?'배포됨':d.status==='building'?'빌드중':'로컬'}/>
                    </div>
                    <div style={{color:T.muted,fontSize:10,marginTop:2}}>{d.branch} · {d.commit} · {d.time}</div>
                  </div>
                </div>
              ))}
            </Card>

            <Card style={{padding:'16px',marginBottom:12}}>
              <div style={{color:T.txt,fontWeight:700,marginBottom:10}}>⚡ 빠른 명령어</div>
              {[
                {cmd:'npm run build',desc:'TypeScript 빌드 확인'},
                {cmd:'npx vercel --prod',desc:'Vercel 프로덕션 배포'},
                {cmd:'npm install @supabase/supabase-js',desc:'Supabase 패키지 설치'},
                {cmd:'npx supabase init',desc:'Supabase CLI 초기화'},
              ].map((c,i)=>(
                <div key={c.cmd} style={{padding:'8px 0',borderBottom:i<3?`1px solid ${T.border}`:'none'}}>
                  <div style={{color:T.grn,fontFamily:'monospace',fontSize:11,fontWeight:700,marginBottom:2}}>{c.cmd}</div>
                  <div style={{color:T.muted,fontSize:10}}>{c.desc}</div>
                </div>
              ))}
            </Card>

            <Card style={{padding:'16px',border:`1px solid ${A(T.prp,'30')}`}}>
              <div style={{color:T.prp,fontWeight:700,marginBottom:10}}>📦 tech stack</div>
              <div style={{display:'grid',gridTemplateColumns:'repeat(2,1fr)',gap:6}}>
                {[['Next.js','14.2.5'],['React','18.3.1'],['TypeScript','5.5.3'],['Tailwind CSS','3.4.4'],['Supabase','(미설치)'],['next.config.js','ignoreBuildErrors: true']].map(([k,v])=>(
                  <div key={k} style={{background:T.bg,borderRadius:8,padding:'7px 10px'}}>
                    <div style={{color:T.muted,fontSize:9}}>{k}</div>
                    <div style={{color:T.txt,fontSize:10,fontWeight:700,marginTop:1}}>{v}</div>
                  </div>
                ))}
              </div>
            </Card>
          </div>
        )}
      </div>
    </div>
  );
}
