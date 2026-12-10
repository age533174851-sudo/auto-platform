'use client';
import { A } from '@/lib/theme/colors';
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { T, CURRENCIES, LANGS, I18N, WORLD_MARKETS, MOCK_NEWS, ECON_EVENTS, LOGO_SOURCES } from '@/lib/constants';
import { cvt, fmt, fmtPct, clamp, tr, gS, sS, uid } from '@/lib/utils';
import { taxYearSummary, taxYearsOf } from '@/lib/journal/taxYear';
import { ASSETS, TYPE_LABEL, TYPE_COLOR, simulatePriceUpdate } from '@/data/assets';
import type { Asset } from '@/types';
import { Card, Dot, Spark, Pill, Bdg, Toggle, AreaChart, WorldClock, Heatmap,
         TradingChart, Logo, getBgColor, resolveLogoUrl, getKrName, cleanName, resolveTVSym,
         DonutChart, MiniBar, GlobalSearch, getLeverageRec,
         LiquidationCalc, PositionSizer, RiskDashboard,
         InlineTVChart } from './SharedUI';


function TaxPage({currency}:{currency:string}) {
  const nowYear = String(new Date().getFullYear());
  const [yearPick, setYear]  = useState(() => {
    if (typeof window === 'undefined') return nowYear;
    try { return localStorage.getItem('tg_tax_year') || nowYear; } catch { return nowYear; }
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

  // Load journal entries (real data)
  const journalEntries: any[] = (() => {
    if (typeof window === 'undefined') return [];
    try { return JSON.parse(localStorage.getItem('tg_journal_v1') || '[]'); } catch { return []; }
  })();

  // **일지에 있는 것만 센다.** 예전에는 연도마다 고정된 가짜 장부
  // (2025년 실현손익 2,870,000원 · 거래 47건 …)에 일지를 더해 보여 줬다.
  // 판정은 `src/lib/journal/taxYear.ts` 한 곳에 있고 시험이 붙어 있다.
  const YEARS   = taxYearsOf(journalEntries, Number(nowYear));
  // 저장된 해가 목록에 없으면(예: 예전 기본값 2025 · 그 해 기록 없음) 올해를 본다
  // — 고를 버튼이 없는 해에 화면이 갇히지 않게.
  const year    = YEARS.includes(yearPick) ? yearPick : nowYear;
  const YEARLY  = taxYearSummary(journalEntries, year);
  const MONTHLY = YEARLY.monthly;
  const maxPnl  = Math.max(1, ...MONTHLY.map(m => Math.abs(m.pnl)));
  const HISTORY = YEARLY.history;
  const hasData = YEARLY.hasData;

  const csvExport = () => {
    const rows = [['날짜','종목','방향','금액','손익','수수료','유형'],...HISTORY.map(h=>[h.date,h.asset,h.side,h.amount ?? '',h.pnl,h.fee ?? '',h.type])];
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
        {([['summary','요약'],['history','거래내역'],['export','📥 내보내기']] as const).map(([id,l])=>(
          <button key={id} onClick={()=>setTab(id)} style={{flex:1,padding:'8px',background:tab===id?T.acg:'transparent',color:tab===id?T.acl:T.muted,border:`1px solid ${tab===id?T.acl:T.border}`,borderRadius:10,fontSize:11,fontWeight:700,cursor:'pointer'}}>{l}</button>
        ))}
      </div>

      {tab==='summary'&&(
        <div>
          <div style={{background:'linear-gradient(135deg,var(--t-card),var(--t-surf))',border:`1px solid ${T.border2}`,borderRadius:18,padding:'18px 16px',marginBottom:14}}>
            <div style={{color:T.muted,fontSize:11,marginBottom:2}}>{year}년 순 실현손익 (매매일지 기준)</div>
            <div style={{color:YEARLY.net>=0?T.grn:T.red,fontSize:28,fontWeight:900,fontFamily:'Inter,monospace',fontVariantNumeric:'tabular-nums'}}>{YEARLY.net>=0?'+':''}{cvt(YEARLY.net,currency)}</div>
            <div style={{display:'flex',gap:16,marginTop:8,flexWrap:'wrap'}}>
              {[{l:'실현손익',v:YEARLY.realized,c:YEARLY.realized>=0?T.grn:T.red},{l:'예상세금',v:-YEARLY.taxEst,c:T.red}].map(r=>(
                <div key={r.l}><div style={{color:T.muted,fontSize:10}}>{r.l}</div><div style={{color:r.c,fontWeight:700,fontSize:12}}>{r.v>=0?'+':'-'}{cvt(Math.abs(r.v),currency)}</div></div>
              ))}
              {/* 일지에는 수수료 칸이 없다 — 0으로 적지 않는다 */}
              <div><div style={{color:T.muted,fontSize:10}}>수수료</div><div style={{color:T.muted,fontWeight:700,fontSize:12}}>일지에 기록 없음</div></div>
            </div>
          </div>

          {/* Monthly bars */}
          <Card style={{padding:'14px 16px',marginBottom:14}}>
            <div style={{color:T.txt,fontWeight:700,marginBottom:12}}>{year}년 월별 손익</div>
            <div style={{display:'flex',gap:3,alignItems:'flex-end',height:80}}>
              {MONTHLY.map(m=>{
                const h = maxPnl > 0 ? Math.abs(m.pnl)/maxPnl*70 : 0;
                return (
                  <div key={m.m} style={{flex:1,display:'flex',flexDirection:'column',alignItems:'center',gap:2}}>
                    <div style={{height:h||2,background:m.pnl>=0?T.grn:T.red,borderRadius:2,width:'100%',minHeight:m.pnl!==0?2:0,opacity:m.pnl===0?0.2:1}}/>
                    <div style={{color:T.muted,fontSize:7,fontWeight:600}}>{m.m.replace('월','')}</div>
                  </div>
                );
              })}
            </div>
          </Card>

          {/* Stats */}
          <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:8,marginBottom:14}}>
            {[{l:'총 거래',v:`${YEARLY.trades}건`},{l:'수익',v:`${YEARLY.winTrades}건`},{l:'손실',v:`${YEARLY.lossTrades}건`},{l:'승률',v:YEARLY.trades>0?`${Math.round(YEARLY.winTrades/YEARLY.trades*100)}%`:'—'},{l:'세율',v:`${YEARLY.taxRate}%`},{l:'예상세금',v:cvt(YEARLY.taxEst,currency)}].map(s=>(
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
                      <div style={{color:T.muted,fontSize:9}}>{h.date} · {h.type}</div>
                    </div>
                    <div style={{textAlign:'right'}}>
                      <div style={{color:(h.pnl||0)>=0?T.grn:T.red,fontSize:11,fontWeight:700}}>{(h.pnl||0)>=0?'+':''}{cvt(Math.abs(h.pnl||0),currency)}</div>
                      <div style={{color:T.muted,fontSize:9}}>{h.amount != null ? `거래금액 ${cvt(h.amount,currency)}` : '거래금액 기록 없음'}</div>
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
            <div style={{color:T.muted,fontSize:10,lineHeight:1.6}}>이 데이터는 이 브라우저의 매매일지 기록입니다. 실제 세금 신고는 공인 세무사와 상담하세요. 예상 세금 계산은 교육 목적입니다.</div>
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