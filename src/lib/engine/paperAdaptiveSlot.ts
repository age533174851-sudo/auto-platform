import { freshSleeve, applyPricedFill, applyRealized, equityOf, type SleeveState } from '../strategies/sleeveLedger';
import { fillBasis } from './fillBasedExit';
import { buildExitPlan } from './exitPlan';
import { checkIntervention } from '../strategies/wedomDiscipline';
import { applySlippage } from './paperExecution';

/** A separate cash-only, integer-lot research policy. Never a production preset. */
export const ADAPTIVE_PAPER_V1 = Object.freeze({
  id:'swing-adaptive-paper-v1', version:'research-1', maxEntries:3, riskFraction:.01,
  feeRate:.0005, slippagePct:.02, maxParticipation:.01, maxVolatility:.04,
  maxSpread:.003, maxPriceAgeMs:60_000, partialAtR:2, trailDistanceR:1,
  maxHoldMs:14*86_400_000,
});
/** Independent +1R research policy; the existing 2R preset remains the default. */
export const HALF_ONE_R_PAPER_V1 = Object.freeze({
  ...ADAPTIVE_PAPER_V1, id:'wedom-half-one-r-paper-v1', version:'research-1', maxEntries:1, partialAtR:1,
});
export type AdaptivePolicyId = 'swing-adaptive-paper-v1'|'wedom-half-one-r-paper-v1';
const policyById=(id:unknown)=>id==null||id===ADAPTIVE_PAPER_V1.id?ADAPTIVE_PAPER_V1
  :id===HALF_ONE_R_PAPER_V1.id?HALF_ONE_R_PAPER_V1:null;
export type AdaptiveAction = 'ENTER'|'ADD'|'TAKE_HALF'|'MOVE_STOP'|'CANCEL_STOP'|'EXIT'|'WAIT';
export type AdaptiveMode = 'ADAPTIVE'|'FIXED_SPLIT'|'ALL_OUT';
export interface AdaptiveMarket {
  provenance:'SYNTHETIC_FIXTURE'; at:number; priceAt:number; price:number;
  factsAt:number; signalValid:boolean; thesisValid:boolean;
  trend:'UP'|'RANGE'|'DOWN'|'UNKNOWN'; support:number|null; resistance:number|null;
  volatility:number|null; spread:number|null; liquidNotional:number|null;
}
export interface AdaptiveIntent {
  id:string; kind:Exclude<AdaptiveAction,'WAIT'>; quantity:number; price:number;
  at:number; filled:number; notional:number; fee:number; reason:string; targetProtectionId?:string;
}
export interface AdaptiveDecision { kind:AdaptiveAction; reason:string; intent:AdaptiveIntent|null; }
export interface AdaptivePaperState {
  /** Missing means the historical 2R policy. Never infer a new policy on restore. */
  policyId?:AdaptivePolicyId;
  halfTake?:{target:number;filled:number}|null;
  id:string; mode:AdaptiveMode; version:number; createdAt:number; evaluatedAt:number; lastEntryAt:number;
  anchor:number; initialStop:number; riskBudget:number; capitalBudget:number;
  plannedQuantity:number;
  /** Reserved attempts consume this limit even if later cancelled without a fill. */
  entries:number; boughtNotional:number; partialTaken:boolean;
  highWater:number; stop:number|null; protectedQty:number; protectionId:string|null;
  protections:Array<{id:string;quantity:number;stop:number}>;
  halt:string|null; exitStarted:boolean; closed:boolean; sleeve:SleeveState; pending:AdaptiveIntent|null;
  lastDecision:{at:number;kind:AdaptiveAction;reason:string}|null;
  reports:string[]; log:Array<{at:number;kind:string;reason:string;quantity:number;action?:AdaptiveAction}>;
}
export interface AdaptiveReport {
  eventId:string; intentId:string; expectedVersion:number; at:number;
  status:'PARTIAL'|'FILLED'|'CANCELLED'|'REJECTED'|'ACTIVE';
  filled:number; averagePrice:number|null; fee:number;
  protectedQuantity?:number; stopPrice?:number; cancelledOrderId?:string;
}
const finite=(x:unknown):x is number=>typeof x==='number'&&Number.isFinite(x);
const copy=(s:AdaptivePaperState):AdaptivePaperState=>JSON.parse(JSON.stringify(s));
const qty=(s:AdaptivePaperState)=>s.sleeve.positions.SYNTHETIC??0;
const avg=(s:AdaptivePaperState)=>s.sleeve.avgPrices?.SYNTHETIC??0;
export const adaptivePaperCash=(s:AdaptivePaperState)=>s.sleeve.allocated+s.sleeve.realizedPnl-s.sleeve.fees-s.sleeve.reservedMargin;
const cashCost=(price:number)=>applySlippage(price,'LONG',ADAPTIVE_PAPER_V1.slippagePct)*(1+ADAPTIVE_PAPER_V1.feeRate);
const netExitPrice=(price:number)=>applySlippage(price,'SHORT',ADAPTIVE_PAPER_V1.slippagePct)*(1-ADAPTIVE_PAPER_V1.feeRate);
const riskCost=(price:number,stop:number)=>cashCost(price)-netExitPrice(stop);

