import { PAPER_RESEARCH_SLOTS } from '../../lib/engine/paperResearchSlots';
import PaperAdaptiveResearchSlot from './PaperAdaptiveResearchSlot';

export default function PaperResearchSlots() {
  return <aside aria-label="독립 PAPER 연구 전략" style={{padding:12,border:'1px solid #475569',borderRadius:8,marginTop:12}}>
    {PAPER_RESEARCH_SLOTS.map(slot=><div key={slot.id}>
      <strong>{slot.label}</strong> <span role="status">{slot.status} · 데이터 연결 필요</span>
      <p>{slot.reason}</p>
      <p>{slot.version} 연구 프리셋 · ROE ≥ {slot.minRoe*100}% · 부채/자산 ≤ {slot.maxDebtAssets*100}%
        {' · '}영업현금흐름 양수 · 종목당 최대 {slot.maxNameWeight*100}% · 현금 최소 {slot.cashReserve*100}%</p>
      <small>{slot.provenance} · 실제 주식 자동매매 가동 전</small>
    </div>)}
    <PaperAdaptiveResearchSlot />
  </aside>;
}
