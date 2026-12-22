// src/lib/smoke/startAttempt.ts
//
// **한 회차를 시작한다 — 사람이 눌렀든 워커가 이어 갔든 같은 경로로.**
//
// 왜 함수로 빼는가
// ────────────────
// 1회차는 사람이 버튼을 눌러 시작하고, 2회차부터는 워커가 이어 간다.
// 두 곳에 각자 시작 절차를 두면 **한쪽만 고쳐진다** — 이 저장소에서
// 가장 자주 난 고장이다. 실제로 그 모양으로 난 것이:
//   · 저장에는 strategyId를 실었는데 토글에는 안 실은 것
//   · SL은 거는데 TP는 안 거는 것
//   · 진입 id는 소유권을 새겼는데 SL/TP id는 이어 붙인 것
//
// 그래서 시작은 여기 하나뿐이다.
//
// 여기서 새로 판정하지 않는다
// ───────────────────────────
// 사전 확인 · 진입 관문 · 실제 체결가 기준 SL/TP · 되읽기 · 진입 완료
// 판정은 전부 이미 있다. 이 파일은 **순서대로 부르고 결과를 적을 뿐**이다.

import {
  preflightVerdict, holdUntilMs, unprotectedExposureVerdict,
  smokeTestnetVerdict, unresolvedExposureBlock, exposureGateAfterVenueCheck,
  exposureVerdictAfterRecovery, type ExposureRecoveryOutcome,
  SMOKE_STRATEGY_ID, type ExposureBlockVerdict,
} from './smokePlan';
import { GATE_RECOVERY_KEY, gateRecoveryTimes, isGateRecoveryCandidate } from './gateRecovery';
import { residualVerdict } from '../engine/orderOwnership';
import { ownedOrderIds } from '../engine/protectionLedger';
import type { SmokeAlgoRecord } from '../exchanges/binanceBtcSmokeAlgo';
import { resolveExitPolicy, liquidationGuard, DEFAULT_EXIT_POLICY_ID } from '../strategies/exitPolicy';

// 누가 이 회차를 깨웠는가.
//
// **`GITHUB_DISPATCH`는 사람이 화면을 열지 않고 돌린 스모크다** —
// 09:00 KST 전략 평가가 낸 주문과 장부에서 섞이지 않게 따로 적는다.
export type AttemptSource = 'USER' | 'FLY_WORKER' | 'GITHUB_FALLBACK' | 'GITHUB_DISPATCH';

export interface StartAttemptInput {
  userId: string;
  connectionId: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  marginUsd: number;
  leverage: number;
  holdMin: number;
  /** 반복 묶음. 1회짜리 단독 실행이면 null */
  runId?: string | null;
  attemptNo?: number | null;
  source: AttemptSource;
  exitPolicyId?: string | null;
}

export interface StartAttemptResult {
  ok: boolean;
  code: 'STARTED' | 'BLOCKED' | 'FAILED' | 'UNKNOWN' | 'ERROR' | 'DUPLICATE';
  /** 만들어진 smoke_tests 줄. 만들지도 못했으면 null */
  row: any | null;
  message: string;
  status: number;
}

const step = (state: string, note: string) => ({ state, note: String(note ?? '').slice(0, 400) });
const isMissing = (m: any) => /does not exist|schema cache|relation/i.test(String(m));

async function save(sb: any, id: string, patch: Record<string, any>): Promise<void> {
  try {
    await sb.from('smoke_tests').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
  } catch { /* 다음 갱신에서 다시 적힌다 */ }
}

/**
 * 한 회차를 끝까지 연다: 사전확인 → 진입 → 체결 → 체결가 기준 SL/TP →
 * 되읽기 → 마감 시각 저장.
 *
 * **청산은 여기서 하지 않는다.** 마감 시각을 DB에 적고 끝낸다 —
 * 브라우저를 닫아도 워커가 닫으라고 만든 기능이다.
 */
