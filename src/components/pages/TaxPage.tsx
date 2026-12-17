'use client';
import { A } from '@/lib/theme/colors';
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { T, CURRENCIES, LANGS, I18N, WORLD_MARKETS, MOCK_NEWS, ECON_EVENTS, LOGO_SOURCES } from '@/lib/constants';
import { cvt, fmt, fmtPct, clamp, tr, gS, sS, uid } from '@/lib/utils';
import { ASSETS, TYPE_LABEL, TYPE_COLOR, simulatePriceUpdate } from '@/data/assets';
import type { Asset } from '@/types';
import { Card, Dot, Spark, Pill, Bdg, Toggle, AreaChart, WorldClock, Heatmap,
         TradingChart, Logo, getBgColor, resolveLogoUrl, getKrName, cleanName, resolveTVSym,
         DonutChart, MiniBar, GlobalSearch, getLeverageRec,
         LiquidationCalc, PositionSizer, RiskDashboard,
         InlineTVChart } from './SharedUI';
import { journalTaxYear, journalYears } from '@/lib/journal/taxYear';


function TaxPage({currency}:{currency:string}) {
  const [year, setYear]  = useState(() => {
    const now = String(new Date().getFullYear());
    if (typeof window === 'undefined') return now;
    try { return localStorage.getItem('tg_tax_year') || now; } catch { return now; }
  });
  const [tab, setTab]    = useState<'summary'|'history'|'export'|'calculator'>('summary');
  const [loading, setLoading] = useState(false);

  // 참고용 세금 계산기 상태
  const [calcAssetType, setCalcAssetType] = useState<'coin'|'us_stock'|'stock'>('coin');
  const [calcSellPrice, setCalcSellPrice] = useState('');
  const [calcBuyPrice,  setCalcBuyPrice]  = useState('');
  const [calcQty,       setCalcQty]       = useState('');
  const [calcFeeRate,   setCalcFeeRate]   = useState('0.25');

  const taxCalcResult = useMemo(() => {
    const sell = parseFloat(calcSellPrice), buy = parseFloat(calcBuyPrice);
    const qty = parseFloat(calcQty), feeRate = parseFloat(calcFeeRate) / 100;
    if (![sell, buy, qty].every(n => isFinite(n) && n > 0)) return null;

    const totalSell = sell * qty;
    const totalBuy  = buy * qty;
    const totalFee  = Math.round((totalSell + totalBuy) * (isFinite(feeRate) ? feeRate : 0));
    const gain      = Math.round(totalSell - totalBuy - totalFee);
    const gain_pct  = totalBuy > 0 ? (gain / totalBuy) * 100 : 0;

    // 자산 유형별 기본공제 / 세율 (참고용)
    const deduction = calcAssetType === 'us_stock' ? 2_500_000 : calcAssetType === 'coin' ? 2_500_000 : 0;
    const taxRate   = calcAssetType === 'stock' ? 0 : 0.22;
    const taxBase   = Math.max(0, gain - deduction);
    const estTax    = Math.round(taxBase * taxRate);

    return {
      totalSell: Math.round(totalSell), totalBuy: Math.round(totalBuy),
      totalFee, gain, gain_pct, deduction, taxBase, taxRate, estTax,
    };
  }, [calcAssetType, calcSellPrice, calcBuyPrice, calcQty, calcFeeRate]);

  // Persist year selection
  const selectYear = (y: string) => {
    setLoading(true);
    setYear(y);
    try { localStorage.setItem('tg_tax_year', y); } catch {}
    setTimeout(() => setLoading(false), 300);
  };

  // **세금 화면은 사용자가 적은 매매일지만 센다.** 예전 이 자리에는
  // `YEAR_DATA` 고정 표(해마다 실현손익·세율·거래 수·견본 거래)가 있었고,
  // 화면은 그 위에 일지 손익을 더해 "순 실현손익"·"예상세금"으로 적었다.
  // 판정은 `src/lib/journal/taxYear.ts` 한 곳에 있고 시험이 붙어 있다.
  const journalEntries: unknown = (() => {
    if (typeof window === 'undefined') return [];
    try { return JSON.parse(localStorage.getItem('tg_journal_v1') || '[]'); } catch { return []; }
  })();

  const YEARS   = journalYears(journalEntries, String(new Date().getFullYear()));
  const YEARLY  = journalTaxYear(journalEntries, year);
  const MONTHLY = YEARLY.monthly;
  const maxPnl  = Math.max(1, ...MONTHLY.map(m => Math.abs(m.pnl ?? 0)));
  const HISTORY = YEARLY.rows;

  const hasData = YEARLY.trades > 0;

  const csvExport = () => {
    // 못 읽은 손익은 빈 칸이다 — 0으로 내보내지 않는다
    const rows = [['날짜','종목','방향','손익'],...HISTORY.map(h=>[h.date,h.asset,h.side==='buy'?'매수':h.side==='sell'?'매도':'',h.pnl==null?'':h.pnl])];
    const csv = rows.map(r=>r.join(',')).join('\n');
    const blob = new Blob(['\uFEFF'+csv],{type:'text/csv;charset=utf-8'});
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href=url; a.download=`TRAIGO_${year}_손익.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div style={{opacity:loading?0.6:1,transition:'opacity .3s'}}>
      {/* Year selector */}
      <div style={{display:'flex',gap:6,marginBottom:14}}>
        {YEARS.map(y=>(
          <button key={y} onClick={()=>selectYear(y)} style={{flex:1,padding:'10px',background:year===y?T.acg:'transparent',color:year===y?T.acl:T.muted,border:`2px solid ${year===y?T.acl:T.border}`,borderRadius:10,fontSize:13,fontWeight:700,cursor:'pointer',transition:'all .15s'}}>
            {y}년{year===y&&<span style={{marginLeft:5,fontSize:9,background:T.acl,color:'#fff',borderRadius:99,padding:'1px 5px'}}>선택</span>}
          </button>
        ))}
      </div>

      {/* No data state */}
      {!hasData && (
        <div style={{textAlign:'center',padding:'40px 0',marginBottom:14}}>
          <div style={{fontSize:32,marginBottom:8}}>📭</div>
          <div style={{color:T.muted,fontSize:13,fontWeight:600}}>{year}년 거래 기록이 없습니다.</div>
          <div style={{color:T.muted,fontSize:10,marginTop:4}}>매매일지 탭에서 거래를 기록해보세요.</div>
        </div>
      )}

      {/* Tabs */}
      <div style={{display:'flex',gap:6,marginBottom:14}}>
        {([['summary','요약'],['history','거래내역'],['calculator','세금 계산기'],['export','📥 내보내기']] as const).map(([id,l])=>(
          <button key={id} onClick={()=>setTab(id)} style={{flex:1,padding:'8px',background:tab===id?T.acg:'transparent',color:tab===id?T.acl:T.muted,border:`1px solid ${tab===id?T.acl:T.border}`,borderRadius:10,fontSize:11,fontWeight:700,cursor:'pointer'}}>{l}</button>
        ))}
      </div>

      {tab==='summary'&&(
        <div>
          <div style={{background:'linear-gradient(135deg,var(--t-card),var(--t-surf))',border:`1px solid ${T.border2}`,borderRadius:18,padding:'18px 16px',marginBottom:14}}>
            <div style={{color:T.muted,fontSize:11,marginBottom:2}}>{year}년 매매일지 실현손익</div>
            {YEARLY.realized==null?(
              <div style={{color:T.muted,fontSize:28,fontWeight:900,fontFamily:'Inter,monospace'}}>—</div>
            ):(
              <div style={{color:YEARLY.realized>=0?T.grn:T.red,fontSize:28,fontWeight:900,fontFamily:'Inter,monospace',fontVariantNumeric:'tabular-nums'}}>{YEARLY.realized>=0?'+':'-'}{cvt(Math.abs(YEARLY.realized),currency)}</div>
            )}
            {YEARLY.unknownPnl>0&&(
              <div style={{color:T.ylw,fontSize:10,marginTop:6}}>손익을 읽지 못한 일지 {YEARLY.unknownPnl}건이 있어 합계를 적지 않습니다.</div>
            )}
            <div style={{color:T.muted,fontSize:10,marginTop:6,lineHeight:1.5}}>
              일지에는 자산 종류·수수료·공제 칸이 없어 세금을 계산하지 않습니다. 「세금 계산기」 탭에서 값을 넣어 확인하세요.
            </div>
          </div>

          {/* Monthly bars */}
          <Card style={{padding:'14px 16px',marginBottom:14}}>
            <div style={{color:T.txt,fontWeight:700,marginBottom:12}}>{year}년 월별 손익</div>
            <div style={{display:'flex',gap:3,alignItems:'flex-end',height:80}}>
              {MONTHLY.map(m=>{
                const h = m.pnl==null ? 0 : Math.abs(m.pnl)/maxPnl*70;
                return (
                  <div key={m.m} style={{flex:1,display:'flex',flexDirection:'column',alignItems:'center',gap:2}}>
                    <div title={m.pnl==null?'손익을 읽지 못한 일지가 있습니다':undefined} style={{height:h||2,background:m.pnl==null?T.muted:m.pnl>=0?T.grn:T.red,borderRadius:2,width:'100%',minHeight:m.pnl!==0?2:0,opacity:m.pnl===0?0.2:m.pnl==null?0.5:1}}/>
                    <div style={{color:T.muted,fontSize:7,fontWeight:600}}>{m.m.replace('월','')}</div>
                  </div>
                );
              })}
            </div>
          </Card>

          {/* Stats */}
          <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:8,marginBottom:14}}>
            {[{l:'총 거래',v:`${YEARLY.trades}건`},{l:'수익',v:`${YEARLY.wins}건`},{l:'손실',v:`${YEARLY.losses}건`},{l:'승률',v:YEARLY.winRatePct==null?'—':`${YEARLY.winRatePct}%`},{l:'손익 읽음',v:`${YEARLY.known}건`},{l:'손익 미상',v:`${YEARLY.unknownPnl}건`}].map(s=>(
              <Card key={s.l} style={{padding:'10px 8px',textAlign:'center'}}>
                <div style={{color:T.muted,fontSize:9,marginBottom:3}}>{s.l}</div>
                <div style={{color:T.txt,fontWeight:700,fontSize:12}}>{s.v}</div>
              </Card>
            ))}
          </div>
        </div>
      )}

      {tab==='history'&&(
        <div>
          {HISTORY.length===0?(
            <div style={{textAlign:'center',padding:'30px 0',color:T.muted,fontSize:12}}>{year}년 거래내역 없음</div>
          ):(
            <Card style={{overflow:'hidden'}}>
              {HISTORY.map((h,i)=>(
                <div key={i} style={{padding:'10px 14px',borderBottom:i<HISTORY.length-1?`1px solid ${T.border}`:'none'}}>
                  <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
                    <div>
                      <div style={{color:T.txt,fontSize:11,fontWeight:700}}>{h.asset}</div>
                      <div style={{color:T.muted,fontSize:9}}>{h.date} · 일지</div>
                    </div>
                    <div style={{textAlign:'right'}}>
                      {h.pnl==null?(
                        <div style={{color:T.muted,fontSize:11,fontWeight:700}}>손익 미상</div>
                      ):(
                        <div style={{color:h.pnl>=0?T.grn:T.red,fontSize:11,fontWeight:700}}>{h.pnl>=0?'+':'-'}{cvt(Math.abs(h.pnl),currency)}</div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </Card>
          )}
        </div>
      )}

          {tab === 'calculator' && (
            <div>
              <div style={{ background:A(T.ylw,'10'), border:`1px solid ${A(T.ylw,'30')}`, borderRadius:10, padding:'10px 14px', marginBottom:14, color:T.ylw, fontSize:10, lineHeight:1.6 }}>
                ⚠️ 이 계산기는 앱 내 <b>참고용 계산기</b>입니다. 실제 세무신고용으로 사용하지 마세요. 정확한 세무 상담은 공인세무사에게 문의하세요.
              </div>
              {/* 자산 유형 선택 */}
              <div style={{ display:'flex', gap:6, marginBottom:14 }}>
                {([['coin','가상자산'],['us_stock','해외주식'],['stock','국내주식']] as const).map(([t2,l]) => (
                  <button key={t2} onClick={() => setCalcAssetType(t2)} style={{ flex:1, padding:'8px', background:calcAssetType===t2?T.acg:'transparent', color:calcAssetType===t2?T.acl:T.muted, border:`1px solid ${calcAssetType===t2?T.acl:T.border}`, borderRadius:8, fontSize:10, fontWeight:700, cursor:'pointer', minHeight:36 }}>
                    {l}
                  </button>
                ))}
              </div>
              {/* 입력 필드 */}
              {[
                {label:'매도 단가 (원)', val:calcSellPrice, set:setCalcSellPrice, ph:'예: 95000000'},
                {label:'매수 단가 (원)', val:calcBuyPrice,  set:setCalcBuyPrice,  ph:'예: 50000000'},
                {label:'수량',           val:calcQty,       set:setCalcQty,       ph:'예: 0.5'},
                {label:'수수료율 (%)',   val:calcFeeRate,   set:setCalcFeeRate,   ph:'예: 0.25'},
              ].map(({label,val,set,ph}) => (
                <div key={label} style={{ marginBottom:10 }}>
                  <div style={{ color:T.muted, fontSize:10, marginBottom:4 }}>{label}</div>
                  <input
                    type="number"
                    value={val}
                    onChange={e => set(e.target.value)}
                    placeholder={ph}
                    style={{ width:'100%', background:T.alt, border:`1px solid ${T.border}`, borderRadius:8, color:T.txt, padding:'10px 12px', fontSize:14, outline:'none', boxSizing:'border-box' }}
                  />
                </div>
              ))}
              {/* 결과 */}
              {taxCalcResult && (
                <Card style={{ padding:'14px', marginTop:14 }}>
                  <div style={{ color:T.txt, fontWeight:700, fontSize:12, marginBottom:10 }}>계산 결과</div>
                  {[
                    { l:'매도 금액', v:taxCalcResult.totalSell.toLocaleString()+'원' },
                    { l:'매수 원가', v:taxCalcResult.totalBuy.toLocaleString()+'원' },
                    { l:'총 수수료', v:taxCalcResult.totalFee.toLocaleString()+'원' },
                    { l:'손익',      v:(taxCalcResult.gain>=0?'+':'')+taxCalcResult.gain.toLocaleString()+'원 ('+taxCalcResult.gain_pct.toFixed(2)+'%)', color: taxCalcResult.gain>=0?T.grn:T.red },
                    { l:'기본공제',  v:taxCalcResult.deduction.toLocaleString()+'원' },
                    { l:'과세표준',  v:taxCalcResult.taxBase.toLocaleString()+'원' },
                    { l:'세율',      v:(taxCalcResult.taxRate*100)+'%' },
                    { l:'예상 세금', v:taxCalcResult.estTax.toLocaleString()+'원', color:T.ylw, bold:true },
                  ].map(row => (
                    <div key={row.l} style={{ display:'flex', justifyContent:'space-between', padding:'5px 0', borderBottom:`1px solid ${T.border}` }}>
                      <span style={{ color:T.muted, fontSize:11 }}>{row.l}</span>
                      <span style={{ color:(row as any).color||T.txt, fontSize:11, fontWeight:(row as any).bold?800:600 }}>{row.v}</span>
                    </div>
                  ))}
                  <div style={{ color:T.muted, fontSize:9, marginTop:8, lineHeight:1.5 }}>
                    * 2025년 세법 기준 참고용 계산입니다. 지방세(10%) 미포함.
                  </div>
                </Card>
              )}
            </div>
          )}
      {tab==='export'&&(
        <div>
          <Card style={{padding:'14px 16px',marginBottom:10}}>
            <div style={{color:T.txt,fontWeight:700,marginBottom:10}}>📥 내보내기</div>
            <button onClick={csvExport} style={{width:'100%',padding:'12px',background:T.acg,color:T.acl,border:`1px solid ${A(T.acl,'40')}`,borderRadius:11,fontWeight:700,fontSize:13,cursor:'pointer',marginBottom:8}}>
              {year}년 CSV 다운로드
            </button>
            <div style={{color:T.muted,fontSize:10,textAlign:'center'}}>엑셀에서 열 수 있는 CSV 형식으로 내보냅니다.</div>
          </Card>
          <div style={{background:A(T.ylw,'12'),border:`1px solid ${A(T.ylw,'30')}`,borderRadius:10,padding:'10px 14px'}}>
            <div style={{color:T.ylw,fontWeight:700,fontSize:11,marginBottom:4}}>⚠️ 세금 안내</div>
            <div style={{color:T.muted,fontSize:10,lineHeight:1.6}}>이 데이터는 사용자가 적은 매매일지입니다. 거래소 체결 기록이 아닙니다. 실제 세금 신고는 공인 세무사와 상담하세요. 예상 세금 계산은 교육 목적입니다.</div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   ONBOARDING / GROWTH PAGE
   ══════════════════════════════════════════════════════════════ */


export default TaxPage;