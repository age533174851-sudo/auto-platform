// Local #914 candidate: read-only interrupted-attempt reconciliation.
// A stale lease permits inspection, never another entry/close or a PASS write.
import { btcSmokeReceiptIdOf, btcSmokeReceiptQuantitiesEqual, isBtcSmokeReceiptScope, type BtcReceiptScope } from './binanceBtcSmokeReceipt';
import { protectiveClientOrderId } from '../engine/orderOwnership';
import type { BtcSmokeReadTarget } from '../exchanges/binanceBtcSmokeReadback';

type Row = Record<string, unknown>;
const object = (v: unknown): Row | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Row : null;
const timestamp = (v: unknown): number => typeof v === 'string' && v.trim() ? Date.parse(v) : NaN;
const CLAIM_TTL_MS = 120_000;
const INTENT_FIELDS = ['id','user_id','connection_id','signal_id','exchange','mode','symbol','side',
  'order_type','reduce_only','quantity','client_order_id','status','exchange_order_id','attempt_count',
  'created_at','sent_at','updated_at'] as const;
// Preserve the entire steps snapshot: an in-flight protection/close intent
// changing during a venue read invalidates the result just like a new claim.
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  const r = object(v);
  return r ? Object.fromEntries(Object.keys(r).sort().map(k => [k, canonical(r[k])])) : v;
}
// Compare instants at PostgreSQL precision while accepting the equivalent
// timezone/fraction formatting returned by PostgREST after a CAS write.
function snapshotTime(v: unknown): unknown {
  const ms = timestamp(v);
  const fraction = typeof v === 'string'
    ? v.match(/\.(\d+)(?:Z|[+-]\d{2}(?::?\d{2})?)$/i)?.[1] ?? '' : '';
  return Number.isSafeInteger(ms) && fraction.length <= 6
    ? { epochMicroseconds: (BigInt(ms) * BigInt(1000)
        + BigInt(fraction.padEnd(6, '0').slice(3) || '0')).toString() }
    : { unparsed: v };
}
export function btcSmokeCheckpointVersion(row: Row): string | null {
  try {
    return JSON.stringify(canonical([row.id, row.user_id, row.connection_id, row.mode, row.symbol, row.side,
      row.state, row.client_order_id, row.entry_order_id ?? null, snapshotTime(row.created_at), snapshotTime(row.updated_at),
      row.settle_claimed_at == null ? null : snapshotTime(row.settle_claimed_at), row.closed_at ?? null,
      row.entry_qty ?? null, row.entry_avg_price ?? null, row.margin_usd ?? null, row.leverage ?? null,
      row.sl_order_id ?? null, row.tp_order_id ?? null, row.sl_trigger ?? null, row.tp_trigger ?? null,
      row.verdict ?? null, row.reason ?? null,
      row.hold_min ?? null, row.hold_until == null ? null : snapshotTime(row.hold_until), row.steps]));
  } catch { return null; }
}
export function btcSmokeEntryIntentVersion(value: unknown): string | null {
  const r = object(value);
  try { return r ? JSON.stringify(canonical(INTENT_FIELDS.map(k => r[k] ?? null))) : null; }
  catch { return null; }
}
/** A dispatch-claimed intent supplies an expected quantity, never a fill. */
export function btcSmokeEntryIntentOf(checkpoint: unknown, value: unknown, observedAtMs: number) {
  const row = object(checkpoint), r = object(value);
  if (!row || !r || row.state !== 'ENTERING' || row.closed_at != null
    || row.entry_qty !== null || row.entry_order_id != null || row.mode !== 'TESTNET' || row.symbol !== 'BTCUSDT'
    || typeof r.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.id)
    || r.user_id !== row.user_id || r.connection_id !== row.connection_id || r.signal_id !== `smoke-test:${row.id}`
    || r.exchange !== 'binance' || r.mode !== 'TESTNET' || r.symbol !== 'BTCUSDT'
    || r.side !== (row.side === 'LONG' ? 'BUY' : row.side === 'SHORT' ? 'SELL' : null)
    || r.order_type !== 'MARKET' || r.reduce_only !== false
    || typeof r.status !== 'string' || !['SENT','ACKED','FILLED','UNKNOWN','RECONCILED'].includes(r.status)
    || !Number.isSafeInteger(r.attempt_count) || Number(r.attempt_count) < 1
    || !btcSmokeReceiptQuantitiesEqual(r.quantity, r.quantity)
    || (row.client_order_id != null && row.client_order_id !== r.client_order_id)) return null;
  const created = timestamp(row.created_at), intentCreated = timestamp(r.created_at);
  const sent = timestamp(r.sent_at), updated = timestamp(r.updated_at);
  const scope: BtcReceiptScope = { mode: row.mode, isTestnetRaw: true, symbol: row.symbol,
    userId: row.user_id as string, connectionId: row.connection_id as string, runId: row.id as string,
    entryClientOrderId: r.client_order_id as string, entrySide: r.side as 'BUY' | 'SELL',
    expectedQuantity: r.quantity as string, startedAtMs: sent, observedAtMs };
  const orderId = r.exchange_order_id == null ? null : btcSmokeReceiptIdOf(r.exchange_order_id);
  if (!isBtcSmokeReceiptScope(scope) || !Number.isSafeInteger(created) || created <= 0
    || !Number.isFinite(intentCreated) || intentCreated < created
    || !Number.isFinite(sent) || sent < intentCreated || !Number.isFinite(updated) || updated < intentCreated
    || updated > observedAtMs || (r.exchange_order_id != null && !orderId)) return null;
  const version = btcSmokeEntryIntentVersion(r);
  // claimOrderDispatch records sent_at without requiring an updated_at write.
  return version ? { scope, orderId, lastActivityAtMs: Math.max(sent, updated), version } : null;
}
export type BtcSmokeCheckpointPlan =
  | { code: 'CHECKPOINT_UNCONFIRMED' | 'LEASE_ACTIVE' | 'EXIT_INTENT_UNCONFIRMED' }
  | { code: 'INSPECT_ONLY'; state: 'ENTERING' | 'CLOSING'; version: string;
      entryIntentVersion?: string;
      entry: Extract<BtcSmokeReadTarget, { kind: 'ENTRY' }>;
      exit: Exclude<BtcSmokeReadTarget, { kind: 'ENTRY' }> | null };

