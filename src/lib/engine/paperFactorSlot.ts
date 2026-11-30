import { FINANCIAL_FACTOR_V1 as P, factorQuote, factorQuarter, finite, planFinancialFactor,
  type FactorDataset, type FactorTarget } from '../strategies/fundamentalFactor';
import { freshSleeve, applyPricedFill, applyRealized, applyFill, equityOf,
  type SleeveState } from '../strategies/sleeveLedger';
import { canSpend } from '../strategies/ledger';
import { paperFeeRate } from './paperPlan';
import { applySlippage } from './paperExecution';

export interface FactorOrder {
  clientOrderId: string; securityId: string; side: 'BUY' | 'SELL';
  quantity: number; limitPrice: number; expiresAt: number;
  filled: number; notional: number; fee: number;
}
export interface FactorReport {
  clientOrderId: string; status: 'OPEN' | 'PARTIAL' | 'FILLED' | 'REJECTED' | 'CANCELLED';
  filled: number; averagePrice: number | null; fee: number;
}
export interface FactorState {
  id: string; version: number; asOf: number; sleeve: SleeveState; lastQuarter: string | null;
  batch: { quarter: string; equity: number; targets: FactorTarget[];
    remaining: Array<{ id: string; side: 'BUY' | 'SELL' }>; number: number; failed: boolean } | null;
  pending: FactorOrder | null; actions: string[];
  /** A confirmed fill can outlive its quote. Sleeve marks are stale while set. */
  valuationRequired?: string | null;
  ledger: Array<{ id: string; securityId: string; quantity: number; price: number;
    fee: number; realized: number; at: number; kind: string }>;
}
/** Implementations must durably compare version AND persist the entire snapshot atomically. */
export interface FactorStore {
  load(id: string): Promise<FactorState>;
  compareAndSwap(id: string, version: number, next: FactorState): Promise<boolean>;
}
/** Deliberately no production exchange adapter. This contract is synthetic PAPER only. */
export interface FactorBroker {
  kind: 'SYNTHETIC_STOCK_PAPER';
  lookup(id: string): Promise<FactorReport | 'NOT_FOUND' | 'UNKNOWN'>;
  /** Must enforce client ID uniqueness, limit price, quantity and expiry on every call. */
  submit(order: Readonly<FactorOrder>): Promise<FactorReport>;
}
export function freshFactorSlot(id: string, cash: number): FactorState {
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(id) || !finite(cash) || cash <= 0) throw Error('Invalid slot allocation');
  return { id,version:0,asOf:0,sleeve:freshSleeve({id,label:P.id,allocated:cash}),lastQuarter:null,
    batch:null,pending:null,actions:[],ledger:[],valuationRequired:null };
}
export const factorCash = (s: FactorState): number => s.sleeve.allocated
  + s.sleeve.realizedPnl - s.sleeve.fees - s.sleeve.reservedMargin;
