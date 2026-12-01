// Local #914 candidate. Claims and records receipt inspection only. It cannot
// place/cancel orders, change exposure state, write fills or declare smoke PASS.
import { btcSmokeCheckpointPlan, btcSmokeCheckpointVersion, type BtcSmokeCheckpointPlan } from './binanceBtcSmokeCheckpoint';
import { btcSmokeReceiptIdOf, isBtcSmokeReceiptScope, type BtcReceiptScope } from './binanceBtcSmokeReceipt';
import type { BtcSmokeReadTarget } from '../exchanges/binanceBtcSmokeReadback';

type Row = Record<string, any>;
type InspectionPlan = Extract<BtcSmokeCheckpointPlan, { code: 'INSPECT_ONLY' }>;
export interface BtcSmokeRecoveryStore {
  load(): Promise<unknown>;
  /** Atomic comparison of the owned snapshot, returning the persisted row. */
  compareAndSwap(expected: Row, patch: { steps: Row; updated_at: string }): Promise<unknown>;
}
export interface BtcSmokeReceiptReader {
  inspect(target: BtcSmokeReadTarget): Promise<unknown>;
  roundTrip(entry: InspectionPlan['entry'], exit: NonNullable<InspectionPlan['exit']>): Promise<unknown>;
}
const object = (v: unknown): Row | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Row : null;
const clone = (v: unknown): Row | null => { try { return object(JSON.parse(JSON.stringify(v))); } catch { return null; } };
const tokenOf = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9-]{16,64}$/.test(v);

/** Strip adapter error text/raw responses; retain only owned normalized facts. */
function receiptSummary(value: unknown, scope: BtcReceiptScope, entry: boolean) {
  const r = object(value), id = r && btcSmokeReceiptIdOf(r.orderId);
  if (!r || !['VERIFIED', 'PARTIAL'].includes(r.state) || !id
    || r.userId !== scope.userId || r.connectionId !== scope.connectionId || r.runId !== scope.runId
    || r.symbol !== 'BTCUSDT' || r.side !== (entry ? scope.entrySide : scope.entrySide === 'BUY' ? 'SELL' : 'BUY')
    || (entry && r.clientOrderId !== scope.entryClientOrderId)
    || typeof r.quantity !== 'string' || !/^\d{1,12}(?:\.\d{1,8})?$/.test(r.quantity) || Number(r.quantity) <= 0
    || !Array.isArray(r.fills) || r.fills.length === 0 || r.fills.length >= 1000) return { state: 'UNVERIFIED' };
  // The reader has already performed exact quantity, sequence and duplicate
  // checks. Do not persist its transport error/raw response or arbitrary fields.
  const fills: Array<{ tradeId: string; quantity: string; price: string; timeMs: number }> = [];
  for (const f of r.fills) {
    if (!object(f) || !btcSmokeReceiptIdOf(f.tradeId)
      || typeof f.quantity !== 'string' || !/^\d{1,12}(?:\.\d{1,8})?$/.test(f.quantity) || Number(f.quantity) <= 0
      || typeof f.price !== 'string' || !/^\d{1,12}(?:\.\d{1,8})?$/.test(f.price) || Number(f.price) <= 0
      || !Number.isSafeInteger(f.timeMs) || f.timeMs < scope.startedAtMs || f.timeMs > scope.observedAtMs) return { state: 'UNVERIFIED' };
    fills.push({ tradeId: f.tradeId, quantity: f.quantity, price: f.price, timeMs: f.timeMs });
  }
  return { state: r.state as 'VERIFIED' | 'PARTIAL', orderId: id, quantity: r.quantity, side: r.side, fills };
}