/** Resolve only a persisted exact owned close/protection intent. No I/O. */
export function btcSmokeSavedExitTarget(scope: BtcReceiptScope, savedSteps: unknown, exit: BtcSmokeReadTarget): Exclude<BtcSmokeReadTarget, { kind: 'ENTRY' }> | null {
  const steps = object(savedSteps);
  if (!isBtcSmokeReceiptScope(scope) || !steps || !exit) return null;
  let exitTarget: Exclude<BtcSmokeReadTarget, { kind: 'ENTRY' }> | null = null;
  if (exit.kind === 'EXIT') {
    // Require the complete v1 journal written before close dispatch; a client
    // ID alone does not bind quantity, reduce-only purpose or recording time.
    const intent = object(steps._btcSmokeCloseIntent);
    const orderId = exit.orderId == null ? null : btcSmokeReceiptIdOf(exit.orderId);
    const recordedAt = timestamp(intent?.recordedAt);
    if (!intent || intent.version !== 1 || intent.symbol !== 'BTCUSDT'
      || intent.side !== (scope.entrySide === 'BUY' ? 'SELL' : 'BUY') || intent.reduceOnly !== true
      || intent.phase !== 'SUBMISSION_UNCONFIRMED'
      || !btcSmokeReceiptQuantitiesEqual(intent.quantity, scope.expectedQuantity)
      || !Number.isFinite(recordedAt) || recordedAt < scope.startedAtMs || recordedAt > scope.observedAtMs
      || intent.clientOrderId !== protectiveClientOrderId(scope.entryClientOrderId, 'EXIT')
      || exit.clientOrderId !== intent.clientOrderId || (exit.orderId != null && !orderId)
      || (intent.orderId != null && (!btcSmokeReceiptIdOf(intent.orderId) || btcSmokeReceiptIdOf(intent.orderId) !== orderId))) {
      return null;
    }
    exitTarget = { kind: 'EXIT', clientOrderId: exit.clientOrderId, ...(orderId ? { orderId } : {}) };
  } else if (exit.kind === 'ALGO_EXIT' && ['STOP_LOSS', 'TAKE_PROFIT'].includes(exit.purpose)) {
    const saved = object(steps._binanceBtcAlgo);
    if (!saved) return null;
    const stop = exit.purpose === 'STOP_LOSS';
    const spec = object(saved[stop ? 'stopSpec' : 'takeProfitSpec']);
    const ref = saved[stop ? 'stop' : 'takeProfit'];
    const id = exit.algoId == null ? null : btcSmokeReceiptIdOf(exit.algoId);
    if (!spec || spec.clientAlgoId !== protectiveClientOrderId(scope.entryClientOrderId, exit.purpose)
      || spec.kind !== (stop ? 'STOP_MARKET' : 'TAKE_PROFIT_MARKET')
      || spec.closeSide !== (scope.entrySide === 'BUY' ? 'SELL' : 'BUY')
      || typeof spec.trigger !== 'number' || !Number.isFinite(spec.trigger) || spec.trigger <= 0
      || (exit.algoId != null && !id)
      || (ref != null && (!object(ref) || btcSmokeReceiptIdOf(object(ref)!.algoId) !== id
        || object(ref)!.clientAlgoId !== spec.clientAlgoId || object(ref)!.kind !== spec.kind
        || object(ref)!.closeSide !== spec.closeSide || object(ref)!.trigger !== spec.trigger))) {
      return null;
    }
    exitTarget = { kind: 'ALGO_EXIT', purpose: exit.purpose, ...(id ? { algoId: id } : {}) };
  } else return null;
  return exitTarget;
}

