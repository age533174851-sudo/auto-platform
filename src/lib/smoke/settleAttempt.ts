// src/lib/smoke/settleAttempt.ts
//
// **한 회차를 닫는 절차는 한 곳뿐이다.**
//
// 닫는 길이 둘이 됐다: 마감 시각이 되어 워커가 닫는 길(`/settle`)과
// 사람이 "지금 테스트 종료"를 눌러 닫는 길(`/cancel`). 두 곳에 각자
// 절차를 두면 **한쪽만 고쳐진다** — 이 저장소에서 가장 자주 난 고장이고,
// 하필 이 절차가 포지션을 닫고 보호주문을 지우는 절차다.
//
// 그래서 절차는 여기 하나이고, 두 라우트는 이걸 부르기만 한다.
//
// 무엇이 통과인가
// ───────────────
// 청산 주문을 보낸 것과 포지션이 없어진 것은 다른 사실이고, 포지션이 0인
// 것과 조건부 주문이 0인 것도 다른 사실이다. **재조회가 판정한다.**
// 200 응답은 접수이지 완료가 아니다.

import { stepsOf, smokeVerdict, SMOKE_STRATEGY_ID } from './smokePlan';
import { closeVerdict } from '../engine/closeEvidence';
import { orphanCleanupPlan, cleanupOutcome, residualVerdict, ownedClientOrderId, protectiveClientOrderId } from '../engine/orderOwnership';
import { ownedOrderIds, cancelLedger } from '../engine/protectionLedger';
import { cancelCompletion, type CancelCompletion } from './cancelRun';
import type { SmokeAlgoRef, SmokeAlgoSpec } from '../exchanges/binanceBtcSmokeAlgo';
import { recordBtcSmokeCloseIntent, saveBtcSmokeCloseOutcome } from './binanceBtcSmokeCloseIntent';

const step = (state: string, note: string) => ({ state, note: String(note ?? '').slice(0, 400) });

/** 절차가 어디까지 왔는가 — 화면이 '청산 중 / 정리 중'을 관측값으로 그린다 */
export type SettlePhase = 'CLOSING' | 'CLEANING_PROTECTION';

export interface SettleOptions {
  /** The exact successful CLOSING claim, required only by scoped BTC Algo attempts. */
  claimedAt?: string;
  /**
   * 사람이 "지금 테스트 종료"를 눌러 부른 것인가.
   *
   * **유지 시간을 채우지 않았다는 사실을 지우지 않는다** — HOLD를 PASS로
   * 적으면 중지된 회차가 정상 완주한 회차와 구분되지 않는다.
   */
  cancel?: boolean;
  /** 중지 사유 한 줄 */
  cancelNote?: string | null;
  /** 단계가 바뀔 때마다 부른다. 실패해도 절차는 계속한다 */
  onPhase?: (phase: SettlePhase) => Promise<void> | void;
}

export interface SettleResult {
  id: string;
  symbol: string | null;
  verdict: string;
  reason: string;
  /** 중지 판정에 필요한 증거. **판정은 여기서 만들지 않고 값만 모은다** */
  evidence: {
    positionZero: boolean | null;
    slOrderId: string | null;
    tpOrderId: string | null;
    cancelCode: string | null;
    cancelEntries: Array<{ id: string; state: string }>;
    residualCode: string | null;
    residualMine: number | null;
    residualUnknown: number | null;
  };
  /** cancel 모드일 때의 완료 판정 */
  completion: CancelCompletion | null;
}

/**
 * 한 회차를 닫고 판정까지 적는다.
 *
 * 호출 전에 **반드시 선점(claim)돼 있어야 한다** — 두 실행기가 같은 줄에
 * reduceOnly 청산을 각각 보내면 하나는 반대 방향 신규 진입이 된다.
 */
