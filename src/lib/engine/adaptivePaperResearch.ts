import { planSwingReclaim, SWING_DAY_MS } from './paperSwingReclaim';
import type { Bar } from '../risk/bars';
import { applySlippage } from './paperExecution';
import { ADAPTIVE_PAPER_V1 as P, freshAdaptivePaperSlot, decideAdaptivePaper, acknowledgeAdaptivePaper,
  adaptiveEquity, adaptivePaperCash, type AdaptiveMode, type AdaptiveMarket, type AdaptivePaperState } from './paperAdaptiveSlot';

export const PAPER_ADAPTIVE_RESEARCH_SLOT = Object.freeze({
  id:P.id,label:'상황별 분할·반익절·잔여 보호',version:P.version,status:'SYNTHETIC_RESEARCH',
  reason:'기존 일봉 저점 회복 신호를 재사용하는 독립 합성 PAPER 연구입니다. 운영 계좌·원본 전략에는 적용하지 않습니다.',
});
const start=Date.UTC(2026,3,2,15);
/** Synthetic observations with explicit knowledge times, never market data. */
export function adaptiveResearchFixture(kind:'TREND_REVERSAL'|'WEAK_BOUNCE'='TREND_REVERSAL') {
  const day=Math.floor(start/SWING_DAY_MS)*SWING_DAY_MS;
  const bars:Bar[]=Array.from({length:21},(_,i)=>({openTime:day-(21-i)*SWING_DAY_MS,
    open:100,high:102,low:i===20?98.5:99,close:i===20?101:100,volume:1000}));
  const entry=planSwingReclaim(bars,101,start);
  if(!('stopPrice' in entry)||!entry.stopPrice)throw Error('FIXTURE_ENTRY_INVALID');
  const prices=kind==='WEAK_BOUNCE'?[101,101.5,100.2,96]:[101,101.5,102,108,109.5,107,105,96];
  const frames:AdaptiveMarket[]=prices.map((price,i)=>({provenance:'SYNTHETIC_FIXTURE',
    at:start+i*60_000,priceAt:start+i*60_000,factsAt:start+i*60_000,price,
    signalValid:true,thesisValid:price>98,trend:kind==='WEAK_BOUNCE'&&i>=2?'DOWN':'UP',
    support:99,resistance:108,volatility:.01,spread:.001,liquidNotional:1_000_000}));
  return {provenance:'SYNTHETIC_FIXTURE' as const,at:start,entry:101,stop:entry.stopPrice,frames};
}
export interface AdaptiveResearchResult {
  mode:AdaptiveMode;state:AdaptivePaperState;
  decisions:Array<{at:number;kind:string;reason:string;quantity:number;remaining:number;cash:number;protectedQty:number}>;
  netPnl:number;maxDrawdownPct:number;fees:number;tradeCount:number;winLossRatio:number|null;
  provenance:'SYNTHETIC_FIXTURE';
}
/** Executes the same policy and cumulative fill reducer used by external fixture
 * callers. This matcher is deterministic synthetic cash execution, not an exchange. */
export function runAdaptivePaperResearchSlot(mode:AdaptiveMode='ADAPTIVE',kind:'TREND_REVERSAL'|'WEAK_BOUNCE'='TREND_REVERSAL'):AdaptiveResearchResult {
  const f=adaptiveResearchFixture(kind);
  let s=freshAdaptivePaperSlot(`research-${mode}`,10000,f.at,f.entry,f.stop,mode),event=0;
  const decisions:AdaptiveResearchResult['decisions']=[];
  for(const frame of f.frames){
    for(let step=0;step<8;step++){
      const next=decideAdaptivePaper(s,frame);s=next.state;
      const o=next.decision.intent;
      if(!o){decisions.push({at:frame.at,kind:'WAIT',reason:next.decision.reason,quantity:0,
        remaining:s.sleeve.positions.SYNTHETIC??0,cash:adaptivePaperCash(s),protectedQty:s.protectedQty});break;}
      const protecting=o.kind==='MOVE_STOP',cancel=o.kind==='CANCEL_STOP',buy=o.kind==='ENTER'||o.kind==='ADD';
      const price=protecting?o.price:applySlippage(frame.price,buy?'LONG':'SHORT',P.slippagePct);
      const r=acknowledgeAdaptivePaper(s,{eventId:`fixture-${++event}`,intentId:o.id,expectedVersion:s.version,
        at:frame.at,status:cancel?'CANCELLED':protecting?'ACTIVE':'FILLED',filled:protecting||cancel?0:o.quantity,averagePrice:protecting||cancel?null:price,
        protectedQuantity:protecting?o.quantity:undefined,stopPrice:protecting?o.price:undefined,
        cancelledOrderId:cancel?o.targetProtectionId:undefined,fee:protecting||cancel?0:o.quantity*price*P.feeRate});
      if(r.state===s)throw Error(`SYNTHETIC_REPORT_REJECTED:${r.code}`);
      s=r.state;decisions.push({at:frame.at,kind:o.kind,reason:o.reason,quantity:o.quantity,
        remaining:s.sleeve.positions.SYNTHETIC??0,cash:adaptivePaperCash(s),protectedQty:s.protectedQty});
      if(step===7)throw Error('UNBOUNDED_RESEARCH_TICK');
    }
  }
  const exits=s.log.filter(x=>x.kind==='FILL'&&(x.action==='EXIT'||x.action==='TAKE_HALF'));
  // A single campaign is one observation. No invented distribution or Sharpe.
  return {mode,state:s,decisions,netPnl:adaptiveEquity(s)-s.sleeve.allocated,
    maxDrawdownPct:s.sleeve.maxDrawdownPct,fees:s.sleeve.fees,tradeCount:exits.length,
    winLossRatio:null,provenance:'SYNTHETIC_FIXTURE'};
}
export function compareAdaptivePaperResearch() {
  return {provenance:'SYNTHETIC_FIXTURE' as const,outOfSampleVerified:false,
    note:'같은 합성 가격·진입·위험 예산·비용의 청산 대조입니다. 실측 OOS/수익 검증이 아닙니다.',
    results:(['ALL_OUT','FIXED_SPLIT','ADAPTIVE'] as const).map(mode=>runAdaptivePaperResearchSlot(mode))};
}