function buyBudgets(s: FactorState, name: string, weight: number, markPrice: number) {
  const equity=equityOf(s.sleeve);
  return {
    spendable:Math.max(0,factorCash(s)-Math.max(0,equity)*P.cashReserve),
    nameBudget:Math.max(0,Math.min(s.batch!.equity,equity)*weight
      -(s.sleeve.positions[name]??0)*markPrice),
  };
}
function mark(s: FactorState, d: FactorDataset): string | null {
  let cost = 0, unrealized = 0;
  for (const [id,qty] of Object.entries(s.sleeve.positions)) {
    if (!finite(qty) || qty < 0) return 'INVALID_OWNERSHIP';
    if (!qty) continue;
    const avg = s.sleeve.avgPrices?.[id], q = factorQuote(d,id);
    if (!finite(avg) || avg <= 0 || !q) return 'HOLDING_PRICE_REQUIRED:' + id;
    cost += qty * avg; unrealized += qty * (q.price - avg);
  }
  s.sleeve = applyRealized({...s.sleeve,reservedMargin:cost,unrealizedPnl:unrealized},0);
  s.valuationRequired=null;
  return factorCash(s) < -1e-7 ? 'NEGATIVE_CASH' : null;
}
function actions(s: FactorState, d: FactorDataset): string | null {
  if (!finite(d.actionsCompleteThrough) || d.actionsCompleteThrough < d.at) return 'CORPORATE_ACTION_HISTORY_REQUIRED';
  if (d.actions.some(a=>!a.id || !finite(a.effectiveAt) || !finite(a.knownAt))) return 'INVALID_CORPORATE_ACTION';
  const due = d.actions.filter(a => a.effectiveAt <= d.at && !s.actions.includes(a.id))
    .sort((a,b) => a.effectiveAt - b.effectiveAt || a.id.localeCompare(b.id));
  if (new Set(d.actions.map(a=>a.id)).size !== d.actions.length) return 'DUPLICATE_CORPORATE_ACTION';
  for (const a of due) {
    if (!a.id || !finite(a.knownAt) || !finite(a.effectiveAt) || a.knownAt > d.at || !a.confirmed)
      return 'CORPORATE_ACTION_CONFIRMATION_REQUIRED';
    if (a.kind === 'DIVIDEND') {
      const receipts=a.receipts?.filter(r=>r.slotId===s.id)??[], receipt=receipts[0];
      if (receipts.length!==1 || !receipt.confirmed || typeof receipt.reference!=='string' || !receipt.reference.trim()
        || !Number.isSafeInteger(receipt.entitledQuantity) || receipt.entitledQuantity<0
        || ![receipt.entitlementAt,receipt.settledAt,receipt.knownAt,receipt.netCash,a.value].every(finite)
        || receipt.entitlementAt>a.effectiveAt || receipt.settledAt<a.effectiveAt
        || receipt.settledAt>receipt.knownAt || receipt.knownAt>d.at
        || a.value!<0 || receipt.netCash<0 || receipt.netCash>receipt.entitledQuantity*a.value!+1e-7)
        return 'DIVIDEND_ENTITLEMENT_AND_CASH_RECEIPT_REQUIRED';
      if (s.ledger.some(e=>e.kind==='DIVIDEND' && e.id===receipt.reference)) return 'DUPLICATE_DIVIDEND_CASH_RECEIPT';
      // Entitlement can survive selling every share; current ownership is not evidence.
      s.sleeve=applyRealized(s.sleeve,receipt.netCash);
      s.ledger.push({id:receipt.reference,securityId:a.securityId,quantity:receipt.entitledQuantity,
        price:a.value!,fee:0,realized:receipt.netCash,at:d.at,kind:'DIVIDEND'});
      s.actions.push(a.id);continue;
    }
    const qty = s.sleeve.positions[a.securityId] ?? 0;
    if (qty > 0) {
      if (a.effectiveAt <= s.asOf) return 'LATE_CORPORATE_ACTION_HISTORY_REQUIRES_RECONCILIATION';
      if (s.pending) return 'PENDING_ORDER_CORPORATE_ACTION_REQUIRES_RECONCILIATION';
      if (!finite(a.value) || a.value < 0) return 'CORPORATE_ACTION_VALUE_REQUIRED';
      const avg = s.sleeve.avgPrices?.[a.securityId];
      if (!finite(avg) || avg <= 0) return 'COST_BASIS_REQUIRED';
      if (a.kind === 'SPLIT') {
        if (a.value <= 0 || !Number.isSafeInteger(qty * a.value)) return 'FRACTIONAL_SPLIT_SETTLEMENT_REQUIRED';
        s.sleeve = {...s.sleeve,positions:{...s.sleeve.positions,[a.securityId]:qty * a.value},
          avgPrices:{...s.sleeve.avgPrices,[a.securityId]:avg / a.value}};
      } else if (a.kind === 'DELIST_CASH') {
        s.sleeve = a.value > 0 ? applyPricedFill(s.sleeve,a.securityId,-qty,a.value).state
          : applyRealized(applyFill(s.sleeve,a.securityId,-qty),-qty * avg);
        if (s.batch) return 'REBALANCE_REVIEW_AFTER_DELIST';
      } else return 'UNSUPPORTED_CORPORATE_ACTION';
      s.ledger.push({id:a.id,securityId:a.securityId,quantity:qty,price:a.value,fee:0,
        realized:a.kind === 'DELIST_CASH' ? qty*(a.value-avg) : 0,
        at:d.at,kind:a.kind});
    }
    s.actions.push(a.id);
  }
  return null;
}
function reconcile(s: FactorState, r: FactorReport, data: FactorDataset): string | null {
  const o = s.pending!;
  if (r.clientOrderId !== o.clientOrderId || !['OPEN','PARTIAL','FILLED','REJECTED','CANCELLED'].includes(r.status)
    || !finite(r.filled) || r.filled < o.filled || r.filled > o.quantity || !Number.isSafeInteger(r.filled)
    || !finite(r.fee) || r.fee < o.fee || (r.filled > 0 && (!finite(r.averagePrice) || r.averagePrice <= 0))
    || (r.status === 'FILLED' && r.filled !== o.quantity)) return 'INVALID_BROKER_REPORT';
  const notional = r.filled * (r.averagePrice ?? 0), delta = r.filled - o.filled;
  const fee = r.fee - o.fee;
  if (!delta && (notional !== o.notional || fee !== 0)) return 'FILL_CORRECTION_REQUIRES_RECONCILIATION';
  if (delta > 0) {
    const price = (notional - o.notional) / delta;
    if (!finite(price) || price <= 0 || (o.side === 'BUY' && price > o.limitPrice + 1e-8)
      || (o.side === 'SELL' && price < o.limitPrice - 1e-8)
      || fee > delta * price * paperFeeRate(P.feePct) + 1e-7) return 'LIMIT_OR_FEE_CONTRACT_VIOLATION';
    if (o.side === 'BUY' && delta * price + fee > factorCash(s) + 1e-7) return 'INSUFFICIENT_CASH';
    if (o.side === 'SELL' && delta > (s.sleeve.positions[o.securityId] ?? 0)) return 'INSUFFICIENT_OWNERSHIP';
    const {peakEquity,maxDrawdownPct}=s.sleeve;
    const fill = applyPricedFill(s.sleeve,o.securityId,o.side === 'BUY' ? delta : -delta,price,fee);
    // The shared ledger adds realized PnL before marking remaining holdings.
    // Preserve historical metrics until that mark, never count both gains.
    s.sleeve = {...fill.state,peakEquity,maxDrawdownPct};
    // Reserve full cash cost, never futures margin or unrealized proceeds.
    s.sleeve.reservedMargin = Object.entries(s.sleeve.positions).reduce((v,[id,q])=>v+q*(s.sleeve.avgPrices?.[id]??0),0);
    s.ledger.push({id:o.clientOrderId+':'+r.filled,securityId:o.securityId,quantity:o.side==='BUY'?delta:-delta,
      price,fee,realized:fill.realized,at:data.at,kind:'FILL'});
  }
  o.filled=r.filled; o.notional=notional; o.fee=r.fee;
  if (['FILLED','REJECTED','CANCELLED'].includes(r.status)) {
    if (r.status !== 'FILLED') s.batch!.failed=true;
    s.pending=null;
  }
  // Persist confirmed fills even when residual quotes are missing. The prior
  // mark stays explicitly stale; a duplicate report can refresh it later.
  s.valuationRequired=mark(s,data);
  return null;
}
export interface FactorTick { code: string; reason: string; state: FactorState | null; }
/** One bounded decision/order per invocation. Restart uses durable pending intent + cumulative fills. */
export async function runFactorSlot(id: string, data: FactorDataset | null, store: FactorStore,
  broker: FactorBroker | null): Promise<FactorTick> {
  const result = (code:string,reason:string,state:FactorState|null=null):FactorTick=>({code,reason,state});
  if (!broker || broker.kind !== 'SYNTHETIC_STOCK_PAPER' || data?.provenance !== 'SYNTHETIC_FIXTURE')
    return result('DATA_REQUIRED','미국 주식 PIT 재무 데이터와 주식 PAPER 체결 어댑터 연결 필요');
  const original = await store.load(id), s: FactorState = JSON.parse(JSON.stringify(original));
  if (s.id !== id || s.sleeve.id !== id || !Number.isSafeInteger(s.version)
    || !finite(data.at) || data.at < s.asOf || !finite(s.asOf)
    || ![s.sleeve.allocated,s.sleeve.realizedPnl,s.sleeve.fees,s.sleeve.reservedMargin,
      s.sleeve.unrealizedPnl,s.sleeve.maxDrawdownPct,s.sleeve.peakEquity].every(finite)
    || s.sleeve.allocated <= 0 || s.sleeve.fees < 0) return result('DATA_REQUIRED','SLOT_STATE_INVALID');
  let version=original.version, committed=original;
  const save = async(code:string,reason:string):Promise<FactorTick>=>{
    s.version=version+1;s.asOf=data.at;
    if (!await store.compareAndSwap(id,version,s)) return result('RETRY','다른 실행이 먼저 상태를 기록했습니다');
    version=s.version;committed=JSON.parse(JSON.stringify(s));
    return result(code,reason,committed);
  };
  // Recovery reads do not require a new trading signal or a market-open claim.
  if (s.pending) {
    const actionBlock = data.actions.some(a=>a.effectiveAt<=data.at && !s.actions.includes(a.id)
      && a.securityId===s.pending!.securityId);
    if (actionBlock) return result('RECOVERY_PENDING','기업행위와 미확정 체결의 선후 대조 필요',original);
    try {
      let r=await broker.lookup(s.pending.clientOrderId);
      if (r === 'UNKNOWN') return result('RECOVERY_PENDING','주문 조회 불명확 — 재제출 보류',original);
      if (r === 'NOT_FOUND') {
        if (s.pending.filled>0) return result('RECOVERY_PENDING',
          'CONFIRMED_FILL_WITH_MISSING_ORDER — 기록된 부분체결이 있으므로 재전송하지 않습니다',original);
        if (!data.calendarKnown || !data.regularSession || !finite(data.at) || data.at > s.pending.expiresAt || actionBlock)
          return result('RECOVERY_PENDING','미접수 주문 만료/장외/기업행위 — 제출하지 않고 복구 대기',original);
        if (s.pending.side === 'BUY') {
          const fresh=planFinancialFactor(data,null), target=fresh.targets.find(t=>t.id===s.pending!.securityId);
          const planned=s.batch?.targets.find(t=>t.id===s.pending!.securityId);
          if (fresh.code !== 'REBALANCE' || fresh.quarter !== s.batch?.quarter || !target || !planned
            || Math.abs(target.weight-planned.weight)>1e-9)
            return result('RECOVERY_PENDING','예약 후 진입 근거 변경 — 새 전송은 보류하고 기존 주문만 대조합니다',original);
          // This is a new submission, not fill recovery. Reuse the reservation
          // budgets against current holdings; keep the existing intent immutable.
          const markError=mark(s,data), quote=factorQuote(data,s.pending.securityId);
          if (markError || !quote) return result('RECOVERY_PENDING',markError??'ENTRY_QUOTE_REQUIRED',original);
          if (s.sleeve.maxDrawdownPct>=P.maxDrawdownPct)
            return save('RISK_BLOCKED','MAX_DRAWDOWN — 예약 후 낙폭 한도 초과, 신규 전송 보류');
          const {spendable,nameBudget}=buyBudgets(s,s.pending.securityId,target.weight,quote.price);
          if (s.pending.quantity*s.pending.limitPrice*(1+paperFeeRate(P.feePct))>Math.min(spendable,nameBudget)+1e-7
            || s.pending.quantity*quote.price>nameBudget+1e-7)
            return save('RISK_BLOCKED','BUY_BUDGET_CHANGED — 현재 현금·종목 예산으로 예약 주문을 전송할 수 없습니다');
          if (s.pending.quantity*s.pending.limitPrice>quote.averageDailyDollarVolume*P.maxParticipation+1e-7)
            return save('RISK_BLOCKED','LIQUIDITY_CHANGED — 예약 후 유동성 참여 한도 초과');
        }
        // Revalidation is an authorization decision. A losing CAS must stop
        // before broker I/O, not discover the race after an order was sent.
        const authorized=await save('SUBMISSION_AUTHORIZED','기존 의도의 전송 권한을 영속 확인했습니다');
        if (authorized.code==='RETRY') return authorized;
        r=await broker.submit(s.pending);
      }
      const error=reconcile(s,r,data);
      if (error) return result('RECOVERY_PENDING',error,committed);
      return save(s.pending?'PARTIAL_OR_OPEN':s.batch?.failed?'ORDER_FAILED':'ORDER_RECORDED',
        r.status+(s.valuationRequired?' · VALUATION_REQUIRED: '+s.valuationRequired:''));
    } catch { return result('RECOVERY_PENDING','주문 응답 유실 — 기존 clientOrderId로 조회 필요',committed); }
  }
  const corporateError=actions(s,data);
  if (corporateError) return result('DATA_REQUIRED',corporateError,original);
  const markError=mark(s,data);
  if (markError) return result('DATA_REQUIRED',markError,original);
  if (s.batch && s.batch.quarter !== factorQuarter(data.at)) {
    s.batch=null;
    return save('REPLAN_REQUIRED','분기 변경 — 기존 체결은 보존하고 미제출 목표를 다시 평가합니다');
  }
  if (s.batch?.failed) return result('ORDER_FAILED','부분 체결/거절을 대조한 뒤 새 분기 계획이 필요합니다',original);
  if (!s.batch) {
    const plan=planFinancialFactor(data,s.lastQuarter);
    if (plan.code !== 'REBALANCE') return save(plan.code,plan.reasons.join(' · '));
    const targets = new Map(plan.targets.map(t=>[t.id,t]));
    const names=[...new Set([...Object.keys(s.sleeve.positions),...targets.keys()])].sort();
    const reductions:string[]=[], additions:string[]=[], eq=equityOf(s.sleeve);
    for (const name of names) {
      const q=factorQuote(data,name); if (!q) return result('DATA_REQUIRED','HOLDING_PRICE_REQUIRED:'+name,original);
      const owned=s.sleeve.positions[name]??0, target=targets.get(name)?.weight??0;
      (owned*q.price > eq*target ? reductions : additions).push(name);
    }
    s.batch={quarter:plan.quarter,equity:eq,targets:plan.targets,
      remaining:[...reductions.map(id=>({id,side:'SELL' as const})),...additions.map(id=>({id,side:'BUY' as const}))],number:0,failed:false};
    return save('PLANNED','공개 재무 기준 분기 목표 확정 — 매도 체결 후 현금 범위에서 매수');
  }
  if (!data.regularSession || !data.calendarKnown) return result('WAIT_MARKET_CLOSED','정규장 대기',original);
  if (!s.batch.remaining.length) {
    s.lastQuarter=s.batch.quarter;s.batch=null;
    return save('REBALANCED','분기 주문·체결·수수료 기록 완료');
  }
  const step=s.batch.remaining[0], name=step.id, q=factorQuote(data,name);
  const member=data.universe.members.find(m=>m.id===name);
  if (!q || !member || !Number.isSafeInteger(member.lotSize) || member.lotSize<1
    || (member.delistedAt!=null && member.delistedAt<=data.at)) return result('DATA_REQUIRED','주가/상장/매매 단위 재확인 필요',original);
  const owned=s.sleeve.positions[name]??0, weight=s.batch.targets.find(t=>t.id===name)?.weight??0;
  const desired=Math.floor(s.batch.equity*weight/q.price/member.lotSize)*member.lotSize;
  const side=desired<owned?'SELL':'BUY', price=applySlippage(q.price,side==='BUY'?'LONG':'SHORT',P.slippagePct);
  let quantity=Math.abs(desired-owned);
  // Price changes cannot turn a planned reduction into an early buy.
  if (side !== step.side) quantity=0;
  if (side==='BUY') {
    const fresh=planFinancialFactor(data,null);
    if (fresh.code !== 'REBALANCE') return result('DATA_REQUIRED',fresh.reasons.join(' · '),original);
    const target=fresh.targets.find(t=>t.id===name);
    if (!target || Math.abs(target.weight-weight)>1e-9) {
      s.batch=null;
      return save('REPLAN_REQUIRED','공개 재무/유니버스 변경으로 진입 근거가 달라져 미제출 매수를 재평가합니다');
    }
    if (s.sleeve.maxDrawdownPct>=P.maxDrawdownPct) quantity=0;
    const {spendable,nameBudget}=buyBudgets(s,name,weight,q.price);
    quantity=Math.min(quantity,Math.floor(Math.min(spendable,nameBudget)/(price*(1+paperFeeRate(P.feePct)))/member.lotSize)*member.lotSize);
    if (quantity && !canSpend([{strategyId:id,budgetUsd:spendable,usedUsd:0}],id,quantity*price*(1+paperFeeRate(P.feePct))).ok)
      return result('RISK_BLOCKED','슬롯 현금 예산 초과',original);
  }
  quantity=Math.min(quantity,Math.floor(q.averageDailyDollarVolume*P.maxParticipation/price/member.lotSize)*member.lotSize);
  s.batch.remaining.shift();s.batch.number++;
  if (!quantity) return save('WAIT','목표 수량/현금/유동성/낙폭 한도로 신규 주문 없음');
  s.pending={clientOrderId:`${id}:${s.batch.quarter}:${original.version+1}:${s.batch.number}`,securityId:name,side,quantity,
    limitPrice:price,expiresAt:data.at+5*60_000,filled:0,notional:0,fee:0};
  return save('ORDER_RESERVED','주문 의도를 먼저 영속 기록했습니다 — 다음 회차에 조회·제출');
}
