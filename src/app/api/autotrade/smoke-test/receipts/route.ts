// Owner-authenticated, read-only BTCUSDT TESTNET receipt inspection. This path
// never advances/settles an attempt or authorizes another smoke order.
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/admin';
import { loadBinanceCreds } from '@/lib/exchanges/loadCreds';
import { createBinanceBtcSmokeReadback } from '@/lib/exchanges/binanceFutures';
import { btcSmokeReceiptIdOf, isBtcSmokeReceiptScope, type BtcReceiptScope } from '@/lib/smoke/binanceBtcSmokeReceipt';
import { btcSmokeSavedExitTarget, btcSmokeCheckpointVersion, btcSmokeCheckpointPlan,
  btcSmokeEntryIntentOf, btcSmokeEntryIntentVersion } from '@/lib/smoke/binanceBtcSmokeCheckpoint';
import type { BtcSmokeReadTarget, BtcSmokeInterruptedRead, BtcSmokeReadEvidence } from '@/lib/exchanges/binanceBtcSmokeReadback';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Authorization' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number) => NextResponse.json({
  ok: false, code, roundTripComplete: false, positionAndBooksConfirmed: false,
  protectionConfirmed: false, recoveryComplete: false, mayStartSmoke: false,
}, { status, headers: HEADERS });
const object = (v: unknown): Record<string, any> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null;