export async function reconcileInterruptedBtcSmoke(
  scope: BtcReceiptScope, store: BtcSmokeRecoveryStore, reader: BtcSmokeReceiptReader,
  options: { token: string; now: () => number; exit?: BtcSmokeReadTarget },
) {
  scope = Object.freeze({ ...scope });
  options = { ...options, exit: options?.exit == null ? undefined : { ...options.exit } };
  if (!isBtcSmokeReceiptScope(scope) || !tokenOf(options?.token) || typeof options?.now !== 'function') return { code: 'SCOPE_UNCONFIRMED' };
  const now = options.now();
  if (!Number.isSafeInteger(now) || now !== scope.observedAtMs) return { code: 'CLOCK_UNCONFIRMED' };
  const exit = options.exit;
  const exitId = exit == null ? null : btcSmokeReceiptIdOf(exit.kind === 'ALGO_EXIT' ? exit.algoId : 'orderId' in exit ? exit.orderId : null);
  const intentKey = JSON.stringify([scope.entrySide, scope.expectedQuantity, exit == null ? null
    : exit.kind === 'EXIT' ? [exit.kind, exit.clientOrderId, exit.orderId != null && !exitId ? 'INVALID_ID' : exitId]
      : exit.kind === 'ALGO_EXIT' ? [exit.kind, exit.purpose, exit.algoId != null && !exitId ? 'INVALID_ID' : exitId] : ['INVALID_KIND']]);
  let row: Row | null;
  try { row = clone(await store.load()); } catch { return { code: 'CHECKPOINT_UNREADABLE' }; }
  const plan = btcSmokeCheckpointPlan(scope, row, options.exit);
  if (plan.code !== 'INSPECT_ONLY' && plan.code !== 'LEASE_ACTIVE') return { code: plan.code };
  const previous = object(row?.steps?._btcSmokeRecovery);
  if (previous?.token === options.token && previous.sourceState === row?.state) {
    if (previous.intentKey !== intentKey) return { code: 'TOKEN_INTENT_MISMATCH' };
    return { code: previous.phase === 'OBSERVED' || previous.phase === 'UNVERIFIED' ? 'ALREADY_RECORDED' : 'CLAIM_IN_PROGRESS' };
  }
  if (plan.code !== 'INSPECT_ONLY' || !row) return { code: plan.code };
  if (typeof reader?.inspect !== 'function' || (plan.exit && typeof reader.roundTrip !== 'function')) return { code: 'READER_UNAVAILABLE' };
  const at = new Date(now).toISOString();
  const marker = { version: 1, token: options.token, intentKey, sourceState: row.state, phase: 'READING', startedAt: at,
    recoveryComplete: false, executionAllowed: false };
  // The metadata lease uses updated_at + its private token. It must never
  // refresh settle_claimed_at: CANCEL_NOW/protection work has priority over a
  // receipt inspection and must remain able to take the real execution claim.
  const claimPatch = { steps: { ...row.steps, _btcSmokeRecovery: marker }, updated_at: at };
  let claimed: Row | null;
  try { claimed = clone(await store.compareAndSwap(row, claimPatch)); } catch { return { code: 'CLAIM_UNCONFIRMED' }; }
  if (!claimed) return { code: 'CLAIM_LOST' };
  if (btcSmokeCheckpointVersion(claimed) !== btcSmokeCheckpointVersion({ ...row, ...claimPatch })) return { code: 'CLAIM_UNCONFIRMED' };

  let raw: Row | null = null;
  try { raw = object(plan.exit ? await reader.roundTrip(plan.entry, plan.exit) : await reader.inspect(plan.entry)); } catch { /* unknown read, no replay */ }
  const facts = object(raw?.evidence);
  const received = receiptSummary(plan.exit ? facts?.entry : facts, scope, true);
  const closed = plan.exit ? receiptSummary(facts?.exit, scope, false) : null;
  const requests = Number.isSafeInteger(raw?.requests) && raw!.requests >= 0 && raw!.requests <= 5 ? raw!.requests as number : null;
  const pairState = plan.exit && ['VERIFIED', 'PARTIAL'].includes(facts?.state) ? facts!.state as string : 'UNVERIFIED';
  const readable = received.state !== 'UNVERIFIED' && (!plan.exit || (closed?.state !== 'UNVERIFIED' && pairState !== 'UNVERIFIED'))
    && requests !== null && (plan.entry.orderId == null || ('orderId' in received && received.orderId === plan.entry.orderId));
  const finished = options.now();
  if (!Number.isSafeInteger(finished) || finished < now || finished - now >= 120_000) return { code: 'CLAIM_EXPIRED' };
  const observation = { ...marker, phase: readable ? 'OBSERVED' : 'UNVERIFIED', finishedAt: new Date(finished).toISOString(),
    entry: received, exit: closed, roundTrip: plan.exit ? pairState : null, requests, positionAndBooksConfirmed: false,
    // Receipt evidence does not authorize the next entry or replace protection.
    nextAction: 'RECONCILE_ONLY' };
  const patch = { steps: { ...claimed.steps, _btcSmokeRecovery: observation }, updated_at: observation.finishedAt };
  let saved: Row | null;
  try { saved = clone(await store.compareAndSwap(claimed, patch)); } catch { return { code: 'OBSERVATION_UNCONFIRMED' }; }
  if (!saved) return { code: 'CLAIM_LOST' };
  if (btcSmokeCheckpointVersion(saved) !== btcSmokeCheckpointVersion({ ...claimed, ...patch })) return { code: 'OBSERVATION_UNCONFIRMED' };
  return { code: 'RECONCILE_ONLY', phase: observation.phase, state: saved.state,
    recoveryComplete: false, executionAllowed: false, requests };
}