export function freshAdaptivePaperSlot(id:string, capital:number, at:number, entry:number, stop:number,mode:AdaptiveMode='ADAPTIVE',policyId:AdaptivePolicyId=ADAPTIVE_PAPER_V1.id):AdaptivePaperState {
  const policy=policyById(policyId),oneR=policyId===HALF_ONE_R_PAPER_V1.id;
  if(!policy||(oneR&&mode!=='ADAPTIVE'))throw Error('INVALID_RESEARCH_POLICY');
  if(!/^[A-Za-z0-9_-]{1,60}$/.test(id)||![capital,at,entry,stop].every(finite)||capital<=0||at<0||stop<=0||entry<=stop)
    throw Error('INVALID_RESEARCH_PLAN');
  const riskBudget=capital*policy.riskFraction;
  let quantity=Math.floor(Math.min(capital/cashCost(entry),riskBudget/riskCost(entry,stop)));
  if(oneR)quantity=Math.floor(quantity/2)*2;
  if(quantity<(oneR?2:policy.maxEntries))throw Error('INTEGER_LOT_BUDGET_TOO_SMALL');
  if(!['ADAPTIVE','FIXED_SPLIT','ALL_OUT'].includes(mode))throw Error('INVALID_RESEARCH_MODE');
  return {id,mode,version:0,createdAt:at,evaluatedAt:at,lastEntryAt:-1,anchor:entry,initialStop:stop,
    riskBudget,capitalBudget:capital,plannedQuantity:quantity,entries:0,boughtNotional:0,partialTaken:false,
    highWater:entry,stop:null,protectedQty:0,protectionId:null,protections:[],halt:null,exitStarted:false,closed:false,
    ...(oneR?{policyId,halfTake:null}:{}),
    sleeve:freshSleeve({id,label:policy.id,allocated:capital}),pending:null,lastDecision:null,reports:[],log:[]};
}
function validState(s:AdaptivePaperState):boolean {
  if(!s?.sleeve?.positions||!Array.isArray(s.reports)||!Array.isArray(s.log)||!Array.isArray(s.protections))return false;
  const policy=policyById(s.policyId),oneR=s.policyId===HALF_ONE_R_PAPER_V1.id;
  if(!policy)return false;
  if(oneR){
    const half=s.halfTake;
    if(s.mode!=='ADAPTIVE'||s.plannedQuantity%2!==0
      ||(half===null?s.partialTaken:!half||!Number.isSafeInteger(half.target)||half.target<1
        ||!Number.isSafeInteger(half.filled)||half.filled<0||half.filled>half.target
        ||s.partialTaken!==(half.filled===half.target)
        ||(!s.exitStarted&&qty(s)+half.filled!==half.target*2)))return false;
  }else if(s.halfTake!==undefined)return false;
  const action=(v:unknown)=>['ENTER','ADD','TAKE_HALF','MOVE_STOP','CANCEL_STOP','EXIT','WAIT'].includes(v as string);
  const ownId=(v:unknown)=>typeof v==='string'&&v.startsWith(s.id+':')&&/^[A-Za-z0-9:_-]{1,120}$/.test(v);
  const base=typeof s.id==='string'&&/^[A-Za-z0-9_-]{1,60}$/.test(s.id)
    &&typeof s.closed==='boolean'&&typeof s.partialTaken==='boolean'&&typeof s.exitStarted==='boolean'
    &&(s.halt===null||s.halt==='ORDER_REJECTED'||s.halt==='PROTECTION_FAILED')
    &&Number.isSafeInteger(s.version)&&s.version>=0&&[s.createdAt,s.evaluatedAt,s.anchor,s.initialStop,
    s.riskBudget,s.capitalBudget,s.plannedQuantity,s.entries,s.boughtNotional,s.highWater,
    s.sleeve?.allocated,s.sleeve?.realizedPnl,s.sleeve?.fees,s.sleeve?.reservedMargin,
    s.sleeve?.unrealizedPnl,s.sleeve?.peakEquity,s.sleeve?.maxDrawdownPct,qty(s),avg(s)].every(finite)
    &&['ADAPTIVE','FIXED_SPLIT','ALL_OUT'].includes(s.mode)&&s.sleeve.id===s.id&&s.capitalBudget>0&&s.initialStop>0&&s.anchor>s.initialStop
    &&s.createdAt>=0&&s.evaluatedAt>=s.createdAt&&Number.isSafeInteger(s.plannedQuantity)&&s.plannedQuantity>=(oneR?2:3)
    &&(s.lastEntryAt===-1||(finite(s.lastEntryAt)&&s.lastEntryAt>=s.createdAt&&s.lastEntryAt<=s.evaluatedAt))
    &&s.capitalBudget===s.sleeve.allocated&&s.sleeve.fees>=0&&s.boughtNotional>=0&&s.boughtNotional<=s.capitalBudget+1e-7
    &&s.riskBudget>0&&s.riskBudget<=s.capitalBudget*policy.riskFraction+1e-8
    &&Number.isSafeInteger(qty(s))&&qty(s)>=0&&Number.isSafeInteger(s.entries)&&s.entries>=0&&s.entries<=policy.maxEntries
    &&Number.isSafeInteger(s.protectedQty)&&s.protectedQty>=0&&(!s.closed||(qty(s)===0&&s.exitStarted))
    &&s.sleeve.maxDrawdownPct>=0&&s.sleeve.peakEquity>=s.capitalBudget&&(qty(s)===0||avg(s)>0)
    &&Object.keys(s.sleeve.positions).every(key=>key==='SYNTHETIC')
    &&Math.abs(s.sleeve.reservedMargin-qty(s)*avg(s))<1e-7&&adaptivePaperCash(s)>=-1e-7
    &&(qty(s)!==0||s.sleeve.unrealizedPnl===0)
    &&(s.stop===null||(finite(s.stop)&&s.stop>=s.initialStop))
    &&s.protections.every(p=>ownId(p.id)&&Number.isSafeInteger(p.quantity)&&p.quantity>0&&finite(p.stop)&&p.stop>=s.initialStop)
    &&new Set(s.protections.map(p=>p.id)).size===s.protections.length
    &&(s.protectionId===null?s.protectedQty===0:s.protections.some(p=>p.id===s.protectionId&&p.quantity===s.protectedQty&&p.stop===s.stop))
    &&s.reports.every(id=>typeof id==='string'&&/^[A-Za-z0-9:_-]{1,120}$/.test(id))&&new Set(s.reports).size===s.reports.length
    &&(s.lastDecision==null||(action(s.lastDecision.kind)&&finite(s.lastDecision.at)&&s.lastDecision.at<=s.evaluatedAt
      &&typeof s.lastDecision.reason==='string'));
  if(!base)return false;
  const p=s.pending;
  if(p===null)return true;
  if(!p||!ownId(p.id)||!action(p.kind)||(p.kind as string)==='WAIT'||!p.id.endsWith(':'+p.kind)||![p.price,p.at,p.notional,p.fee].every(finite)
    ||p.price<=0||p.at<s.createdAt||p.at>s.evaluatedAt||p.notional<0||p.fee<0
    ||!Number.isSafeInteger(p.quantity)||p.quantity<(p.kind==='CANCEL_STOP'?0:1)
    ||!Number.isSafeInteger(p.filled)||p.filled<0||p.filled>p.quantity
    ||(p.filled===0&&(p.notional!==0||p.fee!==0))||(p.filled>0&&p.notional<=0)
    ||(s.closed&&p.kind!=='CANCEL_STOP'))return false;
  if(oneR&&p.kind==='TAKE_HALF'&&(!s.halfTake
    ||p.quantity-p.filled!==s.halfTake.target-s.halfTake.filled))return false;
  if(p.kind==='CANCEL_STOP')return p.quantity===0&&s.protections.some(x=>x.id===p.targetProtectionId&&x.stop===p.price);
  if(p.targetProtectionId!==undefined)return false;
  if(p.kind==='MOVE_STOP')return p.filled===0&&p.quantity===qty(s)&&p.price>=s.initialStop;
  return p.kind==='ENTER'?qty(s)===p.filled:p.kind==='ADD'?qty(s)>p.filled:p.quantity<=qty(s)+p.filled;
}
/** Stops cover the remaining position's paid fees/funding and prospective exit costs.
 * Realized profit is not used to lower this protection below the remaining cost basis. */