export async function settleAttempt(sb: any, row: any, opts: SettleOptions = {}): Promise<SettleResult> {
  const steps: Record<string, any> = { ...(row.steps && typeof row.steps === 'object' ? row.steps : {}) };
  steps.HOLD = opts.cancel
    ? step('SKIPPED', opts.cancelNote || '사람이 중지했습니다 — 유지 시간을 채우지 않았습니다')
    : step('PASS', `${row.hold_min}분 유지 완료`);

  const patch: Record<string, any> = {};
  let closeFence: Record<string, any> | null = null;
  const taggedAlgo = Object.prototype.hasOwnProperty.call(steps, '_binanceBtcAlgo');
  let requiresBtcCloseReceipt = taggedAlgo;
  const algo = steps._binanceBtcAlgo;
  const taggedEntryId = taggedAlgo ? ownedClientOrderId({
    owner: { strategyId: SMOKE_STRATEGY_ID, symbol: 'BTCUSDT', connectionId: row.connection_id, mode: 'TESTNET' },
    logicalKey: String(row.id ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10),
    purpose: 'ENTRY',
  }) : null;
  let algoCancelIds: { stop: string|null; takeProfit: string|null } = { stop: null, takeProfit: null };
  const evidence: SettleResult['evidence'] = {
    positionZero: null, slOrderId: row.sl_order_id ?? null, tpOrderId: row.tp_order_id ?? null,
    cancelCode: null, cancelEntries: [], residualCode: null, residualMine: null, residualUnknown: null,
  };

  const phase = async (p: SettlePhase) => {
    try { await opts.onPhase?.(p); } catch { /* 표시가 실패해도 청산은 계속한다 */ }
  };
  const blocked = (reason: string): SettleResult => ({ id: row.id, symbol: row.symbol ?? null,
    verdict: 'UNKNOWN', reason, evidence,
    completion: opts.cancel ? cancelCompletion({ positionZero: null }) : null });

  try {
    const { loadFuturesCreds, loadBinanceCreds } = await import('../exchanges/loadCreds');
    const ops = await import('../engine/venuePositionOps');

    if (taggedAlgo && (row.mode !== 'TESTNET' || row.symbol !== 'BTCUSDT'
      || !taggedEntryId || row.client_order_id !== taggedEntryId)) return blocked('BTC_CLOSE_SCOPE_UNCONFIRMED');
    const creds = taggedAlgo
      ? await loadBinanceCreds(sb, row.user_id, row.connection_id, { testnetOnly: true })
      : await loadFuturesCreds(sb, row.user_id, row.connection_id);
    if (!creds.ok) {
      if (taggedAlgo) return blocked('BTC_CLOSE_CREDENTIALS_UNCONFIRMED');
      // **자격증명을 못 읽으면 닫을 수가 없다.** 이건 UNKNOWN이지
      // "닫았다"가 아니다. HOLDING으로 되돌려 다음 주기에 다시 시도한다.
      steps.CLOSE = step('UNKNOWN', `거래소 자격증명을 읽지 못했습니다: ${(creds as any).message}`);
      await save(sb, row.id, { state: 'HOLDING', steps, settle_claimed_at: null });
      return {
        id: row.id, symbol: row.symbol ?? null, verdict: 'RETRY', reason: (creds as any).message,
        evidence, completion: opts.cancel ? cancelCompletion({ positionZero: null }) : null,
      };
    }
    const venue = {
      exchange: (creds as any).exchange as 'binance' | 'gate',
      apiKey: (creds as any).key, apiSecret: (creds as any).secret,
      testnet: (creds as any).testnet as boolean,
    };

    // Historical Binance BTC TESTNET rows have no Algo marker. They still
    // need an owned venue receipt; flatness or an ACK cannot create a fill.
    if (venue.exchange === 'binance' && row.mode === 'TESTNET' && row.symbol === 'BTCUSDT') {
      requiresBtcCloseReceipt = true;
    }

    // The new JSON marker must never reinterpret a legacy row, another symbol
    // or a LIVE connection as eligible for the BTC TESTNET venue path.
    if (taggedAlgo && (row.mode !== 'TESTNET' || row.symbol !== 'BTCUSDT' ||
        venue.exchange !== 'binance' || venue.testnet !== true || (creds as any).isTestnetRaw !== true ||
        !taggedEntryId || !/^smo-[a-zA-Z0-9]{10}BTCUSDE0$/.test(taggedEntryId) ||
        row.client_order_id !== taggedEntryId)) {
      throw new Error('BTC TESTNET Algo 정리 범위 또는 회차 ID를 확인할 수 없습니다');
    }

    // ── 청산 ──
    //
    // reduceOnly 전량청산이다. **진입 관문이 막혀 있어도 이건 나간다** —
    // 못 여는 것은 불편이고 못 닫는 것은 사고다.
    await phase('CLOSING');
    const closeT0 = Date.now();
    const before = await ops.readOpenPosition(venue, row.symbol);
    let closeRes: Awaited<ReturnType<typeof ops.closeSymbolPosition>>;
    if (taggedAlgo) {
      const p = await ops.prepareSymbolClose(venue, row.symbol, row.side,
        () => protectiveClientOrderId(taggedEntryId!, 'EXIT'));
      if (p.code !== 'READY' && p.code !== 'ALREADY_FLAT') return blocked('BTC_CLOSE_PREPARATION_UNCONFIRMED');
      if (p.code === 'READY' && !p.prepared) return blocked('BTC_CLOSE_PREPARATION_UNCONFIRMED');
      const journal = await recordBtcSmokeCloseIntent(sb, row, opts.claimedAt,
        p.code === 'READY' ? p.prepared : null, steps);
      if (journal.ok === false) return blocked(journal.code);
      closeFence = journal.fence;
      if (Object.prototype.hasOwnProperty.call(journal.fence.steps, '_btcSmokeCloseIntent')) {
        steps._btcSmokeCloseIntent = journal.fence.steps._btcSmokeCloseIntent;
      }
      closeRes = journal.prepared ? await ops.sendSymbolClose(venue, journal.prepared)
        : { attempted: false, ok: true, error: null };
    } else closeRes = await ops.closeSymbolPosition(venue, row.symbol, before.side ?? row.side);
    const after = await ops.readOpenPosition(venue, row.symbol);
    const closeMs = Date.now() - closeT0;
    // 마감 시각으로부터 얼마나 늦게 닫혔는가. **못 읽으면 null이다.**
    // 사람이 중지시킨 경우는 마감 시각과 비교할 것이 아니므로 안 적는다.
    const dueMs = row.hold_until ? Date.parse(String(row.hold_until)) : NaN;
    patch.exit_latency_ms = (!opts.cancel && Number.isFinite(dueMs))
      ? Math.max(0, Math.round(closeT0 - dueMs)) : null;
    patch.api_latency_ms_max = Math.max(Number(row.api_latency_ms_max) || 0, closeMs);

    const cv = closeVerdict({
      before: { ok: before.ok, found: before.found, amount: before.qty ?? null, error: before.error },
      order: { attempted: closeRes.attempted, ok: closeRes.ok, error: closeRes.error },
      after: { ok: after.ok, found: after.found, amount: after.qty ?? null, error: after.error },
    });

    steps.CLOSE = closeRes.attempted && closeRes.ok
      ? step('PASS', '전량 청산 주문 접수')
      : step(closeRes.attempted ? 'FAIL' : 'UNKNOWN', closeRes.error || '청산 주문을 보내지 못했습니다');

    // **접수와 0은 다른 사실이다.** 재조회가 판정한다.
    steps.POSITION_ZERO = cv.closed
      ? step('PASS', cv.reason)
      : step(cv.needsReconcile ? 'UNKNOWN' : 'FAIL', cv.reason);
    evidence.positionZero = cv.closed ? true : (cv.needsReconcile ? null : false);

    // ── 남은 보호주문 ──
    //
    // **내 것만** 취소한다 — 같은 계좌의 다른 전략이 걸어 둔 손절을
    // 지우지 않는다. **저장해 둔 정확한 거래소 주문 번호가 1순위 소유
    // 증거다.** 식별자(text) 파싱은 2순위다 — 형식이 한 번 깨지면 내
    // 주문이 UNKNOWN이 되고, UNKNOWN은 안전을 이유로 안 지우므로
    // 거래소에 계속 쌓인다. 실제로 그렇게 쌓였다(2026-08-15).
    await phase('CLEANING_PROTECTION');
    // Scoped Algo attempts own no ordinary protection orders. Neither a shared
    // strategy prefix nor a stale legacy field can authorize regular cancellation.
    const orders = taggedAlgo ? [] : await ops.readProtectiveOrders(venue, row.symbol);
    const ownedIds = ownedOrderIds({ placed: taggedAlgo ? [] : [row.sl_order_id, row.tp_order_id] });

    const plan = orphanCleanupPlan({
      position: { ok: after.ok, found: after.found, qty: after.qty },
      orders, myStrategyId: SMOKE_STRATEGY_ID, ownedIds,
    });

    // ── 취소하고 **재조회로 사라진 것까지 확인한다** ──
    //
    // 예전에는 거래소가 200을 주면 취소된 것으로 적었다. 200은 접수다.
    // `cancelExact`는 요청 → 재조회 → 아직 있으면 재시도를 최대 3바퀴
    // 돈다. **끝까지 남으면 FAIL이지 PASS가 아니다.**
    const cx = plan.cancel.length
      ? await ops.cancelExact(venue, row.symbol, plan.cancel, { attempts: 3 })
      : { attempts: [] as any[], leftover: orders, rounds: 0 };
    const ledger = cancelLedger({ ids: plan.cancel, attempts: cx.attempts, leftover: cx.leftover });
    const cleaned = cleanupOutcome({
      plan,
      cancelled: plan.ok ? ledger.entries.filter(e => e.state === 'CANCEL_CONFIRMED').map(e => e.id) : null,
    });

    // Algo identities stay out of the legacy regular-ID ledger and use a
    // different signed DELETE path. Validate they were recorded for this run.
    const algoResults: Array<{
      key: 'stop'|'takeProfit'; id: string|null;
      state: 'ABSENT'|'CANCELLED'|'PRESENT'|'UNKNOWN'|'NOT_FLAT'|'SPEC_UNRESOLVED';
    }> = [];
    if (taggedAlgo && taggedEntryId) {
      const { createBinanceBtcSmokeAlgo } = await import('../exchanges/binanceFutures');
      const adapter = await createBinanceBtcSmokeAlgo(venue.apiKey, venue.apiSecret, (creds as any).isTestnetRaw, row.symbol);
      const flat = cv.closed && after.ok === true && after.found === false && after.qty === 0;
      for (const key of ['stop', 'takeProfit'] as const) {
        const kind = key === 'stop' ? 'STOP_MARKET' : 'TAKE_PROFIT_MARKET';
        const specKey = key === 'stop' ? 'stopSpec' : 'takeProfitSpec';
        const expectedId = protectiveClientOrderId(taggedEntryId, key === 'stop' ? 'STOP_LOSS' : 'TAKE_PROFIT');
        const spec: SmokeAlgoSpec | null | undefined = algo?.[specKey];
        const ref: SmokeAlgoRef | null | undefined = algo?.[key];
        const matches = (v: SmokeAlgoSpec) => v?.clientAlgoId === expectedId && v.kind === kind &&
          (row.side === 'LONG' ? v.closeSide === 'SELL' : row.side === 'SHORT' && v.closeSide === 'BUY') &&
          typeof v.trigger === 'number' && Number.isFinite(v.trigger) && v.trigger > 0;
        if (spec === null && ref === null && key === 'takeProfit') continue;
        if (!adapter || !spec || !matches(spec) || (ref !== null &&
            (!ref || !matches(ref) || ref.trigger !== spec.trigger ||
             typeof ref.algoId !== 'string' || !/^[1-9]\d{0,19}$/.test(ref.algoId)))) {
          algoResults.push({ key, id: null, state: 'UNKNOWN' });
          continue;
        }
        if (!flat) {
          algoResults.push({ key, id: null, state: 'NOT_FLAT' });
          continue;
        }
        const ownedRef = ref ?? await adapter.recover(spec);
        if (!ownedRef) {
          algoResults.push({ key, id: null, state: 'SPEC_UNRESOLVED' });
          continue;
        }
        // Prefix is for completion evidence only, never an ordinary venue ID.
        const id = 'algo:' + ownedRef.algoId;
        algoCancelIds[key] = id;
        const state = await adapter.cancelAfterFlat(ownedRef, () => ops.readOpenPosition(venue, row.symbol));
        algoResults.push({ key, id, state });
      }
    }

    // An unknown read from either Binance book never becomes ORDERS_ZERO PASS.
    const leftover = await ops.readAllOpenOrdersForSmoke(venue, row.symbol);
    const finalPos = taggedAlgo ? await ops.readOpenPosition(venue, row.symbol) : after;
    const finalFlat = finalPos.ok === true && finalPos.found === false && finalPos.qty === 0;
    if (taggedAlgo && !finalFlat) {
      evidence.positionZero = !finalPos.ok || finalPos.qty == null ? null : false;
      steps.POSITION_ZERO = step(evidence.positionZero === false ? 'FAIL' : 'UNKNOWN', 'Algo 정리 뒤 포지션 0을 다시 확인하지 못했습니다');
    }
    const rv = residualVerdict({
      position: { ok: finalPos.ok, found: finalPos.found, qty: finalPos.qty },
      orders: leftover, myStrategyId: SMOKE_STRATEGY_ID, ownedIds,
    });
    // A lost-ACK spec may be absence-confirmed only by both complete books
    // being actually empty after the close and all targeted cleanup.
    const algoOk = algoResults.every(r => r.state === 'ABSENT' || r.state === 'CANCELLED' ||
      (r.state === 'SPEC_UNRESOLVED' && finalFlat && leftover?.length === 0));
    const algoPresent = algoResults.some(r => r.state === 'PRESENT');

    evidence.cancelCode = !algoOk ? (algoPresent ? 'STILL_PRESENT' : 'UNKNOWN') : ledger.code;
    evidence.cancelEntries = [
      ...ledger.entries.map(e => ({ id: e.id, state: e.state })),
      ...algoResults.flatMap(r => r.id ? [{ id: r.id, state:
        r.state === 'CANCELLED' || r.state === 'ABSENT' ? 'CANCEL_CONFIRMED' :
        r.state === 'PRESENT' ? 'STILL_PRESENT' : 'CANCEL_UNKNOWN' }] : []),
    ];
    evidence.residualCode = !algoOk && rv.ok ? 'ORDERS_UNKNOWN' : rv.code;
    evidence.residualMine = rv.mine.length;
    evidence.residualUnknown = rv.unknown.length;

    // 취소가 실제로 됐는지도 SL·TP **각각** 적는다. 하나로 뭉치면
    // "무엇이 안 지워졌는지"가 사라진다.
    const stateOf = (id: any) => ledger.entries.find(e => e.id === String(id ?? ''))?.state ?? null;
    const idNote = (label: string, id: any) => {
      if (!id) return `${label} 번호 없음`;
      const st = stateOf(id);
      if (st === 'CANCEL_CONFIRMED') return `${label} ${id} 취소 확인`;
      if (st === 'STILL_PRESENT') return `${label} ${id} 남음`;
      if (st === 'CANCEL_UNKNOWN') return `${label} ${id} 확인 불가`;
      return rv.knownStillPresent.includes(String(id)) ? `${label} ${id} 남음` : `${label} ${id} 없음`;
    };
    const algoNote = (key: 'stop'|'takeProfit', label: string, legacyId: unknown) => {
      const r = algoResults.find(r => r.key === key);
      if (!r) return idNote(label, legacyId);
      const verified = r.state === 'ABSENT' || r.state === 'CANCELLED' ||
        (r.state === 'SPEC_UNRESOLVED' && finalFlat && leftover?.length === 0);
      return `${label} Algo ${r.id ?? '정리'} · ${verified ? '재조회에서 없음' : r.state === 'PRESENT' ? '남음' : '확인 불가'}`;
    };
    const slNote = algoNote('stop', '손절', row.sl_order_id);
    const tpNote = algoNote('takeProfit', '익절', row.tp_order_id);

    // **취소 장부와 잔여 판정이 둘 다 통과해야 통과다.**
    const ordersOk = rv.ok && ledger.ok && algoOk && (!taggedAlgo || finalFlat);
    steps.ORDERS_ZERO = ordersOk
      ? step('PASS', `${slNote} · ${tpNote} · ${rv.reason}`)
      : (rv.code === 'ORDERS_UNKNOWN' || evidence.cancelCode === 'UNKNOWN')
        ? step('UNKNOWN', `${slNote} · ${tpNote} · ${rv.ok ? ledger.reason : rv.reason} — ${cleaned.reason}`)
        // **남으면 FAIL이다.** 그 주문이 다음 진입을 친다.
        : step('FAIL', `${slNote} · ${tpNote} · ${ledger.ok ? rv.reason : ledger.reason}`);

    // ── 대조 ──
    steps.RECONCILE = (evidence.positionZero === true && ordersOk)
      ? step('PASS', '장부와 거래소가 일치합니다 — 손절/익절 취소 확인 · 포지션 0 · 잔여 0')
      : step(cv.closed === false && !cv.needsReconcile ? 'FAIL'
        : evidence.cancelCode === 'STILL_PRESENT' ? 'FAIL'
          : rv.ok === false && rv.code !== 'ORDERS_UNKNOWN' ? 'FAIL' : 'UNKNOWN',
      `대조하지 못했습니다 — 포지션 ${cv.code} · 잔여 ${rv.code} · 취소 ${ledger.code}`);

    patch.closed_at = new Date().toISOString();
    steps._residual = { code: rv.code, mine: rv.mine, unknown: rv.unknown,
      foreign: rv.foreign, knownStillPresent: rv.knownStillPresent };
    if (taggedAlgo) steps._algoCancel = algoResults;
    steps._cancel = {
      code: evidence.cancelCode, rounds: cx.rounds,
      requested: plan.cancel,
      entries: ledger.entries,
      attempts: cx.attempts,
      leftoverReadable: cx.leftover != null,
    };
  } catch (e: any) {
    steps.CLOSE = steps.CLOSE ?? step('UNKNOWN', `청산 경로에서 예외: ${e?.message || e}`);
    steps.RECONCILE = step('UNKNOWN', String(e?.message || e));
  }

  // ── 판정 ──
  //
  // 사람이 중지시킨 회차는 **PASS가 아니다** — 유지 시간을 안 채웠으므로
  // 통과라고 부를 수 없다. 대신 정리가 끝났는지를 따로 판정한다.
  const completion = opts.cancel ? cancelCompletion({
    positionZero: evidence.positionZero,
    slOrderId: algoCancelIds.stop ?? evidence.slOrderId, tpOrderId: algoCancelIds.takeProfit ?? evidence.tpOrderId,
    cancelEntries: evidence.cancelEntries, cancelCode: evidence.cancelCode,
    residualCode: evidence.residualCode,
    residualMine: evidence.residualMine, residualUnknown: evidence.residualUnknown,
  }) : null;

  // For Binance BTC TESTNET, including legacy rows without an Algo marker,
  // flatness and order ACK do not prove an owned venue fill.
  if (requiresBtcCloseReceipt) {
    const note = evidence.positionZero === true
      ? '포지션 0은 확인했으나, 거래소 청산 체결 영수증은 확인하지 못했습니다'
      : '거래소 청산 체결 영수증을 확인하지 못했습니다';
    steps._closeFill = { state: 'UNVERIFIED', reason: note };
    if (steps.CLOSE?.state === 'PASS' || (evidence.positionZero === true && steps.CLOSE?.state !== 'FAIL')) {
      steps.CLOSE = step('UNKNOWN', note);
    }
  } else if (evidence.positionZero === true) {
    try {
      const { recordLedgerEvent } = await import('../ledger/writeLedger');
      await recordLedgerEvent(sb, {
        userId: row.user_id,
        // 스모크는 TESTNET 전용이다(052 CHECK). 그래도 값에서 읽는다.
        env: 'TESTNET',
        connectionId: row.connection_id, kind: 'FILL',
        strategyId: SMOKE_STRATEGY_ID, symbol: row.symbol,
        venueOrderId: row.exit_order_id != null ? String(row.exit_order_id) : null,
        orderIntentId: row.entry_order_id != null ? String(row.entry_order_id) : null,
        amount: 0,
        quantity: row.entry_qty == null ? null : Number(row.entry_qty),
        price: row.exit_avg_price == null ? null : Number(row.exit_avg_price),
        occurredAtMs: Date.now(),
        source: 'EXCHANGE_FILL',
        correlationId: String(row.id ?? ''),
        note: opts.cancel ? '사람이 중지 — 즉시 청산' : '마감 시각 청산',
      }, 'smoke-settle');
    } catch { /* 기록 실패가 청산을 막지 않는다 */ }
  }

  const list = stepsOf(steps);
  const v = smokeVerdict(list);
  const state = opts.cancel
    ? (completion!.ok ? 'CANCELLED' : 'FAIL')
    : (v.code === 'PASS' ? 'PASS' : v.code === 'RUNNING' ? 'FAIL' : v.code === 'UNKNOWN' ? 'FAIL' : v.code);
  const verdict = opts.cancel ? (completion!.ok ? 'CANCELLED' : 'FAIL') : v.code;
  const reason = opts.cancel ? completion!.reason : v.reason;

  if (requiresBtcCloseReceipt) {
    // Legacy callers claim CLOSING before entering this function. Persist only
    // against that exact snapshot; SDK errors and lost claims are not completion.
    const legacyFence = !taggedAlgo && typeof opts.claimedAt === 'string'
      && Number.isFinite(Date.parse(opts.claimedAt))
      ? { ...row, state: 'CLOSING', settle_claimed_at: opts.claimedAt } : null;
    const fence = taggedAlgo ? closeFence : legacyFence;
    if (!fence || !await saveBtcSmokeCloseOutcome(sb, fence, { ...patch, state, steps, verdict, reason })) {
      return blocked('BTC_CLOSE_OUTCOME_UNCONFIRMED');
    }
  } else await save(sb, row.id, { ...patch, state, steps, verdict, reason });
  return { id: row.id, symbol: row.symbol ?? null, verdict, reason, evidence, completion };
}

export async function save(sb: any, id: string, patch: Record<string, any>): Promise<void> {
  try {
    await sb.from('smoke_tests').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
  } catch { /* 다음 주기에 다시 적힌다 */ }
}