export async function GET(req: NextRequest) {
  let userId: string | null;
  try { userId = await resolveUserId(req.headers.get('authorization'), null, null); }
  catch { return fail('AUTH_UNAVAILABLE', 503); }
  if (!userId || !UUID.test(userId)) return fail('AUTH_REQUIRED', 401);
  // No arbitrary user/connection/symbol/order IDs or environment switches.
  const params = req.nextUrl.searchParams;
  const testId = params.get('testId'), choice = params.get('exit') ?? 'ENTRY_ONLY';
  if (!testId || !UUID.test(testId) || params.getAll('testId').length !== 1 || params.getAll('exit').length > 1
    || [...params.keys()].some(k => k !== 'testId' && k !== 'exit')
    || !['ENTRY_ONLY', 'CLOSE', 'STOP_LOSS', 'TAKE_PROFIT'].includes(choice)) return fail('BAD_SCOPE', 400);
  const sb = getSupabaseAdmin();
  if (!sb) return fail('DATABASE_UNAVAILABLE', 503);
  try {
    const readAttempt = async () => { const result = await (sb as any).from('smoke_tests')
      // The database casts NUMERIC to text: do not round an intended quantity
      // through a JS number when reconstructing an owned receipt scope.
      .select('id,user_id,connection_id,symbol,side,mode,state,client_order_id,entry_order_id,entry_qty::text,created_at,updated_at,settle_claimed_at,closed_at,entry_avg_price,margin_usd,leverage,sl_order_id,tp_order_id,sl_trigger,tp_trigger,verdict,reason,hold_min,hold_until,steps')
      .eq('id', testId).eq('user_id', userId).eq('mode', 'TESTNET').maybeSingle();
      if (result.error) throw new Error('SMOKE_ROW_UNREADABLE');
      return result.data;
    };
    let row: any;
    try { row = await readAttempt(); } catch { return fail('SMOKE_ROW_UNREADABLE', 503); }
    if (!row) return fail('NOT_FOUND', 404);
    if (row.id !== testId || row.user_id !== userId || row.mode !== 'TESTNET' || row.symbol !== 'BTCUSDT'
      || typeof row.connection_id !== 'string' || !UUID.test(row.connection_id)
      || !['LONG', 'SHORT'].includes(row.side)) return fail('BTC_TESTNET_SCOPE_REQUIRED', 409);
    // Required scope for pure intent validation; the signed reader receives the
    // actual raw environment flag from the narrowed credential read below.
    const observedAtMs = Date.now();
    const readEntryIntent = async () => {
      const r = await (sb as any).from('live_orders')
        .select('id,user_id,connection_id,signal_id,exchange,mode,symbol,side,order_type,reduce_only,quantity::text,client_order_id,status,exchange_order_id,attempt_count,created_at,sent_at,updated_at')
        .eq('user_id', userId).eq('connection_id', row.connection_id).eq('mode', 'TESTNET')
        .eq('exchange', 'binance').eq('symbol', 'BTCUSDT').eq('signal_id', `smoke-test:${row.id}`).limit(2);
      if (r.error || !Array.isArray(r.data)) throw new Error('ENTRY_INTENT_UNREADABLE');
      return r.data.length === 1 ? r.data[0] : null;
    };
    let entryIntent: unknown;
    let intended: ReturnType<typeof btcSmokeEntryIntentOf> = null;
    if (row.state === 'ENTERING' && row.entry_qty === null && row.entry_order_id == null && choice === 'ENTRY_ONLY') {
      try { entryIntent = await readEntryIntent(); } catch { return fail('ENTRY_INTENT_UNREADABLE', 503); }
      intended = btcSmokeEntryIntentOf(row, entryIntent, observedAtMs);
      if (!intended) return fail('ENTRY_INTENT_DATA_REQUIRED', 409);
    }
    const requiredScope: BtcReceiptScope = intended?.scope ?? { mode: row.mode, isTestnetRaw: true, symbol: row.symbol,
      userId, connectionId: row.connection_id, runId: row.id, entryClientOrderId: row.client_order_id,
      entrySide: row.side === 'LONG' ? 'BUY' : 'SELL', expectedQuantity: row.entry_qty,
      startedAtMs: Date.parse(row.created_at), observedAtMs };
    if (!isBtcSmokeReceiptScope(requiredScope)) return fail('ENTRY_INTENT_DATA_REQUIRED', 409);
    const entryId = intended ? intended.orderId : row.entry_order_id == null ? null : btcSmokeReceiptIdOf(row.entry_order_id);
    if (row.entry_order_id != null && !entryId) return fail('ENTRY_ORDER_ID_UNCONFIRMED', 409);
    const entry: Extract<BtcSmokeReadTarget, { kind: 'ENTRY' }> = { kind: 'ENTRY', ...(entryId ? { orderId: entryId } : {}) };
    let exit: Exclude<BtcSmokeReadTarget, { kind: 'ENTRY' }> | null = null;
    if (choice !== 'ENTRY_ONLY') {
      const steps = object(row.steps);
      const record = choice === 'CLOSE' ? object(steps?._btcSmokeCloseIntent)
        : object(object(steps?._binanceBtcAlgo)?.[choice === 'STOP_LOSS' ? 'stop' : 'takeProfit']);
      const candidate: BtcSmokeReadTarget = choice === 'CLOSE'
        ? { kind: 'EXIT', clientOrderId: record?.clientOrderId, orderId: record?.orderId }
        : { kind: 'ALGO_EXIT', purpose: choice as 'STOP_LOSS' | 'TAKE_PROFIT', algoId: record?.algoId };
      exit = btcSmokeSavedExitTarget(requiredScope, steps, candidate);
      if (!exit) return fail('EXIT_INTENT_DATA_REQUIRED', 409);
    }
    const interrupted = row.state === 'ENTERING' || row.state === 'CLOSING';
    if (interrupted) {
      // An active/invalid checkpoint cannot enter recovery inspection. Check
      // before credentials so it cannot trigger authenticated venue requests.
      const plan = btcSmokeCheckpointPlan(requiredScope, row, exit ?? undefined, entryIntent);
      if (plan.code !== 'INSPECT_ONLY') return fail(plan.code, 409);
    }
    // This opt-in filters raw TESTNET + Binance + owner in the credential query
    // itself. There is no LIVE credential decryption followed by a late check.
    const creds = await loadBinanceCreds(sb, userId, row.connection_id, { testnetOnly: true });
    if (!creds.ok || creds.exchange !== 'binance' || creds.isTestnetRaw !== true || creds.testnet !== true
      || !creds.key || !creds.secret) return fail('VERIFIED_BINANCE_TESTNET_REQUIRED', 409);
    const scope: BtcReceiptScope = { ...requiredScope, isTestnetRaw: creds.isTestnetRaw };
    const reader = await createBinanceBtcSmokeReadback(creds.key, creds.secret, scope);
    if (!reader) return fail('RECEIPT_READER_UNAVAILABLE', 503);
    let read: { evidence: BtcSmokeReadEvidence; requests: number };
    let checkpoint: Extract<BtcSmokeInterruptedRead, { code: 'RECONCILE_ONLY' }> | null = null;
    if (interrupted) {
      const inspected = await reader.interrupted(row, readAttempt, exit ?? undefined,
        intended ? { snapshot: entryIntent, readCurrent: readEntryIntent } : undefined);
      if (inspected.code !== 'RECONCILE_ONLY') {
        return fail(inspected.code, inspected.code === 'CHECKPOINT_RECHECK_UNAVAILABLE' ? 503 : 409);
      }
      checkpoint = inspected;
      read = { evidence: inspected.roundTrip ?? inspected.entry, requests: inspected.requests };
    } else read = exit ? await reader.roundTrip(entry, exit) : await reader.inspect(entry);
    let latest: any;
    try { latest = await readAttempt(); } catch { return fail('SCOPE_RECHECK_UNAVAILABLE', 503); }
    if (!latest || btcSmokeCheckpointVersion(latest) !== btcSmokeCheckpointVersion(row)) return fail('READ_SCOPE_CHANGED', 409);
    const connection = await (sb as any).from('exchange_connections').select('id,user_id,exchange_id,is_testnet')
      .eq('id', row.connection_id).eq('user_id', userId).eq('exchange_id', 'binance').eq('is_testnet', true).maybeSingle();
    if (connection.error) return fail('CONNECTION_RECHECK_UNAVAILABLE', 503);
    if (!connection.data || connection.data.id !== row.connection_id || connection.data.user_id !== userId || connection.data.is_testnet !== true
      || connection.data.exchange_id !== 'binance') return fail('CONNECTION_SCOPE_CHANGED', 409);
    if (intended) {
      let latestIntent: unknown;
      try { latestIntent = await readEntryIntent(); } catch { return fail('ENTRY_INTENT_RECHECK_UNAVAILABLE', 503); }
      if (btcSmokeEntryIntentVersion(latestIntent) !== intended.version) return fail('ENTRY_INTENT_CHANGED', 409);
    }
    const state = read.evidence.state;
    return NextResponse.json({
      ok: state !== 'UNVERIFIED',
      code: state === 'UNVERIFIED' ? 'RECEIPTS_UNCONFIRMED' : state === 'PARTIAL' ? 'PARTIAL_RECEIPTS'
        : checkpoint ? 'RECONCILE_ONLY' : exit ? 'ROUND_TRIP_RECEIPTS_VERIFIED' : 'ENTRY_RECEIPT_VERIFIED',
      testId: row.id, symbol: 'BTCUSDT', choice, observedAt: new Date(scope.observedAtMs).toISOString(),
      expectedEntryQuantity: scope.expectedQuantity,
      entryQuantitySource: intended ? 'PERSISTED_ORDER_INTENT' : 'SMOKE_FILL_QUANTITY',
      evidence: read.evidence, requests: read.requests,
      roundTripComplete: exit !== null && state === 'VERIFIED',
      positionAndBooksConfirmed: false, protectionConfirmed: false,
      ...(checkpoint ? { checkpoint: { code: checkpoint.code, state: checkpoint.state,
        exitInspectionRequested: exit !== null, recoveryComplete: false } } : {}),
      recoveryComplete: false,
      historicalVerdictUnchanged: true, mayStartSmoke: false,
    }, { status: state === 'UNVERIFIED' ? 503 : 200, headers: HEADERS });
  } catch { return fail('RECEIPTS_UNAVAILABLE', 503); }
}
