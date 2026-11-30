import { FINANCIAL_FACTOR_V1 } from '../strategies/fundamentalFactor';
import { runFactorSlot, type FactorBroker, type FactorStore } from './paperFactorSlot';
import type { FactorDataset } from '../strategies/fundamentalFactor';
import { PAPER_HALF_SPOT_V1, runHalfSpotPaper, openHalfSpotPaper } from './paperHalfSpot';
import type { HalfSpotScope, HalfSpotQuote, HalfSpotPaperBroker, HalfSpotEntryReceipt } from './paperHalfSpot';
export { PAPER_HALF_SPOT_V1, runHalfSpotPaper, openHalfSpotPaper };
/** Explicit isolated execution registry; never injected into existing bots/entry gates. */
export const PAPER_EXECUTION_SLOTS = [PAPER_HALF_SPOT_V1] as const;
export function openPaperExecutionSlot(strategyId:string,sb:unknown,scope:Omit<HalfSpotScope,'positionId'>,
  fill:HalfSpotEntryReceipt,initialStop:string) {
  if(strategyId!==PAPER_HALF_SPOT_V1.id)throw Error('Unknown PAPER execution strategy');
  return openHalfSpotPaper(sb,scope,fill,initialStop);
}
export function runPaperExecutionSlot(strategyId:string,sb:unknown,scope:HalfSpotScope,
  quote:HalfSpotQuote,broker:HalfSpotPaperBroker|null) {
  if(strategyId!==PAPER_HALF_SPOT_V1.id)throw Error('Unknown PAPER execution strategy');
  return runHalfSpotPaper(sb,scope,quote,broker);
}
export { PAPER_ADAPTIVE_RESEARCH_SLOT, runAdaptivePaperResearchSlot, compareAdaptivePaperResearch,
  PAPER_HALF_ONE_R_RESEARCH_SLOT, runHalfOneRPaperResearchSlot } from './adaptivePaperResearch';

/** Non-chart research dispatch; never registered as a USDM/Exact100X entry signal. */
export const PAPER_RESEARCH_SLOTS = [{
  ...FINANCIAL_FACTOR_V1,
  label:'주식 재무 팩터 · 분기 리밸런싱',
  status:'DATA_REQUIRED' as const,
  provenance:'오프라인 합성 fixture 검증 · 운영 데이터 미연결',
  reason:'발표 시점별 재무정보·상장폐지 포함 유니버스·기업행위·배당 권리/순입금 장부와 주식 PAPER 체결 어댑터가 필요합니다.',
}];
export async function runPaperResearchSlot(strategyId: string, slotId: string,
  data: FactorDataset | null, store: FactorStore, broker: FactorBroker | null) {
  if (strategyId !== FINANCIAL_FACTOR_V1.id) throw Error('Unknown research strategy');
  return runFactorSlot(slotId,data,store,broker);
}