export function adaptiveBreakEven(s:AdaptivePaperState):number|null {
  if(!validState(s)||qty(s)<=0)return null;
  return (avg(s)+s.sleeve.fees/qty(s))/netExitPrice(1);
}
export function decideAdaptivePaper(s:AdaptivePaperState,m:AdaptiveMarket):{state:AdaptivePaperState;decision:AdaptiveDecision} {
  const wait=(reason:string)=>({state:s,decision:{kind:'WAIT' as const,reason,intent:null}});
  if(!validState(s))return wait('STATE_REQUIRED — 연구 상태를 확인하지 못했습니다');
  const policy=policyById(s.policyId)!,oneR=s.policyId===HALF_ONE_R_PAPER_V1.id;
  if(m?.provenance!=='SYNTHETIC_FIXTURE'||!finite(m.at)||m.at<s.evaluatedAt)
    return wait('DATA_REQUIRED — 신선한 가격·해당 시점의 판단 자료 필요');
  if(s.pending)return wait('PENDING_REPORT — 기존 의도의 누적 체결/보호 응답 대기');
  if(s.closed){
    if(!s.protections.length)return wait('CLOSED — 보유 종료와 보호 정리를 확인했습니다');
    const n=copy(s),old=n.protections[0];n.version++;n.evaluatedAt=m.at;
    n.pending={id:`${n.id}:${n.version}:CANCEL_STOP`,kind:'CANCEL_STOP',quantity:0,price:old.stop,
      targetProtectionId:old.id,at:m.at,filled:0,notional:0,fee:0,reason:'보유 종료 확인 뒤 이 슬롯의 보호 주문 1개만 정리'};
    n.log.push({at:m.at,kind:'CANCEL_STOP',reason:n.pending.reason,quantity:0});
    n.lastDecision={at:m.at,kind:'CANCEL_STOP',reason:n.pending.reason};
    return {state:n,decision:{kind:'CANCEL_STOP',reason:n.pending.reason,intent:n.pending}};
  }
  if(![m.priceAt,m.price].every(finite)||m.priceAt>m.at||m.at-m.priceAt>ADAPTIVE_PAPER_V1.maxPriceAgeMs||m.price<=0)
    return wait('DATA_REQUIRED — 신선한 가격·해당 시점의 판단 자료 필요');
  const factsReady=finite(m.factsAt)&&m.factsAt<=m.at;
  const n=copy(s),position=qty(n),price=m.price;n.version++;
  n.evaluatedAt=m.at;n.highWater=Math.max(n.highWater,price);
  n.sleeve.unrealizedPnl=position*(price-avg(n));n.sleeve=applyRealized(n.sleeve,0);
  const waitMarked=(reason:string)=>{
    const last=s.lastDecision;
    if(n.evaluatedAt===s.evaluatedAt&&n.highWater===s.highWater&&n.sleeve.unrealizedPnl===s.sleeve.unrealizedPnl
      &&n.sleeve.peakEquity===s.sleeve.peakEquity&&n.sleeve.maxDrawdownPct===s.sleeve.maxDrawdownPct
      &&last?.kind==='WAIT'&&last.at===m.at&&last.reason===reason)return wait(reason);
    n.lastDecision={at:m.at,kind:'WAIT',reason};
    return {state:n,decision:{kind:'WAIT' as const,reason,intent:null}};
  };
  const issue=(kind:Exclude<AdaptiveAction,'WAIT'>,quantity:number,orderPrice:number,reason:string)=>{
    n.pending={id:`${n.id}:${n.version}:${kind}`,kind,quantity,price:orderPrice,at:m.at,filled:0,notional:0,fee:0,reason};
    if(kind==='ENTER'||kind==='ADD'){n.entries++;n.lastEntryAt=m.at;}
    if(kind==='EXIT')n.exitStarted=true;
    n.lastDecision={at:m.at,kind,reason};
    n.log.push({at:m.at,kind,reason,quantity});return {state:n,decision:{kind,reason,intent:n.pending}};
  };
  const holding=fillBasis({avgPrice:avg(n),filledQty:position,settled:true});
  const old=n.protections.find(p=>p.id!==n.protectionId);
  if(position>0){
    if(!holding.ok)return wait('FILL_BASIS_REQUIRED — 실제 누적 체결가·수량 확인 필요');
    if(n.exitStarted||n.halt||(factsReady&&m.thesisValid===false)||price<=(n.stop??n.initialStop)||m.at-n.createdAt>=ADAPTIVE_PAPER_V1.maxHoldMs)
      return issue('EXIT',position,price,n.exitStarted?'청산 회차 진행 중 — 남은 확인 수량만 청산':n.halt?'보호/체결 실패 뒤 추가 진입 금지·보유 위험 축소':factsReady&&m.thesisValid===false?'진입 구조 훼손 — 잔여 청산':price<=(n.stop??n.initialStop)?'확인된 손절/추적 가격 도달':'최대 보유 기간 도달');
    if(old){
      const r=issue('CANCEL_STOP',0,old.stop,'새 보호의 활성 확인·영속 기록 뒤 이전 보호 1개만 정리');
      r.state.pending!.targetProtectionId=old.id;return r;
    }
    // Facts cannot authorize entries, discretionary exits or trailing when their
    // knowledge time is unusable. Owned protection still uses confirmed fills
    // and a fresh price, independently of those entry/market fact gates.
    if(!factsReady){
      const costStop=n.partialTaken&&n.mode==='ADAPTIVE'?adaptiveBreakEven(n):n.initialStop;
      if(!finite(costStop)||costStop<=0)return wait('COST_BASIS_REQUIRED — 잔여 수량의 비용 본전 가격을 확인하지 못했습니다');
      const desired=Math.max(n.stop??n.initialStop,costStop);
      if(desired>=price)return issue('EXIT',position,price,'확인된 잔여 수량의 비용 본전 보호 가격 도달');
      if(!n.protectionId||n.protectedQty!==position||n.stop==null||desired>n.stop+1e-8)
        return issue('MOVE_STOP',position,desired,'판단 자료 미확인 — 실제 잔여 수량의 기존 손절·확인된 비용 보호 우선');
      return wait('DATA_REQUIRED — 신선한 가격·해당 시점의 판단 자료 필요');
    }
    const risk=avg(n)-n.initialStop;
    if(n.mode==='ADAPTIVE'&&m.trend==='DOWN'&&price<avg(n)&&price>=n.highWater-risk*.5)
      return issue('EXIT',position,price,'하락 국면의 약반등 — 손실 확대 전 잔여 청산');
    // A terminal partial fill first resizes protection at the old stop. Cost BE
    // is allowed only after the entire saved half target has actually filled.
    if(oneR&&(!n.protectionId||n.protectedQty!==position)){
      const costStop=n.partialTaken?adaptiveBreakEven(n):n.initialStop;
      if(!finite(costStop)||costStop<=0)return waitMarked('COST_BASIS_REQUIRED — 잔여 수량의 비용 본전 가격을 확인하지 못했습니다');
      let stop=Math.max(n.stop??n.initialStop,costStop);
      if(n.partialTaken&&m.trend==='UP')stop=Math.max(stop,n.highWater-risk*policy.trailDistanceR);
      if(stop>=price)return issue('EXIT',position,price,'확인된 잔여 수량의 비용 본전 보호 가격 도달');
      return issue('MOVE_STOP',position,stop,n.partialTaken?'절반 누적 체결 완료 — 잔여 수량과 비용 본전 보호 확인':'절반 목표 미완료 — 실제 잔여 수량만 기존 손절로 보호');
    }
    if(oneR&&risk<=0)return waitMarked('RISK_BASIS_REQUIRED — 실제 평균 체결가와 초기 손절 사이의 양수 R이 필요합니다');
    const plan=buildExitPlan({side:'LONG',entryPrice:avg(n),stopPrice:n.initialStop,quantity:position,
      partialLadder:[{atR:policy.partialAtR,closePct:50}],qtyStep:1,minQty:1});
    const target=plan.orders.find(o=>o.kind==='PARTIAL_TP');
    if((n.mode==='ALL_OUT'&&price>=avg(n)+risk*2)||(n.mode==='FIXED_SPLIT'&&n.partialTaken&&price>=avg(n)+risk*3))
      return issue('EXIT',position,price,n.mode==='ALL_OUT'?'동일 진입·비용 대조군 — 2R 전량 청산':'고정 분할 대조군 — 잔량 3R 청산');
    if(oneR&&!n.partialTaken&&price>=avg(n)+risk*policy.partialAtR){
      if(!n.halfTake){
        if(position%2!==0)return waitMarked('DATA_REQUIRED — 정수 수량의 정확한 절반을 체결할 수량 단위가 필요합니다');
        n.halfTake={target:position/2,filled:0};
      }
      return issue('TAKE_HALF',n.halfTake.target-n.halfTake.filled,price,'+1R 도달 — 저장된 절반 목표의 미체결 잔량만 익절 후보');
    }
    if(!oneR&&!n.partialTaken&&n.mode!=='ALL_OUT'&&target&&((n.mode==='ADAPTIVE'&&finite(m.resistance)&&price>=m.resistance&&price>avg(n)+risk*.5)||price>=target.price))
      return issue('TAKE_HALF',target.quantity!,price,'사전 R 목표 또는 확인된 저항 도달 — 절반 익절 후보');
    let desired=n.initialStop;
    if(n.partialTaken&&n.mode==='ADAPTIVE'){
      desired=Math.max(desired,adaptiveBreakEven(n)!);
      if(m.trend==='UP')desired=Math.max(desired,n.highWater-risk*ADAPTIVE_PAPER_V1.trailDistanceR);
    }
    desired=Math.max(desired,n.stop??n.initialStop);
    if(desired>=price)return issue('EXIT',position,price,'비용 반영 본절/추적 보호 가격에 도달해 잔여 청산');
    if(!n.protectionId||n.protectedQty!==position||n.stop==null||desired>n.stop+1e-8){
      if(!checkIntervention('LONG',n.stop??n.initialStop,desired).allowed)return wait('STOP_WIDENING_BLOCKED');
      return issue('MOVE_STOP',position,desired,n.partialTaken?'실제 부분체결 뒤 잔량·비용으로 본절/추적 보호 재계산':'실제 체결가·수량을 기준으로 최초 보호 확인');
    }
  }
  if(!factsReady)return wait('DATA_REQUIRED — 신선한 가격·해당 시점의 판단 자료 필요');
  const canEnter=m.signalValid===true&&m.thesisValid===true&&m.trend==='UP'&&finite(m.support)&&price>=m.support
    &&finite(m.volatility)&&m.volatility>0&&m.volatility<=ADAPTIVE_PAPER_V1.maxVolatility
    &&finite(m.spread)&&m.spread>=0&&m.spread<=ADAPTIVE_PAPER_V1.maxSpread&&finite(m.liquidNotional)&&m.liquidNotional>0;
  if(!canEnter||n.halt||n.exitStarted||n.partialTaken||n.entries>=policy.maxEntries||n.lastEntryAt===m.at
    ||(position>0&&(price<avg(n)||n.protectedQty!==position)))
    return waitMarked('추가 진입 대기 — 추세·지지·유동성·변동성·보호·분할 한도 확인');
  // Never recycle realized profits or released stop risk into a larger budget.
  // The original stop/capital cap remains conservative; no adds after profit-taking.
  const reserved=position*Math.max(0,avg(n)-netExitPrice(n.initialStop))+n.sleeve.fees;
  const base=Math.floor(n.plannedQuantity/policy.maxEntries);
  let amount=Math.floor(Math.min(base,(n.riskBudget-reserved)/riskCost(price,n.initialStop),
    adaptivePaperCash(n)/cashCost(price),(n.capitalBudget-n.boughtNotional)/cashCost(price),
    m.liquidNotional!*ADAPTIVE_PAPER_V1.maxParticipation/cashCost(price)));
  if(oneR)amount=Math.floor(amount/2)*2;
  if(amount<1)return waitMarked('추가 진입 금지 — 남은 총 위험·현금·유동성 예산 부족');
  return issue(position?'ADD':'ENTER',amount,price,position?'추세·지지 유지와 남은 위험 예산 확인 — 계획된 다음 분할':'기존 확정 신호와 사전 예산으로 첫 분할');
}

