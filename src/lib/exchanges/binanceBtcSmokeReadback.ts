// Local #914 candidate. Queries only named BTCUSDT TESTNET orders/trades.
// The factory in binanceFutures binds this transport to signed demo GETs.
// No order submission, cancellation, account changes or ledger writes.
import { protectiveClientOrderId } from '../engine/orderOwnership';
import { btcSmokeCheckpointPlan, btcSmokeCheckpointStillCurrent } from '../smoke/binanceBtcSmokeCheckpoint';
import {
  btcSmokeReceiptIdOf, isBtcSmokeReceiptScope, verifyBtcSmokeReceipt, verifyBtcSmokeRoundTrip,
  type BtcReceiptScope, type BtcReceiptInput, type BtcReceiptEvidence,
} from '../smoke/binanceBtcSmokeReceipt';

type ReadPath = '/fapi/v1/order' | '/fapi/v1/algoOrder' | '/fapi/v1/userTrades';
type ReadTransport = (path: ReadPath, params: Record<string, string | number>) => Promise<unknown>;
export type BtcSmokeReadTarget =
  | { kind: 'ENTRY'; orderId?: unknown }
  | { kind: 'EXIT'; orderId?: unknown; clientOrderId: string }
  | { kind: 'ALGO_EXIT'; algoId?: unknown; purpose: 'STOP_LOSS' | 'TAKE_PROFIT' };
type InternalRead = { input?: BtcReceiptInput; evidence: BtcReceiptEvidence; requests: number };
export type BtcSmokeReadEvidence = BtcReceiptEvidence | ReturnType<typeof verifyBtcSmokeRoundTrip>;
export type BtcSmokeInterruptedRead =
  | { code: 'CHECKPOINT_UNCONFIRMED' | 'LEASE_ACTIVE' | 'EXIT_INTENT_UNCONFIRMED'
      | 'CHECKPOINT_RECHECK_UNAVAILABLE' | 'CHECKPOINT_CHANGED'; requests: number }
  | { code: 'RECONCILE_ONLY'; state: 'ENTERING' | 'CLOSING'; requests: number;
      entry: BtcReceiptEvidence; exit?: BtcReceiptEvidence; roundTrip?: BtcSmokeReadEvidence;
      missingExitIntent: boolean; positionAndBooksConfirmed: false; recoveryComplete: false };
const no = (reason: string): BtcReceiptEvidence => ({ state: 'UNVERIFIED', reason });
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  ? v as Record<string, unknown> : {};

