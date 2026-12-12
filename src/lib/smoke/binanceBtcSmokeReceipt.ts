// Offline candidate for #914 review. No route wiring, transport, credentials,
// order submission or ledger writes. Inputs must come from owned authenticated
// TESTNET reads; this pure verifier cannot attest authentication itself.
import { venueIdOf } from '../exchanges/losslessJson';
import { ownedClientOrderId, protectiveClientOrderId } from '../engine/orderOwnership';

type Row = Record<string, unknown>;
type Side = 'BUY' | 'SELL';
export interface BtcReceiptScope {
  mode: unknown; isTestnetRaw: unknown; symbol: unknown;
  userId: string; connectionId: string; runId: string;
  entryClientOrderId: string; entrySide: Side;
  expectedQuantity: string;
  // Stored submission window, never inferred from flatness or a close ACK.
  startedAtMs: number; observedAtMs: number;
}
export type BtcReceiptOrder =
  | { kind: 'ENTRY'; orderId: unknown }
  | { kind: 'EXIT'; orderId: unknown; clientOrderId: string }
  | { kind: 'ALGO_EXIT'; algoId: unknown; purpose: 'STOP_LOSS' | 'TAKE_PROFIT' };
export interface BtcReceiptInput {
  scope: BtcReceiptScope; target: BtcReceiptOrder;
  order: unknown; trades: unknown; algo?: unknown;
}
export type BtcReceiptEvidence =
  | { state: 'UNVERIFIED'; reason: string }
  | { state: 'PARTIAL' | 'VERIFIED'; userId: string; connectionId: string; runId: string;
      orderId: string; clientOrderId: string | null; algoId: string | null;
      symbol: 'BTCUSDT'; side: Side; quantity: string;
      fills: Array<{ tradeId: string; quantity: string; price: string; timeMs: number }> };
const object = (v: unknown): Row | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Row : null;
export const btcSmokeReceiptIdOf = (v: unknown): string | null => {
  const id = venueIdOf(v);
  return id && /^[1-9]\d{0,19}$/.test(id) ? id : null;
};
const idOf = btcSmokeReceiptIdOf;
// BTC quantities use exact decimal arithmetic: duplicates and a missing final
// fraction must not disappear in floating-point rounding. Reject coercions.
function units(v: unknown): bigint | null {
  if (typeof v !== 'string' || !/^\d{1,12}(?:\.\d{1,8})?$/.test(v)) return null;
  const [whole, fraction = ''] = v.split('.');
  return BigInt(whole) * BigInt(100000000) + BigInt(fraction.padEnd(8, '0'));
}
/** Bind receipt scope to a known persisted quantity without numeric coercion. */
export function btcSmokeReceiptQuantitiesEqual(a: unknown, b: unknown): boolean {
  const left = units(a), right = units(b);
  return left !== null && left > BigInt(0) && right !== null && left === right;
}
const decimal = (n: bigint): string => {
  const s = n.toString().padStart(9, '0');
  return (s.slice(0, -8) + '.' + s.slice(-8)).replace(/\.?0+$/, '');
};
const positivePrice = (v: unknown): v is string => typeof v === 'string'
  && /^\d{1,12}(?:\.\d{1,8})?$/.test(v) && Number(v) > 0;
const timeIn = (v: unknown, start: number, end: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= start && v <= end;
const no = (reason: string): BtcReceiptEvidence => ({ state: 'UNVERIFIED', reason });

/** Scope validation is shared by the pure verifier and bounded read adapter. */
export function isBtcSmokeReceiptScope(s: BtcReceiptScope): boolean {
  if (!s || typeof s !== 'object' || typeof s.runId !== 'string') return false;
  const expected = units(s.expectedQuantity);
  const key = s.runId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);
  const entryClient = ownedClientOrderId({ owner: { strategyId: 'smoke-test', symbol: 'BTCUSDT' }, logicalKey: key, purpose: 'ENTRY' });
  return s.mode === 'TESTNET' && s.isTestnetRaw === true && s.symbol === 'BTCUSDT'
    && typeof s.userId === 'string' && !!s.userId.trim() && typeof s.connectionId === 'string' && !!s.connectionId.trim()
    && key.length === 10 && s.entryClientOrderId === entryClient
    && ['BUY','SELL'].includes(s.entrySide) && expected !== null && expected > BigInt(0)
    && Number.isSafeInteger(s.startedAtMs) && Number.isSafeInteger(s.observedAtMs)
    && s.startedAtMs > 0 && s.observedAtMs >= s.startedAtMs;
}

