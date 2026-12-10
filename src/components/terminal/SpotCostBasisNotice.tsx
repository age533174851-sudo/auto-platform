import React from 'react';
import type {SpotCostBasis} from '@/lib/markets/costBasis';

/** Read-only evidence for the returned history, not a full-account performance claim. */
export function SpotCostBasisNotice({basis}:{basis:SpotCostBasis}) {
  const incomplete=basis.feeComplete!==true||basis.costComplete!==true;
  const fees=Object.entries(basis.feesByAsset??{}).map(([asset,amount])=>`${amount} ${asset}`).join(' · ');
  return <div style={{fontSize:10,color:incomplete?'#F59E0B':'#94A3B8',overflowWrap:'anywhere'}}>
    <div>{incomplete?'순손익 불완전 · 수수료 환산 또는 원가 근거 미확인':'조회 체결 범위 기준 · 전체 이력 미확인'}</div>
    <div>원수수료: {fees||(basis.feeComplete===true?'조회 체결에서 0':'확인 불가')}{basis.quoteAsset?` · 견적통화 ${basis.quoteAsset}`:''}</div>
  </div>;
}