export function binanceBtcSmokeReadback(scope: BtcReceiptScope, read: ReadTransport) {
  const s = Object.freeze({ ...scope });
  if (!isBtcSmokeReceiptScope(s)) return null;
  const symbol = 'BTCUSDT';
  async function readOne(target: BtcSmokeReadTarget): Promise<InternalRead> {
    const t = Object.freeze({ ...target });
    let requests = 0;
    const query = async (path: ReadPath, params: Record<string, string | number>) => {
      requests += 1;
      return read(path, params);
    };
    const rejected = (reason: string): InternalRead => ({ evidence: no(reason), requests });
    if (!['ENTRY','EXIT','ALGO_EXIT'].includes(t.kind)) return rejected('ORDER_KIND_UNCONFIRMED');
    let algo: unknown;
    let algoId: string | null = null;
    let id: string | null = null;
    let clientId: string | null = t.kind === 'ENTRY' ? s.entryClientOrderId : t.kind === 'EXIT' ? t.clientOrderId : null;
    try {
      if (t.kind === 'EXIT' && clientId !== protectiveClientOrderId(s.entryClientOrderId, 'EXIT')) {
        return rejected('EXIT_INTENT_UNCONFIRMED');
      }
      if (t.kind === 'ALGO_EXIT') {
        if (!['STOP_LOSS','TAKE_PROFIT'].includes(t.purpose)) return rejected('ALGO_OWNER_UNCONFIRMED');
        const expected = t.algoId == null ? null : btcSmokeReceiptIdOf(t.algoId);
        if (t.algoId != null && !expected) return rejected('ALGO_ID_UNCONFIRMED');
        const clientAlgoId = protectiveClientOrderId(s.entryClientOrderId, t.purpose);
        // Query Algo Order supports clientAlgoId when the POST ACK was lost.
        algo = await query('/fapi/v1/algoOrder', expected ? { algoId: expected } : { clientAlgoId });
        const a = record(algo);
        algoId = expected ?? btcSmokeReceiptIdOf(a.algoId);
        const probe = verifyBtcSmokeReceipt({ scope: s,
          target: { kind: 'ALGO_EXIT', algoId, purpose: t.purpose }, algo, order: null, trades: [] });
        // Canonical validation checks the exact protective client, side, type,
        // trigger time and actual ordinary ID before another order is read.
        if (probe.state !== 'UNVERIFIED' || probe.reason !== 'ORDER_OWNER_UNCONFIRMED') {
          return { evidence: probe, requests };
        }
        id = btcSmokeReceiptIdOf(a.actualOrderId);
      } else {
        id = t.orderId == null ? null : btcSmokeReceiptIdOf(t.orderId);
        if (t.orderId != null && !id) return rejected('ORDER_ID_UNCONFIRMED');
      }
      const order = await query('/fapi/v1/order', id ? { symbol, orderId: id } : { symbol, origClientOrderId: clientId! });
      const o = record(order);
      id ??= btcSmokeReceiptIdOf(o.orderId);
      const input: BtcReceiptInput = { scope: s, target: t.kind === 'ALGO_EXIT'
        ? { kind: t.kind, algoId, purpose: t.purpose }
        : t.kind === 'ENTRY' ? { kind: t.kind, orderId: id }
          : { kind: t.kind, orderId: id, clientOrderId: clientId! }, order, algo, trades: [] };
      const preflight = verifyBtcSmokeReceipt(input);
      if (preflight.state !== 'UNVERIFIED' || preflight.reason !== 'TRADE_RECEIPTS_MISSING') {
        return { evidence: preflight, requests };
      }
      // Without a time range Binance defaults to the last seven days. A stale
      // checkpoint must query the actual order's historical window instead.
      const from = Number(o.time), to = Number(o.updateTime);
      if (to - from > 7 * 24 * 60 * 60 * 1000) return rejected('TRADE_WINDOW_UNCONFIRMED');
      const trades = await query('/fapi/v1/userTrades', { symbol, orderId: id!, startTime: from, endTime: to, limit: 1000 });
      if (!Array.isArray(trades) || trades.length >= 1000) return rejected('TRADE_PAGE_UNCONFIRMED');
      input.trades = trades;
      return { input, evidence: verifyBtcSmokeReceipt(input), requests };
    } catch {
      // 403/404/timeouts never become "order absent" and never cause a retry.
      // Do not return vendor errors that might echo signed request material.
      return rejected('SIGNED_READ_UNAVAILABLE');
    }
  }
  return {
    async interrupted(checkpoint: unknown, readCurrent: () => Promise<unknown>, exit?: BtcSmokeReadTarget,
      entryIntent?: { snapshot: unknown; readCurrent: () => Promise<unknown> }): Promise<BtcSmokeInterruptedRead> {
      const plan = btcSmokeCheckpointPlan(s, checkpoint, exit, entryIntent?.snapshot);
      if (plan.code !== 'INSPECT_ONLY') return { code: plan.code, requests: 0 };
      if (typeof readCurrent !== 'function' || (entryIntent && typeof entryIntent.readCurrent !== 'function')) return { code: 'CHECKPOINT_RECHECK_UNAVAILABLE', requests: 0 };
      const entry = await readOne(plan.entry);
      let result: { entry: BtcReceiptEvidence; exit?: BtcReceiptEvidence; roundTrip?: BtcSmokeReadEvidence } = { entry: entry.evidence };
      let requests = entry.requests;
      if (plan.exit && entry.input && entry.evidence.state !== 'UNVERIFIED') {
        const closed = await readOne(plan.exit);
        requests += closed.requests;
        result = { ...result, exit: closed.evidence, roundTrip: closed.input
          ? verifyBtcSmokeRoundTrip(entry.input, closed.input) : no('EXIT_RECEIPT_UNCONFIRMED') };
      }
      // No write/claim is performed here. Even matching receipts require fresh
      // position, both books, active protection and an atomic recovery claim.
      try {
        const latest = await readCurrent(), latestIntent = entryIntent ? await entryIntent.readCurrent() : undefined;
        if (!btcSmokeCheckpointStillCurrent(plan, latest, latestIntent)) return { code: 'CHECKPOINT_CHANGED', requests };
      } catch { return { code: 'CHECKPOINT_RECHECK_UNAVAILABLE', requests }; }
      return { code: 'RECONCILE_ONLY', state: plan.state, requests, ...result,
        missingExitIntent: plan.state === 'CLOSING' && plan.exit === null,
        positionAndBooksConfirmed: false, recoveryComplete: false };
    },
    async inspect(target: BtcSmokeReadTarget) {
      const r = await readOne(target);
      return { evidence: r.evidence, requests: r.requests };
    },
    async roundTrip(entry: Extract<BtcSmokeReadTarget, { kind: 'ENTRY' }>, exit: Exclude<BtcSmokeReadTarget, { kind: 'ENTRY' }>) {
      if (entry?.kind !== 'ENTRY' || !['EXIT','ALGO_EXIT'].includes(exit?.kind)) {
        return { evidence: no('ROUND_TRIP_INTENT_UNCONFIRMED'), requests: 0 };
      }
      const a = await readOne(entry);
      if (!a.input || a.evidence.state === 'UNVERIFIED') return { evidence: no('ENTRY_RECEIPT_UNCONFIRMED'), requests: a.requests };
      const b = await readOne(exit);
      if (!b.input) return { evidence: no('EXIT_RECEIPT_UNCONFIRMED'), requests: a.requests + b.requests };
      return { evidence: verifyBtcSmokeRoundTrip(a.input, b.input), requests: a.requests + b.requests };
    },
  };
}