export async function startAttempt(sb: any, i: StartAttemptInput): Promise<StartAttemptResult> {
  const startedMs = Date.now();
  const fail = (code: StartAttemptResult['code'], message: string, status = 200, row: any = null)
    : StartAttemptResult => ({ ok: false, code, row, message, status });

  // ── 자격증명 ──
  const { loadFuturesCreds } = await import('../exchanges/loadCreds');
  const creds = await loadFuturesCreds(sb, i.userId, i.connectionId);
  if (!creds.ok) return fail('ERROR', (creds as any).message, (creds as any).status);

  const exchange = (creds as any).exchange as 'binance' | 'gate';
  const testnet = (creds as any).testnet as boolean;

  // ── 스모크는 **확인된 테스트넷 연결**에만 주문을 낸다 ──
  //
  // 저장소 규칙(`is_testnet !== false`가 테스트넷)보다 좁다. 그 규칙은
  // 읽기·조회에 맞지만, 스모크는 **없던 주문을 새로 만든다.** 테스트넷
  // 호스트로 나간다는 것과 그 계좌가 테스트넷임이 확인됐다는 것은
  // 다른 사실이다.
  //
  // 해석 체계는 건드리지 않는다 — `loadFuturesCreds`가 날것을 함께
  // 돌려주고, 더 좁게 볼 이 경로만 그것을 본다.
  const tv = smokeTestnetVerdict((creds as any).isTestnetRaw);
  if (!tv.ok) return fail('ERROR', tv.reason, 403);

  // ── 정리되지 않은 노출 위에 새 회차를 열지 않는다 ──
  //
  // `preflightVerdict`는 **요청한 종목만** 본다. 보호 없는 노출은
  // 다른 종목에 남아 있을 수 있으므로 **연결 단위**로 한 번 더 본다.
  //
  // POSITION_ZERO와 ORDERS_ZERO가 모두 PASS여야 차단이 풀린다.
  // 50개만 읽으면 그 이전의 미해결 노출이 사라진 것처럼 보인다.
  // 안전한 상한(1000)에 닿으면 전체를 확인한 것이 아니므로 차단한다.
  let blk: ExposureBlockVerdict;
  // ①이 내린 결론. **try 밖에 둔다** — try 안에서만 알면 뒤에서 못 쓴다.
  let recovery: ExposureRecoveryOutcome = 'NOT_APPLICABLE';
  try {
    const { data, error } = await sb.from('smoke_tests')
      .select('id, connection_id, steps, state, mode, symbol')
      .eq('user_id', i.userId).eq('connection_id', i.connectionId)
      .order('created_at', { ascending: false }).limit(1000);
    if (error) throw new Error(error.message);
    if (!Array.isArray(data)) throw new Error('스모크 장부 조회 결과가 배열이 아닙니다');
    if (data.length >= 1000) {
      return fail('BLOCKED', '스모크 장부가 조회 상한(1000건)에 도달했습니다 — '
        + '과거 미해결 노출을 모두 확인할 수 없어 새 주문을 차단합니다', 503);
    }
    blk = unresolvedExposureBlock({ rows: data, connectionId: i.connectionId });

    // ── 두 복구 경로가 겹친다. **둘 중 어느 것도 건너뛰지 않는다** ──
    //
    // 이 자리에 서로 다른 시기에 들어온 길이 둘 있다.
    //
    //   ① Gate TESTNET 전용 복구 (이 블록)
    //        막힌 줄들이 전부 `isGateRecoveryCandidate`이고 확인 시각이
    //        찍혀 있으면, 그 종목들을 Gate에 **다시 물어** 0이면 받아들인다.
    //
    //   ② 연결 단위 거래소 증거 복구 (이 try 뒤의 `exposureGateAfterVenueCheck`)
    //        거래소에 이 연결의 포지션 0 · 일반 주문 0 · 조건부 주문 0이
    //        **읽혀야만** 풀린다. 거래소를 가리지 않는다.
    //
    // 합칠 때 ①의 거절을 전부 `return`으로 두면 ②가 **한 번도 실행되지
    // 않는다.** ①의 첫 조건이 `exchange !== 'gate'`라서 바이낸스는 즉시
    // 409로 끝나고, ②는 만들어 놓고 부르는 곳이 없는 코드가 된다.
    //
    // 그래서 ①의 결론을 **세 종류**로 나눈다. 처음에 둘로만 나눴다가
    // 고장났다 — 성공에 이름이 없어서 아래 ②가 그것을 덮었다:
    //
    //   **해당 없음**  — Gate가 아니다 · 테스트넷이 아니다 · 막힌 줄이
    //                   없다 · 복구 후보가 아니다.
    //                   이건 "노출이 있다"가 아니라 "이 복구 수단이
    //                   적용되지 않는다"다. 여기서 끝내지 않고 ②로 넘긴다.
    //
    //   **증거 거절**  — Gate 계약 이름을 만들 수 없다 · Gate가 0이 아니다 ·
    //                   남은 줄이 여전히 막혀 있다.
    //                   이건 실제 증거다. 그대로 409로 막는다.
    //
    //   **증거로 풀림** — 대상 종목 전부에서 Gate가 0을 돌려줬고 남은
    //                   줄도 막히지 않았다. `recovery`에 적고 **②를
    //                   묻지 않는다.** 넘기면 ②가 `EXPOSURE_UNKNOWN`만
    //                   풀 수 있어 `NOT_CLEARABLE`로 되막는다.
    //
    // 그래서 **어느 경로의 증거 거절도 살아 있고**, 풀리는 길은 둘 중
    // 하나가 실제 증거로 0을 확인했을 때뿐이다. ②는 `EXPOSURE_UNKNOWN`
    // 차단만 풀 수 있고 세 장부 중 하나라도 못 읽으면 `READ_FAILED`로
    // 막는다(`legacyExposureClearance`) — 못 읽은 것을 0으로 적지 않는다.
    if (blk.blocked) {
      const blockedRows = data.filter(row => blk.offenders.includes(row.id));
      const gateRecoveryApplies = exchange === 'gate' && testnet
        && blockedRows.length > 0
        && blockedRows.every(row => isGateRecoveryCandidate(row)
          && gateRecoveryTimes(row.steps?.[GATE_RECOVERY_KEY], startedMs)?.confirmedAt != null);

      if (gateRecoveryApplies) {
        // Recheck each recovered symbol and the proposed entry symbol before accepting recovery.
        const { toGateContract } = await import('../exchanges/gatePlan');
        const { readGateTestnetExposure } = await import('../exchanges/gateFutures');
        const symbols = new Set<string>([i.symbol, ...blockedRows.map(row => row.symbol)]);
        for (const symbol of symbols) {
          const contract = typeof symbol === 'string' ? toGateContract(symbol) : null;
          if (!contract) return fail('BLOCKED', blk.reason, 409);
          const current = await readGateTestnetExposure(creds.key, creds.secret, contract);
          if (Object.values(current).some(count => count !== 0)) {
            return fail('BLOCKED', `Gate TESTNET ${symbol} 포지션과 두 주문 목록의 잔여 0을 확인하지 못했습니다`, 409);
          }
        }

        const remaining = unresolvedExposureBlock({
          rows: data.filter(row => !blk.offenders.includes(row.id)), connectionId: i.connectionId,
        });
        if (remaining.blocked) return fail('BLOCKED', remaining.reason, 409);

        // ★ **여기까지 왔으면 ①이 증거로 풀었다.** 그 사실에 이름을 준다.
        //   예전에는 이 자리가 그냥 흘러내렸고, 아래 ②가 같은 차단을
        //   `NOT_CLEARABLE`로 되막아 ①이 푸는 차단이 하나도 없었다.
        recovery = 'CLEARED_BY_RECHECK';
      }
    }
  } catch (e: any) {
    // 테이블 누락도 실패다. "첫 실행" 여부를 테이블 누락으로 추정하지 않는다.
    const msg = String(e?.message || e);
    const unread = unresolvedExposureBlock({ rows: null, connectionId: i.connectionId });
    return fail('BLOCKED', `${unread.reason} (${msg})`, 503);
  }

  // ── 막혔으면 **사람에게 넘기기 전에 거래소에 직접 물어본다** ──
  //
  // 옛 회차가 `UNKNOWN`으로 끝나면 장부만으로는 영영 풀리지 않는다.
  // 그렇다고 장부를 손으로 고쳐서 푸는 길을 열면 관문이 의미를 잃는다.
  // 그래서 **푸는 근거를 장부가 아니라 거래소에 둔다** — 지금 이 연결에
  // 포지션 0 · 일반 주문 0 · 조건부 주문 0이 **읽혀야만** 열린다.
  //
  // 옛 회차의 판정은 그대로 UNKNOWN으로 남는다. 아무것도 쓰지 않고,
  // 증거를 저장해 두고 재사용하지도 않는다 — 다음 회차는 다시 읽는다.
  //
  // **①이 이미 증거로 풀었으면 ②를 묻지 않는다.** 두 경로는 서로 다른
  // 차단 코드를 푼다 — ①은 `UNPROTECTED_UNRESOLVED`, ②는
  // `EXPOSURE_UNKNOWN`뿐이다. ①의 성공을 ②에 넘기면 ②가 "기계가 풀지
  // 않는 차단"이라며 되막는다. 그 판단을 `exposureVerdictAfterRecovery`
  // **한 곳**에 둔다 — 호출부가 각자 해석하면 또 갈린다.
  const afterRecovery = exposureVerdictAfterRecovery({ block: blk, recovery });
  let gate: ExposureBlockVerdict = afterRecovery;
  if (afterRecovery.consultVenue) {
    const vops = await import('../engine/venuePositionOps');
    const reads = await vops.readConnectionExposureForSmoke({
      exchange, apiKey: (creds as any).key, apiSecret: (creds as any).secret, testnet,
    });
    gate = exposureGateAfterVenueCheck({ block: blk, ...reads });
  }
  if (gate.blocked) return fail('BLOCKED', gate.reason, 409);

  // ── 킬스위치 ──
  //
  // 다른 실행기와 **같은 관문**이다. 반복 중이라고 예외를 두면
  // 사람이 킬스위치를 켠 뒤에도 남은 회차가 계속 나간다.
  try {
    const { killSwitchGate } = await import('../risk/killSwitch');
    const ksg = await killSwitchGate(sb, i.connectionId);
    if (!ksg.allowed) return fail('BLOCKED', ksg.message, ksg.status);
  } catch (e: any) {
    return fail('ERROR', `킬스위치를 확인하지 못해 막았습니다: ${e?.message || e}`, 503);
  }

  // ── 청산 정책 · 청산가 관문 ──
  const ep = resolveExitPolicy(i.exitPolicyId ?? DEFAULT_EXIT_POLICY_ID);
  if (!ep.ok || !ep.spec) return fail('ERROR', ep.message, 400);
  const lg = liquidationGuard({ leverage: i.leverage, stopPct: ep.spec.stopPct });
  if (!lg.ok) return fail('BLOCKED', lg.reason, 400);
  const tpRequired = ep.spec.takeProfitPct != null && ep.spec.takeProfitPct > 0;

  // ── 사전 확인 ──
  //
  // **남의 것을 덮지 않는다.** 그리고 반복에서는 이 확인이 곧
  // "직전 회차가 제대로 치워졌는가"의 마지막 관문이다.
  const ops = await import('../engine/venuePositionOps');
  const venue = { exchange, apiKey: (creds as any).key, apiSecret: (creds as any).secret, testnet };

  const apiT0 = Date.now();
  const posBefore = await ops.readOpenPosition(venue, i.symbol);
  // Binance has TWO disjoint order books: ordinary + Algo conditional.
  // Regular 0 alone never authorizes a new smoke position.
  const ordersBefore = await ops.readAllOpenOrdersForSmoke(venue, i.symbol);
  let apiMax = Date.now() - apiT0;

  const pf = preflightVerdict({
    position: { ok: posBefore.ok, found: posBefore.found, qty: posBefore.qty },
    orders: ordersBefore,
  });

  // ── 줄을 만든다 ──
  //
  // 사전 확인에 실패해도 **줄은 남긴다.** 왜 시작하지 못했는지가
  // 어디에도 없으면 반복이 조용히 멈춘 것처럼 보인다.
  let row: any = null;
  try {
    const { data, error } = await sb.from('smoke_tests').insert({
      user_id: i.userId, connection_id: i.connectionId,
      symbol: i.symbol, side: i.side, mode: 'TESTNET',
      margin_usd: i.marginUsd, leverage: i.leverage, hold_min: i.holdMin,
      run_id: i.runId ?? null, attempt_no: i.attemptNo ?? null,
      dispatch_source: i.source,
      state: pf.ok ? 'ENTERING' : 'BLOCKED',
      steps: { PREFLIGHT: step(pf.ok ? 'PASS' : 'FAIL', pf.reason) },
      ...(pf.ok ? {} : { verdict: 'BLOCKED', reason: pf.reason, closed_at: new Date().toISOString() }),
    }).select('*').single();
    if (error) throw new Error(error.message);
    row = data;
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (isMissing(msg)) {
      return fail('ERROR', 'smoke_tests 표가 아직 없습니다 — 마이그레이션 052·053을 자동으로 적용하는 중입니다', 503);
    }
    if (/duplicate key|unique constraint/i.test(msg)) {
      // 같은 회차를 둘이 동시에 시작하려 했거나, 같은 종목에 이미 돈다.
      return fail('DUPLICATE',
        `${i.symbol}에 진행 중인 스모크 테스트가 이미 있습니다 — 두 개를 동시에 돌리지 않습니다`, 409);
    }
    return fail('ERROR', msg, 500);
  }

  if (!pf.ok) return { ok: false, code: 'BLOCKED', row, message: pf.reason, status: 200 };

  // ── 진입 ──
  const steps: Record<string, any> = { PREFLIGHT: step('PASS', pf.reason) };
  try {
    const { executeOrder } = await import('../engine/orderExecutor');
    const { ownedClientOrderId } = await import('../engine/orderOwnership');
    const { enteredVerdict, safeReason } = await import('../engine/entryEvidence');

    // **같은 회차는 같은 id.** 재시도가 중복 주문이 되지 않는다.
    // 회차 줄의 id가 열쇠라 회차마다 다르고 재시도에는 같다.
    const clientOrderId = ownedClientOrderId({
      owner: { strategyId: SMOKE_STRATEGY_ID, symbol: i.symbol, connectionId: i.connectionId, mode: 'TESTNET' },
      logicalKey: String(row.id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 10),
      purpose: 'ENTRY',
    });

    const priceT0 = Date.now();
    const ref = await priceOf(exchange, i.symbol, testnet);
    apiMax = Math.max(apiMax, Date.now() - priceT0);
    if (ref == null || ref <= 0) {
      steps.ENTRY = step('FAIL', '현재가를 읽지 못해 수량을 정할 수 없었습니다');
      await save(sb, row.id, { state: 'FAIL', verdict: 'FAIL', steps,
        reason: '현재가를 읽지 못했습니다', closed_at: new Date().toISOString(),
        client_order_id: clientOrderId, api_latency_ms_max: apiMax });
      return { ok: false, code: 'FAILED', row, message: '현재가를 읽지 못했습니다', status: 200 };
    }
    const quantity = (i.marginUsd * i.leverage) / ref;

    const btcSmoke = exchange === 'binance' && i.symbol === 'BTCUSDT';
    const persistAlgoIntent = async (record: SmokeAlgoRecord) => {
      // Never create a conditional order without a persisted, owned cleanup key.
      // Use readback from this exact ENTERING row, not success of awaiting HTTP.
      try {
        const next = { ...steps, _binanceBtcAlgo: record };
        const w = await sb.from('smoke_tests').update({ steps: next, client_order_id: clientOrderId,
          updated_at: new Date().toISOString() }).eq('id', row.id).eq('state', 'ENTERING')
          .select('id').maybeSingle();
        if (w?.error || w?.data?.id !== row.id) return false;
        steps._binanceBtcAlgo = record;
        return true;
      } catch { return false; }
    };
    const orderT0 = Date.now();
    const exec = await executeOrder(sb, {
      userId: i.userId, connectionId: i.connectionId,
      // **전략 성과에 섞이지 않게** 스모크 전용 태그를 붙인다.
      signalId: `${SMOKE_STRATEGY_ID}:${row.id}`,
      clientOrderId,
      exchange, mode: 'TESTNET', source: 'MANUAL',
      protectionPolicy: 'REQUIRED',
      ...(btcSmoke ? { btcSmokeAlgo: { isTestnetRaw: (creds as any).isTestnetRaw,
        persist: persistAlgoIntent } } : {}),
      stopLoss: i.side === 'LONG' ? ref * (1 - ep.spec.stopPct / 100) : ref * (1 + ep.spec.stopPct / 100),
      takeProfit: i.side === 'LONG' ? ref * (1 + (ep.spec.takeProfitPct ?? 0) / 100)
        : ref * (1 - (ep.spec.takeProfitPct ?? 0) / 100),
      exitPct: {
        stopPct: ep.spec.stopPct,
        takeProfitPct: ep.spec.takeProfitPct ?? null,
        requireTakeProfit: tpRequired,
      },
      apiKey: (creds as any).key, apiSecret: (creds as any).secret,
      plan: {
        approved: true, symbol: i.symbol, side: i.side,
        riskAmount: i.marginUsd, riskAmountWithCosts: i.marginUsd,
        stopDistancePct: ep.spec.stopPct, effectiveStopPct: ep.spec.stopPct,
        positionSize: i.marginUsd * i.leverage, quantity,
        requiredMargin: i.marginUsd, leverage: i.leverage,
        entryPrice: ref,
        liquidationPrice: i.side === 'LONG'
          ? ref * (1 - (lg.liquidationDistancePct ?? 0.6) / 100)
          : ref * (1 + (lg.liquidationDistancePct ?? 0.6) / 100),
        liquidationDistancePct: lg.liquidationDistancePct ?? 0,
        notes: [
          `스모크 테스트 ${row.id}`,
          i.runId ? `반복 ${i.attemptNo}회차` : '단독 실행',
          `청산 정책 ${ep.spec.id} v${ep.spec.version}`,
        ],
      } as any,
    } as any);
    if (btcSmoke && exec?.btcSmokeAlgo && steps._binanceBtcAlgo) {
      steps._binanceBtcAlgo = exec.btcSmokeAlgo;
    }
    const entryLatencyMs = Date.now() - orderT0;
    apiMax = Math.max(apiMax, entryLatencyMs);

    const recordedBtcFill = exchange === 'binance' && i.symbol === 'BTCUSDT'
      && exec?.settled === true && Number(exec?.filledQty) > 0;
    steps.ENTRY = recordedBtcFill && exec?.ok === false
      ? step('PASS', `진입 체결 후 실행 실패: ${exec?.message || exec?.status}`)
      : (exec?.status === 'REJECTED' || exec?.status === 'FAILED')
        ? step('FAIL', `진입 실패: ${exec?.message || exec?.status}`)
        : step('PASS', `주문 접수 · ${exec?.status ?? ''} ${exec?.exchangeOrderId ?? ''}`.trim());

    const posT0 = Date.now();
    const posAfter = await ops.readOpenPosition(venue, i.symbol);
    apiMax = Math.max(apiMax, Date.now() - posT0);

    const ev = enteredVerdict({
      expectedSide: i.side,
      settled: exec?.settled ?? null,
      filledQty: exec?.filledQty ?? null,
      avgPrice: exec?.avgPrice ?? null,
      rejected: btcSmoke ? exec?.status === 'REJECTED' && !recordedBtcFill : exec?.ok === false,
      // **거래소가 왜 거절했는지 함께 넘긴다.** 여기는 실제 TESTNET
      // 주문이 나가는 경로다 — 스모크가 FAIL로 끝났을 때 사유가 없으면
      // 사람이 거래소 화면을 따로 열어 봐야 한다.
      rejectedReason: exec?.ok === false ? (exec?.message ?? null) : null,
      position: posAfter,
      leverageConfirmed: exec?.leverageConfirmed ?? null,
      positionModeConfirmed: exec?.positionModeConfirmed ?? null,
      stop: exec?.protection?.stop ?? null,
      takeProfit: exec?.protection?.takeProfit ?? null,
      takeProfitRequired: tpRequired,
    });

    const filled = Number(exec?.filledQty) > 0 && exec?.settled === true;
    steps.FILL = filled
      ? step('PASS', `체결 ${exec?.filledQty} @ ${exec?.exitBasis?.basisPrice ?? exec?.avgPrice} (${entryLatencyMs}ms)`)
      : step(exec?.settled === false ? 'UNKNOWN' : 'FAIL',
        `체결을 확인하지 못했습니다 — 수량 ${exec?.filledQty ?? '?'} · 확정 ${exec?.settled ?? '?'}`);

    const sl = exec?.protection?.stop;
    steps.STOP = sl?.found ? step('PASS', `되읽기 확인 · 트리거 ${sl.triggerPrice}`)
      : step(exec?.protection?.readOk === false ? 'UNKNOWN' : 'FAIL',
        exec?.protection?.reason || '손절을 거래소에서 확인하지 못했습니다');

    const tp = exec?.protection?.takeProfit;
    steps.TAKE_PROFIT = tp?.found ? step('PASS', `되읽기 확인 · 트리거 ${tp.triggerPrice}`)
      : !tpRequired ? step('SKIPPED', '이 정책은 익절을 걸지 않습니다')
        : step(exec?.protection?.readOk === false ? 'UNKNOWN' : 'FAIL',
          '익절을 거래소에서 확인하지 못했습니다');

    const common = {
      client_order_id: clientOrderId,
      entry_order_id: exec?.exchangeOrderId ?? null,
      entry_avg_price: exec?.exitBasis?.basisPrice ?? exec?.avgPrice ?? null,
      entry_qty: exec?.filledQty ?? null,
      ref_price: ref,
      // **되읽기 번호를 먼저 쓰고, 없으면 등록 응답 번호를 쓴다.**
      // 둘 중 하나만 저장하면 나머지 경우에 번호가 비고, 번호가 없으면
      // 정리할 때 소유 증거가 text 파싱뿐이 된다 — 그게 깨져서
      // Gate에 조건부 주문이 남았다(2026-08-15).
      sl_order_id: sl?.orderId ?? (exec as any)?.slOrderId ?? null,
      tp_order_id: tp?.orderId ?? (exec as any)?.tpOrderId ?? null,
      sl_trigger: sl?.triggerPrice ?? null, tp_trigger: tp?.triggerPrice ?? null,
      entry_latency_ms: entryLatencyMs,
      slippage_pct: exec?.exitBasis?.slippagePct ?? null,
      api_latency_ms_max: apiMax,
    };

    if (!ev.entered) {
      // **모르는 상태에서 다시 주문하지 않는다.** 반복에서는 이 판정이
      // 다음 회차를 멈추는 근거가 된다.
      steps.HOLD = step('SKIPPED', '진입이 확정되지 않아 유지 단계로 가지 않았습니다');

      // ── 줄을 닫기 전에 거래소에 **한 번 더** 묻는다 ──
      //
      // `posAfter`는 실행기가 되돌리기(`undoEntry`)를 끝낸 직후의 값인데,
      // **그 되돌리기 자체가 실패할 수 있다.** 그러면 보호주문 없는
      // 포지션이 거래소에 남는다.
      //
      // 예전에는 여기서 `closed_at`을 적고 끝냈다. 그런데 `/settle`은
      // `state = 'HOLDING'`인 줄만 고르므로 **닫힌 줄은 아무도 다시 보지
      // 않는다.** 노출이 조용히 방치되는 길이 그것이었다.
      const reT0 = Date.now();
      const posRecheck = await ops.readOpenPosition(venue, i.symbol);
      apiMax = Math.max(apiMax, Date.now() - reT0);

      const ex = unprotectedExposureVerdict({ code: ev.code, position: posRecheck });
      // **못 읽은 것을 0으로 적지 않는다.** 판정이 준 값을 그대로 쓴다.
      steps.POSITION_ZERO = step(ex.positionZero, ex.reason);

      // ── 미결 주문도 다시 읽는다 ──
      //
      // **2026-10-16 TESTNET 실측에서 여기가 비어 있었다.**
      // 진입이 -1111로 거절됐는데 `ORDERS_ZERO`가 `PENDING`으로 남았다.
      // 보호주문을 걸기도 전에 거절됐으니 남은 것이 없을 가능성이
      // 높지만, **높다는 것과 확인했다는 것은 다르다.** 진입 직전
      // 단계에서 조건부 주문이 먼저 들어갔을 수도 있다.
      //
      // 판정은 `residualVerdict` 하나가 한다 — `settleAttempt`가 쓰는
      // 그것이다. 여기서 따로 세면 같은 판단이 두 곳에 생긴다.
      const ordersAfter = await ops.readAllOpenOrdersForSmoke(venue, i.symbol);
      const rv = residualVerdict({
        position: { ok: posRecheck.ok === true, found: posRecheck.found === true,
          qty: posRecheck.qty ?? null },
        orders: ordersAfter,
        myStrategyId: SMOKE_STRATEGY_ID,
        // 이번 회차가 건 보호주문 번호. 진입 전 거절이면 비어 있다.
        ownedIds: ownedOrderIds({ placed: [common.sl_order_id, common.tp_order_id] }),
      });
      steps.ORDERS_ZERO = rv.ok
        ? step('PASS', rv.reason)
        : step(rv.code === 'ORDERS_UNKNOWN' || rv.code === 'POSITION_NOT_ZERO'
          ? 'UNKNOWN' : 'FAIL', rv.reason);

      const verdict = ev.code === 'ENTERED_UNPROTECTED' ? 'FAIL' : 'UNKNOWN';
      const why = `${ev.reason} · ${ex.reason}`
        + (recordedBtcFill && exec?.ok === false ? ` · 체결 후 보호 처리 실패(${safeReason(exec.message)})` : '');

      if (ex.handoff === 'SETTLE' || (btcSmoke && steps._binanceBtcAlgo && !rv.ok)) {
        // **줄을 닫지 않는다.** 마감 시각을 지금으로 적어 다음 정산
        // 회차가 집어 가게 한다.
        //
        // 여기서 청산을 직접 보내지 않는 이유: 보내는 일은
        // `settleAttempt` 하나가 한다 — 선점(compare-and-set) ·
        // reduceOnly 전량청산 · 재조회로 0 확인 · **내 보호주문만**
        // 취소까지 이미 거기 있다. 여기서 한 번 더 보내면 같은 주문을
        // 내는 곳이 둘이 되고, 그게 중복 청산의 모양이다.
        //
        // 그리고 정산은 회차당 한 번씩만 보낸다 — 무제한 재주문이 아니다.
        await save(sb, row.id, {
          ...common, state: 'HOLDING', steps,
          hold_until: new Date(startedMs).toISOString(),
          verdict: null,
          reason: why,
        });
        return { ok: false, code: verdict === 'FAIL' ? 'FAILED' : 'UNKNOWN', row,
          message: why, status: 200 };
      }

      await save(sb, row.id, {
        ...common, state: verdict, verdict, steps, reason: why,
        closed_at: new Date().toISOString(),
      });
      return { ok: false, code: verdict === 'FAIL' ? 'FAILED' : 'UNKNOWN', row, message: why, status: 200 };
    }

    // ── 마감 시각을 DB에 적는다 ──
    const until = holdUntilMs(startedMs, i.holdMin);
    if (until == null) {
      steps.HOLD = step('FAIL', '마감 시각을 만들지 못했습니다');
      await save(sb, row.id, { ...common, state: 'FAIL', verdict: 'FAIL', steps,
        reason: '마감 시각을 만들지 못했습니다', closed_at: new Date().toISOString() });
      return { ok: false, code: 'FAILED', row, message: '마감 시각을 만들지 못했습니다', status: 200 };
    }
    steps.HOLD = step('RUNNING', `${i.holdMin}분 유지 — ${new Date(until).toISOString()}에 청산합니다`);

    await save(sb, row.id, {
      ...common, state: 'HOLDING', steps,
      hold_until: new Date(until).toISOString(),
      reason: `진입 확인 · ${i.holdMin}분 뒤 자동 청산`,
    });

    const { data: fresh, error: readbackError } = await sb.from('smoke_tests').select('*').eq('id', row.id).maybeSingle();
    if (btcSmoke && (readbackError || fresh?.state !== 'HOLDING'
      || fresh?.client_order_id !== clientOrderId || !fresh?.steps?._binanceBtcAlgo
      || fresh?.hold_until == null || Date.parse(fresh.hold_until) !== until)) {
      return fail('UNKNOWN', '체결 뒤 정산 예약을 장부에서 확인하지 못했습니다. 재진입 없이 노출을 확인해야 합니다.', 200, row);
    }
    return {
      ok: true, code: 'STARTED', row: fresh ?? row, status: 200,
      message: `진입 확인 — ${i.holdMin}분 뒤 서버가 전량 청산합니다`,
    };
  } catch (e: any) {
    steps.ENTRY = steps.ENTRY ?? step('UNKNOWN', `진입 경로에서 예외: ${e?.message || e}`);
    await save(sb, row.id, {
      state: 'UNKNOWN', verdict: 'UNKNOWN', steps,
      reason: String(e?.message || e), closed_at: new Date().toISOString(),
    });
    return { ok: false, code: 'UNKNOWN', row, message: String(e?.message || e), status: 200 };
  }
}

/** 수량 계산용 현재가. **못 읽으면 null** — 0으로 눕히지 않는다 */
async function priceOf(exchange: 'binance' | 'gate', symbol: string, testnet: boolean): Promise<number | null> {
  try {
    if (exchange === 'gate') {
      const gf = await import('../exchanges/gateFutures');
      const gp = await import('../exchanges/gatePlan');
      const contract = gp.toGateContract(symbol);
      if (!contract) return null;
      const t = await gf.getTickerGateFutures(contract, testnet);
      const n = Number((t as any)?.last ?? (t as any)?.mark_price);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const bf = await import('../exchanges/binanceFutures');
    const n = await bf.getFuturesTicker(symbol, testnet);
    return Number.isFinite(Number(n)) && Number(n) > 0 ? Number(n) : null;
  } catch { return null; }
}