/** Only explicit cumulative reports change cash, ownership or protection. A caller
 * must durably CAS this snapshot before applying any external effect. No live adapter exists. */
export function acknowledgeAdaptivePaper(s:AdaptivePaperState,r:AdaptiveReport):{state:AdaptivePaperState;code:string} {
  const unchanged=(code:string)=>({state:s,code});
  if(!validState(s))return unchanged('STATE_REQUIRED');
  if(s.reports.includes(r.eventId))return unchanged('DUPLICATE_REPORT');
  const o=s.pending;
  if(!o||r.intentId!==o.id||r.expectedVersion!==s.version)return unchanged('STALE_REPORT');
  if(!/^[A-Za-z0-9:_-]{1,120}$/.test(r.eventId)||s.reports.length>=256||!finite(r.at)||r.at<o.at
    ||![r.filled,r.fee].every(finite)||!Number.isSafeInteger(r.filled)||r.filled<o.filled||r.filled>o.quantity||r.fee<o.fee)
    return unchanged('INVALID_REPORT');
  if(!['PARTIAL','FILLED','CANCELLED','REJECTED','ACTIVE'].includes(r.status))return unchanged('INVALID_REPORT');
  const n=copy(s),pending=n.pending!;
  if(o.kind==='CANCEL_STOP'){
    if(r.status!=='CANCELLED'||r.cancelledOrderId!==o.targetProtectionId||r.filled!==0||r.fee!==0||r.averagePrice!==null)
      return unchanged('CANCELLATION_READBACK_REQUIRED');
    n.protections=n.protections.filter(p=>p.id!==o.targetProtectionId);
    if(n.protectionId===o.targetProtectionId){n.protectionId=null;n.protectedQty=0;}
    n.pending=null;
  }else if(o.kind==='MOVE_STOP'){
    if(r.status==='ACTIVE'&&r.filled===0&&r.averagePrice===null&&r.protectedQuantity===o.quantity&&r.stopPrice===o.price&&r.fee===0){
      n.stop=o.price;n.protectedQty=o.quantity;n.protectionId=o.id;n.pending=null;
      n.protections.push({id:o.id,quantity:o.quantity,stop:o.price});
    }else if(r.status==='REJECTED'&&r.filled===0&&r.fee===0&&r.averagePrice===null){n.halt='PROTECTION_FAILED';n.pending=null;}
    else return unchanged('PROTECTION_READBACK_REQUIRED');
  }else{
    if(r.status==='ACTIVE'||(r.status==='FILLED'&&r.filled!==o.quantity))return unchanged('INVALID_REPORT');
    const delta=r.filled-o.filled,fee=r.fee-o.fee;
    const knownTerminal=delta===0&&fee===0&&r.averagePrice===null&&['FILLED','CANCELLED','REJECTED'].includes(r.status);
    const notional=knownTerminal?o.notional:r.filled*(r.averagePrice??0);
    if(delta===0&&(notional!==o.notional||fee!==0))return unchanged('FILL_CORRECTION_REQUIRED');
    if(delta>0){
      const price=(notional-o.notional)/delta,buy=o.kind==='ENTER'||o.kind==='ADD';
      const limit=applySlippage(o.price,buy?'LONG':'SHORT',ADAPTIVE_PAPER_V1.slippagePct);
      if(!finite(price)||price<=0||(buy?price>limit+1e-8:price<limit-1e-8)
        ||fee>delta*price*ADAPTIVE_PAPER_V1.feeRate+1e-8
        ||(buy?delta*price+fee>adaptivePaperCash(n)+1e-8:delta>qty(n)))return unchanged('FILL_CONTRACT_VIOLATION');
      const peak=n.sleeve.peakEquity,drawdown=n.sleeve.maxDrawdownPct;
      n.sleeve=applyPricedFill(n.sleeve,'SYNTHETIC',buy?delta:-delta,price,fee).state;
      // The ledger accounts for realized cash/ownership. Mark the remaining
      // position in the same transaction before observing equity: retaining the
      // entire pre-close unrealized PnL would count the realized portion twice.
      n.sleeve={...n.sleeve,peakEquity:peak,maxDrawdownPct:drawdown,
        reservedMargin:qty(n)*avg(n),unrealizedPnl:qty(n)*(o.price-avg(n))};
      n.sleeve=applyRealized(n.sleeve,0);
      if(buy)n.boughtNotional+=delta*price+fee;
      if(o.kind==='TAKE_HALF'){
        if(n.policyId===HALF_ONE_R_PAPER_V1.id){
          if(!n.halfTake||n.halfTake.filled+delta>n.halfTake.target)return unchanged('HALF_TARGET_REQUIRED');
          n.halfTake.filled+=delta;n.partialTaken=n.halfTake.filled===n.halfTake.target;
        }else n.partialTaken=true;
      }
      pending.filled=r.filled;pending.notional=notional;pending.fee=r.fee;
      n.log.push({at:r.at,kind:'FILL',action:o.kind,reason:o.reason,quantity:delta});
    }
    if(['FILLED','CANCELLED','REJECTED'].includes(r.status)){
      n.pending=null;if(r.status==='REJECTED')n.halt='ORDER_REJECTED';
    }
    if(qty(n)===0&&(qty(s)>0||o.kind==='EXIT'||o.kind==='TAKE_HALF')&&n.pending==null)n.closed=true;
  }
  n.version++;n.evaluatedAt=Math.max(n.evaluatedAt,r.at);n.reports.push(r.eventId);
  n.log.push({at:r.at,kind:o.kind==='MOVE_STOP'?r.status:'REPORT',reason:r.status,quantity:r.filled});
  return {state:n,code:o.kind==='MOVE_STOP'?(n.halt?'PROTECTION_FAILED':'PROTECTED'):
    o.kind==='CANCEL_STOP'?'STOP_CANCELLED':n.closed?'POSITION_CLOSED':r.status};
}

