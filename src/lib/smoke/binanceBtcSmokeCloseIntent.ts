// Scoped BTC TESTNET close journal. Persist before the one normal close send;
// an existing journal permits receipt reconciliation, never another send.
import { btcSmokeCheckpointVersion } from './binanceBtcSmokeCheckpoint';
import { btcSmokeReceiptQuantitiesEqual } from './binanceBtcSmokeReceipt';
import { protectiveClientOrderId } from '../engine/orderOwnership';
import type { PreparedSymbolClose } from '../engine/venuePositionOps';

type Row = Record<string, any>;
const fields = 'id,user_id,connection_id,symbol,side,mode,state,client_order_id,entry_order_id,entry_qty::text,created_at,updated_at,settle_claimed_at,closed_at,entry_avg_price,margin_usd,leverage,sl_order_id,tp_order_id,sl_trigger,tp_trigger,verdict,reason,hold_min,hold_until,steps';
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
function version(row: Row): string | null {
  const closed = row.closed_at == null ? null : Date.parse(row.closed_at);
  if (closed !== null && !Number.isFinite(closed)) return null;
  return btcSmokeCheckpointVersion({ ...row, entry_qty: String(row.entry_qty), closed_at: closed });
}
function owned(q: any, row: Row) {
  return q.eq('id', row.id).eq('user_id', row.user_id).eq('connection_id', row.connection_id)
    .eq('mode', 'TESTNET').eq('symbol', 'BTCUSDT');
}
async function swap(sb: any, expected: Row, patch: Row): Promise<Row | null> {
  let q = owned(sb.from('smoke_tests').update(patch), expected);
  for (const field of ['state','side','client_order_id','entry_order_id','entry_qty','created_at','updated_at',
    'settle_claimed_at','closed_at','entry_avg_price','margin_usd','leverage','sl_order_id','tp_order_id',
    'sl_trigger','tp_trigger','verdict','reason','hold_min','hold_until']) {
    q = expected[field] == null ? q.is(field, null) : q.eq(field, expected[field]);
  }
  const r = await q.eq('steps', JSON.stringify(expected.steps)).select(fields).maybeSingle();
  if (r.error || !r.data || version(r.data) !== version({ ...expected, ...patch })) return null;
  return r.data;
}

export async function recordBtcSmokeCloseIntent(
  sb: any, original: Row, claimedAt: string | undefined, prepared: PreparedSymbolClose | null, steps: Row,
): Promise<{ ok: false; code: string } | { ok: true; fence: Row; prepared: PreparedSymbolClose | null }> {
  const claim = typeof claimedAt === 'string' ? Date.parse(claimedAt) : NaN;
  if (original.mode !== 'TESTNET' || original.symbol !== 'BTCUSDT' || !object(original.steps)
    || !object(original.steps._binanceBtcAlgo) || !Number.isFinite(claim)
    || claim > Date.now() || Date.now() - claim >= 120000) return { ok: false, code: 'CLOSE_CLAIM_UNCONFIRMED' };
  try {
    const r = await owned(sb.from('smoke_tests').select(fields), original).maybeSingle();
    const current = r.data;
    if (r.error || !current || current.state !== 'CLOSING'
      || !version(current) || version(current) !== version({ ...original, state: 'CLOSING', settle_claimed_at: claimedAt })) {
      return { ok: false, code: 'CLOSE_CLAIM_CHANGED' };
    }
    // Already-flat preparation submits nothing. Preserve any saved intent for
    // later authenticated receipt reads rather than inventing an exit receipt.
    if (prepared === null) return { ok: true, fence: current, prepared: null };
    if (Object.prototype.hasOwnProperty.call(current.steps, '_btcSmokeCloseIntent')) {
      return { ok: false, code: 'CLOSE_INTENT_ALREADY_RECORDED' };
    }
    const clientOrderId = protectiveClientOrderId(current.client_order_id, 'EXIT');
    const inner = prepared.inner as Row;
    const side = current.side === 'LONG' ? 'SELL' : current.side === 'SHORT' ? 'BUY' : null;
    if (prepared.venue !== 'binance' || prepared.symbol !== 'BTCUSDT' || prepared.positionMode !== 'ONE_WAY'
      || prepared.positionSide !== current.side || prepared.orderSide !== side || prepared.reduceOnly !== true
      || prepared.clientOrderId !== clientOrderId || !object(inner) || inner.symbol !== 'BTCUSDT'
      || inner.side !== side || inner.observedSide !== current.side || inner.fullClose !== true
      || inner.clientOrderId !== clientOrderId
      || ![prepared.quantity, prepared.observedQty, inner.quantity, inner.observedQty]
        .every(q => typeof q === 'number' && Number.isFinite(q)
          && btcSmokeReceiptQuantitiesEqual(String(q), current.entry_qty))) {
      return { ok: false, code: 'CLOSE_PAYLOAD_UNCONFIRMED' };
    }
    // Copy the exact prepared payload before awaiting storage; callers cannot
    // change its quantity/client ID while the intent write is in flight.
    const frozen = Object.freeze({ ...prepared, inner: Object.freeze({ ...inner }) });
    const intent = { version: 1, clientOrderId, quantity: current.entry_qty, side,
      symbol: 'BTCUSDT', reduceOnly: true, recordedAt: new Date().toISOString(),
      phase: 'SUBMISSION_UNCONFIRMED' };
    const fence = await swap(sb, current, { steps: { ...steps, _btcSmokeCloseIntent: intent },
      updated_at: new Date().toISOString() });
    if (!fence || Date.now() - claim >= 120000) return { ok: false, code: 'CLOSE_INTENT_WRITE_UNCONFIRMED' };
    return { ok: true, fence, prepared: frozen };
  } catch { return { ok: false, code: 'CLOSE_INTENT_WRITE_UNCONFIRMED' }; }
}

/** A lost/changed claim must never fall back to the legacy unscoped save. */
export async function saveBtcSmokeCloseOutcome(sb: any, fence: Row, patch: Row): Promise<boolean> {
  try { return !!await swap(sb, fence, { ...patch, updated_at: new Date().toISOString() }); }
  catch { return false; }
}