/** Internal server store; not wired to any route or operational scheduler. */
export function createBtcSmokeRecoveryStore(sb: any, scope: BtcReceiptScope): BtcSmokeRecoveryStore | null {
  scope = Object.freeze({ ...scope });
  if (!isBtcSmokeReceiptScope(scope) || typeof sb?.from !== 'function') return null;
  // Supabase filter methods follow select/update, so retain the owner predicate
  // in one helper rather than accidentally issuing an unfiltered update.
  const owned = (q: any) => q.eq('id', scope.runId).eq('user_id', scope.userId)
    .eq('connection_id', scope.connectionId).eq('mode', 'TESTNET').eq('symbol', 'BTCUSDT');
  return {
    async load() {
      const r = await owned(sb.from('smoke_tests').select('*')).maybeSingle();
      if (r?.error || r?.data == null) throw new Error('CHECKPOINT_UNREADABLE');
      return r.data;
    },
    async compareAndSwap(expected, patch) {
      if (expected.id !== scope.runId || expected.user_id !== scope.userId || expected.connection_id !== scope.connectionId
        || expected.mode !== 'TESTNET' || expected.symbol !== 'BTCUSDT'
        || !['ENTERING', 'CLOSING'].includes(expected.state)) throw new Error('SCOPE_UNCONFIRMED');
      const marker = object(patch?.steps?._btcSmokeRecovery);
      if (!marker || !tokenOf(marker.token) || !['READING', 'OBSERVED', 'UNVERIFIED'].includes(marker.phase)
        || marker.sourceState !== expected.state || marker.recoveryComplete !== false || marker.executionAllowed !== false) {
        throw new Error('RECOVERY_MARKER_UNCONFIRMED');
      }
      const safePatch = { steps: { ...expected.steps, _btcSmokeRecovery: marker }, updated_at: patch.updated_at };
      let q = owned(sb.from('smoke_tests').update(safePatch));
      for (const field of ['state','side','client_order_id','entry_order_id','entry_qty','created_at','updated_at',
        'settle_claimed_at','closed_at','hold_min','hold_until','entry_avg_price','margin_usd','leverage',
        'sl_order_id','tp_order_id','sl_trigger','tp_trigger','verdict','reason'] as const) {
        q = expected[field] == null ? q.is(field, null) : q.eq(field, expected[field]);
      }
      q = q.eq('steps', JSON.stringify(expected.steps));
      const r = await q.select('*').maybeSingle();
      if (r?.error) throw new Error('CHECKPOINT_CAS_UNREADABLE');
      return r?.data ?? null;
    },
  };
}