/** A cumulative, already settled research funding/carry charge. Never inferred from price. */
export function recordAdaptiveCarry(s:AdaptivePaperState,total:number):AdaptivePaperState {
  if(!finite(total)||total<0||!validState(s))throw Error('INVALID_CARRY');
  // Carry is zero for the cash-only demo. Explicit event ingestion is required
  // before a funding/borrow adapter could promote this policy to another market.
  if(total!==0)throw Error('CARRY_ADAPTER_REQUIRED');
  return s;
}
export const adaptiveEquity=(s:AdaptivePaperState)=>equityOf(s.sleeve);

export interface AdaptivePaperStore {
  load(id:string):Promise<AdaptivePaperState>;
  compareAndSwap(id:string,version:number,next:AdaptivePaperState):Promise<boolean>;
}
/** Emit an executable intent only after durable snapshot CAS. Replaying a wake
 * while an intent is pending returns WAIT; its existing ID must be reconciled. */
export async function reserveAdaptivePaperDecision(id:string,m:AdaptiveMarket,store:AdaptivePaperStore) {
  const before=await store.load(id);
  if(before.id!==id)throw Error('SLOT_ID_MISMATCH');
  const next=decideAdaptivePaper(before,m);
  // Unchanged reducer results intentionally preserve reference identity.
  if(next.state===before)return next;
  if(!await store.compareAndSwap(id,before.version,next.state))return {
    state:before,decision:{kind:'WAIT' as const,reason:'CAS_CONFLICT — 다른 실행이 먼저 기록했습니다',intent:null},
  };
  return next;
}
/** A lost response can replay the same durable event ID. The caller never
 * credits a fill from an intent, failed write, or a stale snapshot. */
export async function commitAdaptivePaperReport(id:string,r:AdaptiveReport,store:AdaptivePaperStore) {
  const before=await store.load(id);
  if(before.id!==id)throw Error('SLOT_ID_MISMATCH');
  const next=acknowledgeAdaptivePaper(before,r);
  if(next.state===before)return next;
  if(!await store.compareAndSwap(id,before.version,next.state))return {state:before,code:'CAS_CONFLICT'};
  return next;
}