export function verifyBtcSmokeReceipt(input: BtcReceiptInput): BtcReceiptEvidence {
  const { scope: s, target: t } = input;
  if (!['ENTRY','EXIT','ALGO_EXIT'].includes(t.kind)) return no('ORDER_KIND_UNCONFIRMED');
  if (!isBtcSmokeReceiptScope(s)) return no('SCOPE_UNCONFIRMED');
  const expected = units(s.expectedQuantity)!;
  const entryClient = s.entryClientOrderId;
  const side: Side = t.kind === 'ENTRY' ? s.entrySide : s.entrySide === 'BUY' ? 'SELL' : 'BUY';
  let orderId: string | null = t.kind === 'ALGO_EXIT' ? null : idOf(t.orderId);
  let algoId: string | null = null;
  let clientId: string | null = t.kind === 'ENTRY' ? entryClient : t.kind === 'EXIT' ? t.clientOrderId : null;
  if (t.kind === 'EXIT' && clientId !== protectiveClientOrderId(entryClient, 'EXIT')) return no('EXIT_OWNER_UNCONFIRMED');
  let earliest = s.startedAtMs;
  if (t.kind === 'ALGO_EXIT') {
    const a = object(input.algo);
    algoId = idOf(t.algoId);
    if (!a || !algoId || idOf(a.algoId) !== algoId
      || !['STOP_LOSS','TAKE_PROFIT'].includes(t.purpose)
      || a.clientAlgoId !== protectiveClientOrderId(entryClient, t.purpose)
      || a.symbol !== 'BTCUSDT' || a.side !== side || a.positionSide !== 'BOTH'
      || a.algoType !== 'CONDITIONAL'
      || a.orderType !== (t.purpose === 'STOP_LOSS' ? 'STOP_MARKET' : 'TAKE_PROFIT_MARKET')
      || !(a.closePosition === true || a.closePosition === 'true')
      || !timeIn(a.triggerTime, s.startedAtMs, s.observedAtMs)) return no('ALGO_LINK_UNCONFIRMED');
    // Algo status/actualPrice/actualQty alone are not a fill receipt.
    orderId = idOf(a.actualOrderId);
    earliest = a.triggerTime as number;
  }
  if (!orderId) return no('ORDER_ID_UNCONFIRMED');
  const order = object(input.order);
  if (!order || idOf(order.orderId) !== orderId || order.symbol !== 'BTCUSDT'
    || order.side !== side || order.positionSide !== 'BOTH'
    || (clientId !== null && order.clientOrderId !== clientId)
    || (t.kind === 'ENTRY' ? order.reduceOnly !== false || order.closePosition === true || order.closePosition === 'true'
      : !(order.reduceOnly === true || order.closePosition === true))
    || !timeIn(order.time, s.startedAtMs, s.observedAtMs)
    || !timeIn(order.updateTime, Number(order.time), s.observedAtMs)) return no('ORDER_OWNER_UNCONFIRMED');
  const filled = units(order.executedQty);
  if (filled === null || filled <= BigInt(0) || filled > expected) return no('ORDER_QUANTITY_UNCONFIRMED');
  if (!['FILLED','PARTIALLY_FILLED','CANCELED','EXPIRED'].includes(String(order.status))) return no('ORDER_STATUS_UNCONFIRMED');
  if (!Array.isArray(input.trades) || input.trades.length === 0) return no('TRADE_RECEIPTS_MISSING');
  const ids = new Set<string>();
  let total = BigInt(0);
  const fills: Extract<BtcReceiptEvidence, { fills: unknown }>['fills'] = [];
  for (const raw of input.trades) {
    const r = object(raw), id = r && idOf(r.id), q = r && units(r.qty);
    // readTrades must be filtered to this exact ordinary order. An unrelated
    // row, a repeated trade ID, or a malformed row makes the page uncertain.
    if (!r || !id || ids.has(id) || idOf(r.orderId) !== orderId
      || r.symbol !== 'BTCUSDT' || r.side !== side || r.positionSide !== 'BOTH'
      || r.buyer !== (side === 'BUY') || q === null || q <= BigInt(0)
      || !positivePrice(r.price) || !timeIn(r.time, Math.max(earliest, Number(order.time)), s.observedAtMs)
      || Number(r.time) > Number(order.updateTime)) return no('TRADE_RECEIPT_INVALID');
    ids.add(id); total += q;
    fills.push({ tradeId: id, quantity: decimal(q), price: r.price, timeMs: r.time });
  }
  if (total !== filled) return no('TRADE_QUANTITY_MISMATCH');
  return { state: total === expected && order.status === 'FILLED' ? 'VERIFIED' : 'PARTIAL',
    userId: s.userId, connectionId: s.connectionId, runId: s.runId,
    orderId, clientOrderId: clientId, algoId, symbol: 'BTCUSDT', side,
    quantity: decimal(total), fills: fills.sort((a,b) => a.timeMs - b.timeMs || a.tradeId.localeCompare(b.tradeId)) };
}

