import { planSwingReclaim, SWING_DAY_MS } from './paperSwingReclaim';
import type { Bar } from '../risk/bars';
import { applySlippage } from './paperExecution';
import { ADAPTIVE_PAPER_V1 as P, HALF_ONE_R_PAPER_V1 as H, freshAdaptivePaperSlot, decideAdaptivePaper, acknowledgeAdaptivePaper,
  adaptiveEquity, adaptivePaperCash, type AdaptiveMode, type AdaptiveMarket, type AdaptivePaperState } from './paperAdaptiveSlot';

export const PAPER_ADAPTIVE_RESEARCH_SLOT = Object.freeze({
  id:P.id,label:'상황별 분할·반익절·잔여 보호',version:P.version,status:'SYNTHETIC_RESEARCH',
  reason:'기존 일봉 저점 회복 신호를 재사용하는 독립 합성 PAPER 연구입니다. 운영 계좌·원본 전략에는 적용하지 않습니다.',
});
export const PAPER_HALF_ONE_R_RESEARCH_SLOT = Object.freeze({
  id:H.id,label:'+1R 반익반본 · 독립 PAPER 연구',version:H.version,status:'SYNTHETIC_RESEARCH',
  reason:'실제 절반 목표의 누적 합성 체결 완료 뒤에만 잔여 수량을 비용 본전으로 보호합니다. 운영 봇에는 적용하지 않습니다.',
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
  decisions:Array<{at:number;kind:string;reason:string;quantity:number;remaining:number;cash:number;protectedQty:number;
    halfTarget?:number|null;halfFilled?:number;stop?:number|null}>;
  netPnl:number;maxDrawdownPct:number;fees:number;tradeCount:number;winLossRatio:number|null;
  provenance:'SYNTHETIC_FIXTURE';
  sampleCount?:1;outOfSampleVerified?:false;
}
/** Executes the same policy and cumulative fill reducer used by external fixture
 * callers. This matcher is deterministic synthetic cash execution, not an exchange. */
export function runAdaptivePaperResearchSlot(mode:AdaptiveMode='ADAPTIVE',kind:'TREND_REVERSAL'|'WEAK_BOUNCE'='TREND_REVERSAL'):AdaptiveResearchResult {
  return runResearch(mode,kind,false);
}
export function runHalfOneRPaperResearchSlot():AdaptiveResearchResult {
  return runResearch('ADAPTIVE','TREND_REVERSAL',true);
}
function runResearch(mode:AdaptiveMode,kind:'TREND_REVERSAL'|'WEAK_BOUNCE',oneR:boolean):AdaptiveResearchResult {
  const f=adaptiveResearchFixture(kind);
  if(oneR)f.frames=[101,105,106,103,97].map((price,i)=>({...f.frames[0],
    price,at:f.at+i*60_000,priceAt:f.at+i*60_000,factsAt:f.at+i*60_000,thesisValid:price>98,resistance:999999}));
  let s=freshAdaptivePaperSlot(oneR?'research-half-one-r':`research-${mode}`,10000,f.at,f.entry,f.stop,mode,oneR?H.id:P.id),event=0,partialSimulated=false;
  const decisions:AdaptiveResearchResult['decisions']=[];
  const record=(at:number,kind:string,reason:string,quantity:number)=>decisions.push({at,kind,reason,quantity,
    remaining:s.sleeve.positions.SYNTHETIC??0,cash:adaptivePaperCash(s),protectedQty:s.protectedQty,
    ...(oneR?{halfTarget:s.halfTake?.target??null,halfFilled:s.halfTake?.filled??0,stop:s.stop}:{})});
  for(const frame of f.frames){
    for(let step=0;step<8;step++){
      const next=decideAdaptivePaper(s,frame);s=next.state;
      const o=next.decision.intent;
      if(!o){record(frame.at,'WAIT',next.decision.reason,0);break;}
      const protecting=o.kind==='MOVE_STOP',cancel=o.kind==='CANCEL_STOP',buy=o.kind==='ENTER'||o.kind==='ADD';
      const price=protecting?o.price:applySlippage(frame.price,buy?'LONG':'SHORT',P.slippagePct);
      if(oneR&&o.kind==='TAKE_HALF'&&!partialSimulated){
        if(o.quantity<=1)throw Error('SYNTHETIC_PARTIAL_LOT_REQUIRED');
        // Explicit synthetic reports: price contact alone never credits a fill.
        const report={intentId:o.id,at:frame.at,filled:1,averagePrice:price,fee:price*P.feeRate};
        const partial=acknowledgeAdaptivePaper(s,{...report,eventId:`fixture-${++event}`,expectedVersion:s.version,status:'PARTIAL'});
        if(partial.state===s)throw Error(`SYNTHETIC_REPORT_REJECTED:${partial.code}`);
        s=partial.state;
        record(frame.at,'TAKE_HALF_PARTIAL','합성 부분 체결 1개 — 절반 목표 미완료, 본전 이동 대기',1);
        const cancelled=acknowledgeAdaptivePaper(s,{...report,eventId:`fixture-${++event}`,expectedVersion:s.version,status:'CANCELLED'});
        if(cancelled.state===s)throw Error(`SYNTHETIC_REPORT_REJECTED:${cancelled.code}`);
        s=cancelled.state;
        record(frame.at,'HALF_CANCELLED','미체결 잔량 취소 확인 — 보호 수량 갱신 후 남은 목표만 재시도',0);
        partialSimulated=true;continue;
      }
      const r=acknowledgeAdaptivePaper(s,{eventId:`fixture-${++event}`,intentId:o.id,expectedVersion:s.version,
        at:frame.at,status:cancel?'CANCELLED':protecting?'ACTIVE':'FILLED',filled:protecting||cancel?0:o.quantity,averagePrice:protecting||cancel?null:price,
        protectedQuantity:protecting?o.quantity:undefined,stopPrice:protecting?o.price:undefined,
        cancelledOrderId:cancel?o.targetProtectionId:undefined,fee:protecting||cancel?0:o.quantity*price*P.feeRate});
      if(r.state===s)throw Error(`SYNTHETIC_REPORT_REJECTED:${r.code}`);
      s=r.state;record(frame.at,o.kind,o.reason,o.quantity);
      if(step===7)throw Error('UNBOUNDED_RESEARCH_TICK');
    }
  }
  const exits=s.log.filter(x=>x.kind==='FILL'&&(x.action==='EXIT'||x.action==='TAKE_HALF'));
  // A single campaign is one observation. No invented distribution or Sharpe.
  return {mode,state:s,decisions,netPnl:adaptiveEquity(s)-s.sleeve.allocated,
    maxDrawdownPct:s.sleeve.maxDrawdownPct,fees:s.sleeve.fees,tradeCount:exits.length,
    winLossRatio:null,provenance:'SYNTHETIC_FIXTURE',...(oneR?{sampleCount:1 as const,outOfSampleVerified:false as const}:{})};
}
export function compareAdaptivePaperResearch() {
  return {provenance:'SYNTHETIC_FIXTURE' as const,outOfSampleVerified:false,
    note:'같은 합성 가격·진입·위험 예산·비용의 청산 대조입니다. 실측 OOS/수익 검증이 아닙니다.',
    results:(['ALL_OUT','FIXED_SPLIT','ADAPTIVE'] as const).map(mode=>runAdaptivePaperResearchSlot(mode))};
}
