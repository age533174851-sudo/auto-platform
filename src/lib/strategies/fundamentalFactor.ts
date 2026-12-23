/** Cash equities research preset. No candle, ATR, crypto leverage or LIVE gate. */
export const FINANCIAL_FACTOR_V1 = Object.freeze({
  id: 'equity-financial-factor', version: 'research-1',
  minRoe: 0.10, maxDebtAssets: 0.50, maxStatementAgeDays: 200,
  maxNames: 5, maxNameWeight: 0.20, cashReserve: 0.10,
  maxParticipation: 0.01, maxDrawdownPct: 20,
  quoteMaxAgeMs: 60 * 60_000, feePct: 0.05, slippagePct: 0.05,
});
export interface FactorSecurity {
  id: string; symbol: string; listedAt: number; delistedAt: number | null;
  knownAt: number; currency: 'USD'; kind: 'COMMON_STOCK'; lotSize: number;
}
export interface FinancialVintage {
  id: string; periodEnd: number; originalPublishedAt: number;
  versionPublishedAt: number; ingestedAt: number; revision: number; asReported: boolean;
  netIncomeTtm: number | null; equity: number | null; assets: number | null;
  debt: number | null; operatingCashFlowTtm: number | null;
}
export interface FactorQuote {
  id: string; price: number; at: number; knownAt: number;
  averageDailyDollarVolume: number; basis: 'RAW_UNADJUSTED';
}
export interface FactorAction {
  id: string; securityId: string; effectiveAt: number; knownAt: number;
  kind: 'SPLIT' | 'DIVIDEND' | 'DELIST_CASH' | 'UNSUPPORTED';
  value: number | null; confirmed: boolean;
  /** DIVIDEND is a cash settlement event, never an ex-date cash assumption. */
  receipts?: Array<{ slotId: string; reference: string; entitledQuantity: number;
    entitlementAt: number; settledAt: number; knownAt: number;
    /** Actual USD cash after withholding/cash charges, from the account statement. */
    netCash: number; confirmed: boolean }>;
}
export interface FactorDataset {
  provenance: 'SYNTHETIC_FIXTURE' | 'REAL_PIT'; at: number;
  regularSession: boolean; calendarKnown: boolean;
  universe: { asOf: number; knownAt: number; complete: boolean;
    includesDelisted: boolean; members: FactorSecurity[] };
  statements: FinancialVintage[]; quotes: FactorQuote[];
  actions: FactorAction[]; actionsCompleteThrough: number;
}
export interface FactorTarget { id: string; symbol: string; weight: number; roe: number; }
export interface FactorPlan {
  code: 'REBALANCE' | 'NOT_DUE' | 'WAIT_MARKET_CLOSED' | 'DATA_REQUIRED';
  quarter: string; targets: FactorTarget[]; reasons: string[];
}
export const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
export function factorQuarter(at: number): string {
  const d = new Date(at);
  return d.getUTCFullYear() + '-Q' + (Math.floor(d.getUTCMonth() / 3) + 1);
}
export function factorQuote(data: FactorDataset, id: string): FactorQuote | null {
  return data.quotes.filter(q => q.id === id && finite(q.at) && finite(q.knownAt)
    && q.at <= q.knownAt && q.knownAt <= data.at && data.at - q.at <= FINANCIAL_FACTOR_V1.quoteMaxAgeMs
    && finite(q.price) && q.price > 0 && q.basis === 'RAW_UNADJUSTED'
    && finite(q.averageDailyDollarVolume) && q.averageDailyDollarVolume > 0)
    .sort((a,b) => b.at - a.at)[0] ?? null;
}
export function planFinancialFactor(data: FactorDataset | null, lastQuarter: string | null): FactorPlan {
  const quarter = data && finite(data.at) ? factorQuarter(data.at) : 'UNKNOWN';
  const result = (code: FactorPlan['code'], reasons: string[], targets: FactorTarget[] = []): FactorPlan =>
    ({ code, quarter, targets, reasons });
  if (!data || !finite(data.at) || data.at <= 0 || !data.calendarKnown)
    return result('DATA_REQUIRED', ['시점별 재무정보·거래일 달력 연결 필요']);
  if (!data.regularSession) return result('WAIT_MARKET_CLOSED', ['미국 정규장 거래 세션 대기']);
  const u = data.universe;
  if (!u || !u.complete || !u.includesDelisted || !finite(u.asOf) || !finite(u.knownAt)
    || u.asOf > data.at || u.knownAt > data.at || !u.members?.length
    || !Array.isArray(data.statements) || !Array.isArray(data.quotes)
    || !Array.isArray(data.actions) || !finite(data.actionsCompleteThrough) || data.actionsCompleteThrough < data.at)
    return result('DATA_REQUIRED', ['당시 유니버스(상장폐지 포함)·기업행위 이력의 완전성 필요']);
  if (lastQuarter === quarter) return result('NOT_DUE', ['이번 분기 리밸런싱 완료']);
  const reasons: string[] = [], ranked: FactorTarget[] = [], ids = new Set<string>();
  for (const member of u.members) {
    if (!finite(member.knownAt) || !finite(member.listedAt) || member.knownAt > data.at
      || (member.delistedAt != null && !finite(member.delistedAt))) {
      if (finite(member.knownAt) && member.knownAt > data.at) continue;
      reasons.push('유니버스 시점 불명확: ' + member.id); continue;
    }
    if (ids.has(member.id)) { reasons.push('종목 식별자 중복: ' + member.id); continue; }
    ids.add(member.id);
    if (member.listedAt > data.at || (member.delistedAt != null && member.delistedAt <= data.at)) continue;
    if (!/^[A-Z0-9_-]+$/.test(member.id) || !member.symbol || member.kind !== 'COMMON_STOCK'
      || member.currency !== 'USD' || !Number.isSafeInteger(member.lotSize) || member.lotSize < 1) {
      reasons.push('지원되는 USD 보통주/매매 단위 정보 필요: ' + member.id); continue;
    }
    // A later restatement cannot replace the vintage that was actually public.
    const known = data.statements.filter(f => f.id === member.id && finite(f.ingestedAt) && f.ingestedAt <= data.at);
    if (known.some(f => !f.asReported || !finite(f.periodEnd) || !finite(f.originalPublishedAt)
      || !finite(f.versionPublishedAt) || f.periodEnd > f.originalPublishedAt
      || f.originalPublishedAt > f.versionPublishedAt || f.versionPublishedAt > f.ingestedAt
      || !Number.isSafeInteger(f.revision) || f.revision < 0
      || (f.revision === 0 && f.originalPublishedAt !== f.versionPublishedAt)
      || (f.revision > 0 && f.originalPublishedAt === f.versionPublishedAt))) {
      reasons.push('발표/수정본 계보 확인 필요: ' + member.id); continue;
    }
    const f = known.sort((a,b) => b.periodEnd - a.periodEnd
      || b.versionPublishedAt - a.versionPublishedAt || b.revision - a.revision)[0];
    if (!f || data.at - f.periodEnd > FINANCIAL_FACTOR_V1.maxStatementAgeDays * 86_400_000
      || ![f.netIncomeTtm,f.equity,f.assets,f.debt,f.operatingCashFlowTtm].every(finite)
      || f.assets! <= 0 || f.equity! <= 0 || f.debt! < 0) {
      reasons.push('누락/오래된 재무정보: ' + member.id); continue;
    }
    const roe = f.netIncomeTtm! / f.equity!;
    if (f.netIncomeTtm! <= 0 || roe < FINANCIAL_FACTOR_V1.minRoe
      || f.debt! / f.assets! > FINANCIAL_FACTOR_V1.maxDebtAssets || f.operatingCashFlowTtm! <= 0) continue;
    if (!factorQuote(data, member.id)) { reasons.push('원시 주가/유동성 시점 확인 필요: ' + member.id); continue; }
    ranked.push({ id:member.id,symbol:member.symbol,weight:0,roe });
  }
  if (reasons.length) return result('DATA_REQUIRED', reasons);
  const chosen = ranked.sort((a,b) => b.roe - a.roe || a.id.localeCompare(b.id))
    .slice(0,FINANCIAL_FACTOR_V1.maxNames);
  const weight = chosen.length ? Math.min(FINANCIAL_FACTOR_V1.maxNameWeight,
    (1 - FINANCIAL_FACTOR_V1.cashReserve) / chosen.length) : 0;
  return result('REBALANCE', ['공개 당시 ROE/부채/영업현금흐름 기준 분기 재조정'],
    chosen.map(s => ({ ...s,weight })));
}