/** A round trip needs separate, owned entry and exit trade receipts. */
export function verifyBtcSmokeRoundTrip(entry: BtcReceiptInput, exit: BtcReceiptInput) {
  const a = entry.scope, b = exit.scope;
  if (entry.target.kind !== 'ENTRY' || !['EXIT','ALGO_EXIT'].includes(exit.target.kind)
    || a.userId !== b.userId || a.connectionId !== b.connectionId || a.runId !== b.runId
    || a.entryClientOrderId !== b.entryClientOrderId || a.entrySide !== b.entrySide
    || a.startedAtMs !== b.startedAtMs || units(a.expectedQuantity) !== units(b.expectedQuantity)) {
    return { state: 'UNVERIFIED', reason: 'ROUND_TRIP_OWNER_UNCONFIRMED' } as const;
  }
  const received = verifyBtcSmokeReceipt(entry), closed = verifyBtcSmokeReceipt(exit);
  if (received.state === 'UNVERIFIED' || closed.state === 'UNVERIFIED') {
    return { state: 'UNVERIFIED', reason: 'ROUND_TRIP_RECEIPTS_MISSING', entry: received, exit: closed } as const;
  }
  const entryTradeIds = new Set(received.fills.map(fill => fill.tradeId));
  if (received.orderId === closed.orderId || received.side === closed.side
    || closed.fills.some(fill => entryTradeIds.has(fill.tradeId))
    || received.fills.at(-1)!.timeMs > closed.fills[0].timeMs) {
    return { state: 'UNVERIFIED', reason: 'ROUND_TRIP_SEQUENCE_UNCONFIRMED', entry: received, exit: closed } as const;
  }
  if (units(closed.quantity)! > units(received.quantity)!) {
    return { state: 'UNVERIFIED', reason: 'ROUND_TRIP_QUANTITY_UNCONFIRMED', entry: received, exit: closed } as const;
  }
  // Partial close is visible but can never prove the entire round is closed.
  const full = received.state === 'VERIFIED' && closed.state === 'VERIFIED'
    && units(received.quantity) === units(closed.quantity);
  return { state: full ? 'VERIFIED' : 'PARTIAL', entry: received, exit: closed } as const;
}
