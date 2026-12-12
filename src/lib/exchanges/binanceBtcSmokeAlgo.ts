// Binance BTCUSDT one-way TESTNET smoke protection only. Transport is bound to
// demo-fapi by binanceFutures; these IDs are never ordinary (orderId) IDs.
import { venueIdOf } from './losslessJson';

export interface SmokeAlgoRef {
  algoId: string; clientAlgoId: string; kind: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
  closeSide: 'BUY' | 'SELL'; trigger: number;
}

export type FlatProof = { ok: boolean; found: boolean; qty?: number | null };

type SmokeTransport = {
  send(args: Record<string, string | number>): Promise<unknown>;
  list(): Promise<{ success: boolean; orders: unknown[] }>;
  cancel(algoId: string): Promise<unknown>;
};

export const BTC_SMOKE_SYMBOL = 'BTCUSDT';
export const isBtcSmokeClientId = (id: unknown): id is string =>
  typeof id === 'string' && /^smo-[a-zA-Z0-9]{10}BTCUSD[SP]0$/.test(id);
const algoIdOf = (id: unknown): string | null => {
  const value = venueIdOf(id);
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : null;
};
const numberOf = (value: unknown): number | null => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export type SmokeAlgoSpec = Omit<SmokeAlgoRef, 'algoId'>;

function validSpec(spec: SmokeAlgoSpec) {
  return isBtcSmokeClientId(spec.clientAlgoId)
    && spec.clientAlgoId.endsWith(spec.kind === 'STOP_MARKET' ? 'S0' : 'P0')
    && (spec.kind === 'STOP_MARKET' || spec.kind === 'TAKE_PROFIT_MARKET')
    && (spec.closeSide === 'BUY' || spec.closeSide === 'SELL')
    && numberOf(spec.trigger) !== null;
}

function matching(row: unknown, ref: SmokeAlgoRef) {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  return algoIdOf(r.algoId) === ref.algoId && r.clientAlgoId === ref.clientAlgoId
    && r.symbol === BTC_SMOKE_SYMBOL && r.side === ref.closeSide && r.orderType === ref.kind
    && r.algoStatus === 'NEW' && r.algoType === 'CONDITIONAL' && r.positionSide === 'BOTH'
    && (r.closePosition === true || r.closePosition === 'true')
    && r.workingType === 'MARK_PRICE' && numberOf(r.triggerPrice) === ref.trigger;
}

function identityRow(row: unknown) {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>, id = algoIdOf(r.algoId);
  return id && typeof r.clientAlgoId === 'string' && r.clientAlgoId.length > 0
    && r.symbol === BTC_SMOKE_SYMBOL ? { id, clientId: r.clientAlgoId } : null;
}

