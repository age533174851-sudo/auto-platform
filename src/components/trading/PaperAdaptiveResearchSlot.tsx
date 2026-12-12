'use client';

import { useState } from 'react';
import { PAPER_ADAPTIVE_RESEARCH_SLOT, runAdaptivePaperResearchSlot,
  PAPER_HALF_ONE_R_RESEARCH_SLOT, runHalfOneRPaperResearchSlot } from '../../lib/engine/adaptivePaperResearch';
import type { AdaptiveResearchResult } from '../../lib/engine/adaptivePaperResearch';
import PaperHalfSpotLedger from './PaperHalfSpotLedger';

const labels={ALL_OUT:'2R 전량 청산',FIXED_SPLIT:'고정 분할 청산',ADAPTIVE:'상황별 청산'};
const actions:Record<string,string>={ENTER:'첫 진입',ADD:'분할 추가',TAKE_HALF:'반익절',TAKE_HALF_PARTIAL:'일부 체결',HALF_CANCELLED:'미체결 취소',MOVE_STOP:'잔여 보호',CANCEL_STOP:'이전 보호 정리',EXIT:'잔여 청산',WAIT:'대기'};
export default function PaperAdaptiveResearchSlot() {
  const [results,setResults]=useState<AdaptiveResearchResult[]|null>(null);
  const [half,setHalf]=useState<AdaptiveResearchResult|null>(null);
  const [scenario,setScenario]=useState<'TREND_REVERSAL'|'WEAK_BOUNCE'>('TREND_REVERSAL');
  function run(){setResults((['ALL_OUT','FIXED_SPLIT','ADAPTIVE'] as const).map(mode=>runAdaptivePaperResearchSlot(mode,scenario)));}
  const adaptive=results?.find(x=>x.mode==='ADAPTIVE');
  return <><PaperHalfSpotLedger /><section aria-label="합성 PAPER 정책 실행" style={{marginTop:16,paddingTop:12,borderTop:'1px solid #475569',overflowWrap:'anywhere'}}>
    <section aria-label="+1R 반익반본 독립 연구" data-testid="paper-half-one-r-research">
      <strong>{PAPER_HALF_ONE_R_RESEARCH_SLOT.label}</strong>
      <p>{PAPER_HALF_ONE_R_RESEARCH_SLOT.reason}</p>
      <p>합성 예산 10,000 USD · 진입 시도 최대 1회 · 계획 위험 1% · 현금·정수 수량 · 별도 research-1 프리셋</p>
      <button type="button" onClick={()=>setHalf(runHalfOneRPaperResearchSlot())} style={{minHeight:44,padding:'8px 12px'}}>+1R 반익반본 연구 실행</button>
      <p><small>가격 도달 → 일부 체결 → 미체결 취소 → 잔여 목표 재시도 → 절반 체결 완료 → 비용 본전 보호. 실데이터·운영 체결·OOS 검증 전입니다.</small></p>
      {half&&<div role="status" aria-live="polite">
        <p>합성 순손익 {half.netPnl.toFixed(2)} USD · 최대 낙폭 {half.maxDrawdownPct.toFixed(2)}% · 수수료 {half.fees.toFixed(2)} USD · 표본 {half.sampleCount} · 운영 손익과 별도</p>
        <ol aria-label="+1R 체결·보호 이력" style={{maxHeight:340,overflowY:'auto',paddingLeft:24}}>{half.decisions.map((d,i)=><li key={i} style={{marginBottom:10}}>
          <strong>{actions[d.kind]??d.kind}</strong> · {d.reason}<br/>
          <small>절반 누적 체결 {d.halfFilled??0}/{d.halfTarget??'목표 대기'} · 잔여 {d.remaining} · 확인된 보호 {d.protectedQty} · 보호가 {d.stop?.toFixed(4)??'미확인'}</small>
        </li>)}</ol>
      </div>}
    </section>
    <strong>{PAPER_ADAPTIVE_RESEARCH_SLOT.label} · 기존 2R 연구</strong>
    <p>{PAPER_ADAPTIVE_RESEARCH_SLOT.reason}</p>
    <p>가상 예산 10,000 USD · 최대 3회 진입 시도 · 총 계획 위험 1% · 현금 거래·정수 수량</p>
    <label>합성 시나리오{' '}<select value={scenario} onChange={e=>{setScenario(e.target.value as typeof scenario);setResults(null);}} style={{minHeight:44,maxWidth:'100%'}}>
      <option value="TREND_REVERSAL">추세 지속 후 반전</option><option value="WEAK_BOUNCE">손실 뒤 약반등</option>
    </select></label>{' '}
    <button type="button" onClick={run} style={{minHeight:44,padding:'8px 12px'}}>합성 예제 실행</button>
    <p><small>{PAPER_ADAPTIVE_RESEARCH_SLOT.version} · 수수료·슬리피지 포함 · 실제 시장 OOS 검증 전</small></p>
    {results&&<div role="status" aria-live="polite">
      <p>동일 합성 가격·진입·위험 예산의 비교 결과입니다. 실제 계좌 손익에 합산하지 않습니다.</p>
      <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>{results.map(r=><dl key={r.mode} style={{flex:'1 1 140px',margin:0,padding:8,border:'1px solid #475569',borderRadius:6}}>
        <dt>{labels[r.mode]}</dt><dd style={{margin:0}}>합성 순손익 {r.netPnl.toFixed(2)} USD</dd>
        <dd style={{margin:0}}>최대 낙폭 {r.maxDrawdownPct.toFixed(2)}%</dd>
        <dd style={{margin:0}}>수수료 {r.fees.toFixed(2)} USD</dd>
        <dd style={{margin:0}}>회차 표본 1 · 손익비 산출 불가</dd>
        <dd style={{margin:0}}>{r.state.closed?'시나리오 종료':'잔여 모의 보유 있음'}</dd>
      </dl>)}</div>
      {adaptive&&<details open><summary style={{minHeight:44,paddingTop:12}}>상황별 정책의 결정·실제 합성 체결·보호 기록</summary>
        <ol style={{maxHeight:340,overflowY:'auto',paddingLeft:24}}>{adaptive.decisions.map((d,i)=><li key={i} style={{marginBottom:10}}>
          <strong>{actions[d.kind]??d.kind}</strong> · {d.reason}<br/>
          <small>처리 수량 {d.quantity} · 잔여 {d.remaining} · 확인된 보호 수량 {d.protectedQty} · 가상 현금 {d.cash.toFixed(2)} USD</small>
        </li>)}</ol>
      </details>}
    </div>}
  </section></>;
}