/** Use the persisted smoke_tests row, not a reconstructed success/flat flag. */
export function btcSmokeCheckpointPlan(scope: BtcReceiptScope, checkpoint: unknown, exit?: BtcSmokeReadTarget, entryIntent?: unknown): BtcSmokeCheckpointPlan {
  const row = object(checkpoint), steps = row && object(row.steps);
  const intent = entryIntent == null ? null : btcSmokeEntryIntentOf(row, entryIntent, scope.observedAtMs);
  if ((entryIntent != null && !intent) || !isBtcSmokeReceiptScope(scope) || !row || !steps
    || (!intent && !object(steps._binanceBtcAlgo))
    || row.id !== scope.runId || row.user_id !== scope.userId || row.connection_id !== scope.connectionId
    || row.mode !== 'TESTNET' || row.symbol !== 'BTCUSDT'
    || row.side !== (scope.entrySide === 'BUY' ? 'LONG' : 'SHORT')
    || (intent ? intent.scope.entryClientOrderId : row.client_order_id) !== scope.entryClientOrderId || row.closed_at != null
    || (row.state !== 'ENTERING' && row.state !== 'CLOSING')) return { code: 'CHECKPOINT_UNCONFIRMED' };
  const created = timestamp(row.created_at), updated = timestamp(row.updated_at);
  const claim = row.settle_claimed_at != null || row.state === 'CLOSING'
    ? timestamp(row.settle_claimed_at) : updated;
  // The caller cannot widen the persisted submission window or substitute a
  // smaller quantity and label its receipts complete. Lost ACKs are inspectable
  // only when quantity is known; unknown intent stays blocked until reconciled.
  if (!Number.isFinite(created) || (intent ? intent.scope.startedAtMs : created) !== scope.startedAtMs
    || !btcSmokeReceiptQuantitiesEqual(intent ? intent.scope.expectedQuantity : row.entry_qty, scope.expectedQuantity) || !Number.isFinite(updated)
    || updated < created || updated > scope.observedAtMs || !Number.isFinite(claim)
    || claim < created || claim > scope.observedAtMs) return { code: 'CHECKPOINT_UNCONFIRMED' };
  // A new update can mean the process is still recording protection facts even
  // when its original close claim is old. Do not inspect it as abandoned.
  if (scope.observedAtMs - Math.max(claim, updated, intent?.lastActivityAtMs ?? 0) <= CLAIM_TTL_MS) return { code: 'LEASE_ACTIVE' };
  const entryId = intent ? intent.orderId : row.entry_order_id == null ? null : btcSmokeReceiptIdOf(row.entry_order_id);
  const savedVersion = btcSmokeCheckpointVersion(row);
  if (!savedVersion || (row.entry_order_id != null && !entryId)) return { code: 'CHECKPOINT_UNCONFIRMED' };
  if (exit != null && row.state !== 'CLOSING') return { code: 'EXIT_INTENT_UNCONFIRMED' };
  const exitTarget = exit == null ? null : btcSmokeSavedExitTarget(scope, steps, exit);
  if (exit != null && !exitTarget) return { code: 'EXIT_INTENT_UNCONFIRMED' };
  return { code: 'INSPECT_ONLY', state: row.state as 'ENTERING' | 'CLOSING', version: savedVersion,
    ...(intent ? { entryIntentVersion: intent.version } : {}),
    entry: { kind: 'ENTRY', ...(entryId ? { orderId: entryId } : {}) }, exit: exitTarget };
}

/** Re-read the owned row after awaiting venue reads; stale results cannot drive CAS. */
export function btcSmokeCheckpointStillCurrent(plan: BtcSmokeCheckpointPlan, latest: unknown, entryIntent?: unknown): boolean {
  const row = object(latest);
  return plan.code === 'INSPECT_ONLY' && row !== null && btcSmokeCheckpointVersion(row) === plan.version
    && (plan.entryIntentVersion == null || btcSmokeEntryIntentVersion(entryIntent) === plan.entryIntentVersion);
}