export function binanceBtcSmokeAlgo(transport: SmokeTransport) {
  async function place(spec: SmokeAlgoSpec): Promise<
    { state: 'ACK'; ref: SmokeAlgoRef } | { state: 'NOT_SENT' | 'UNKNOWN'; ref: null }
  > {
    if (!validSpec(spec)) return { state: 'NOT_SENT', ref: null };
    try {
      const raw = await transport.send({
        algoType: 'CONDITIONAL', symbol: BTC_SMOKE_SYMBOL, side: spec.closeSide,
        positionSide: 'BOTH', type: spec.kind, triggerPrice: spec.trigger,
        workingType: 'MARK_PRICE', closePosition: 'true', clientAlgoId: spec.clientAlgoId,
      });
      const ack = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const algoId = algoIdOf(ack.algoId);
      if (!algoId || ack.clientAlgoId !== spec.clientAlgoId || ack.symbol !== BTC_SMOKE_SYMBOL) {
        return { state: 'UNKNOWN', ref: null };
      }
      return { state: 'ACK', ref: { ...spec, algoId } };
    } catch {
      // Could have arrived after a lost response. Never fallback/resubmit here.
      return { state: 'UNKNOWN', ref: null };
    }
  }

  async function readBook() {
    try {
      const r = await transport.list();
      if (r?.success !== true || !Array.isArray(r.orders)) return null;
      const rows = new Map<string, { clientId: string; raw: unknown }>();
      const clients = new Set<string>();
      for (const raw of r.orders) {
        const row = identityRow(raw);
        if (!row || rows.has(row.id) || clients.has(row.clientId)) return null;
        rows.set(row.id, { clientId: row.clientId, raw });
        clients.add(row.clientId);
      }
      return rows;
    } catch { return null; }
  }

  async function readBack(ref: SmokeAlgoRef): Promise<'VERIFIED' | 'MISSING' | 'UNKNOWN'> {
    if (!validSpec(ref) || algoIdOf(ref.algoId) !== ref.algoId) return 'UNKNOWN';
    const b = await readBook();
    if (!b) return 'UNKNOWN';
    const exact = b.get(ref.algoId);
    if (!exact) return [...b.values()].some(r => r.clientId === ref.clientAlgoId) ? 'UNKNOWN' : 'MISSING';
    return matching(exact.raw, ref) ? 'VERIFIED' : 'UNKNOWN';
  }

  // Recover a lost ACK only by exact client identity and trigger from the
  // scoped signed book. This is a GET, never another submission.
  async function recover(spec: SmokeAlgoSpec): Promise<SmokeAlgoRef | null> {
    if (!validSpec(spec)) return null;
    const book = await readBook();
    if (!book) return null;
    for (const [algoId, row] of book) {
      if (row.clientId !== spec.clientAlgoId) continue;
      const ref = { ...spec, algoId };
      return matching(row.raw, ref) ? ref : null;
    }
    return null;
  }

  async function cancelAfterFlat(
    ref: SmokeAlgoRef, readPosition: () => Promise<FlatProof>,
  ): Promise<'ABSENT' | 'CANCELLED' | 'PRESENT' | 'UNKNOWN' | 'NOT_FLAT'> {
    try {
      if (!validSpec(ref) || algoIdOf(ref.algoId) !== ref.algoId) return 'UNKNOWN';
      const before = await readBook();
      if (!before) return 'UNKNOWN';
      const exact = before.get(ref.algoId);
      if (!exact) {
        return [...before.values()].some(r => r.clientId === ref.clientAlgoId) ? 'UNKNOWN' : 'ABSENT';
      }
      if (!matching(exact.raw, ref)) return 'UNKNOWN';
      const p = await readPosition();
      if (p?.ok !== true || p.found !== false || p.qty !== 0) return 'NOT_FLAT';
      try { await transport.cancel(ref.algoId); } catch { /* readback, not ACK, decides */ }
      const after = await readBook();
      if (!after) return 'UNKNOWN';
      if (after.has(ref.algoId) || [...after.values()].some(r => r.clientId === ref.clientAlgoId)) return 'PRESENT';
      return 'CANCELLED';
    } catch { return 'UNKNOWN'; }
  }

  return { place, readBack, recover, cancelAfterFlat };
}

export interface SmokeAlgoRecord {
  stop: SmokeAlgoRef | null;
  takeProfit: SmokeAlgoRef | null;
  stopSpec: SmokeAlgoSpec | null;
  takeProfitSpec: SmokeAlgoSpec | null;
}

/** Durable expected IDs come before writes. An uncertain POST is never retried. */
export async function attachBtcSmokeAlgo(
  api: ReturnType<typeof binanceBtcSmokeAlgo>, stopSpec: SmokeAlgoSpec, takeProfitSpec: SmokeAlgoSpec | null,
  persist: (record: SmokeAlgoRecord) => Promise<boolean>,
) {
  const record: SmokeAlgoRecord = { stop: null, takeProfit: null, stopSpec, takeProfitSpec };
  if (!await persist({ ...record })) return { record, stop: 'UNKNOWN', takeProfit: 'UNKNOWN' } as const;

  const attach = async (spec: SmokeAlgoSpec) => {
    const r = await api.place(spec);
    const ref = r.state === 'ACK' ? r.ref : r.state === 'UNKNOWN' ? await api.recover(spec) : null;
    if (!ref) return { ref, evidence: 'UNKNOWN' } as const;
    return { ref, evidence: await api.readBack(ref) };
  };
  const sl = await attach(stopSpec);
  record.stop = sl.ref;
  // Never add a TP while the stop still lacks venue proof.
  const tp = sl.evidence === 'VERIFIED' && takeProfitSpec ? await attach(takeProfitSpec) : null;
  record.takeProfit = tp?.ref ?? null;
  return { record, stop: sl.evidence, takeProfit: tp?.evidence ?? 'UNKNOWN' };
}
