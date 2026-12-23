// /api/autotrade/smoke-test/attest-continue
//
// **워커가 두 번째 관측을 보낸다. 첫 관측은 만들지 않는다.**
//
// 왜 별도 경로인가
// ────────────────
// `attest-exposure` 는 스스로 이렇게 못박아 뒀다:
//
//   "관리자 시크릿·x-user-id·dev-token 우회를 두지 않는다.
//    자기 회차만, 로그인한 본인이."
//
// 그 앵커를 **느슨하게 하지 않는다.** 대신 할 수 있는 일이 훨씬 좁은
// 경로를 따로 둔다:
//
//   · 첫 관측이 **이미 기록된** 줄만 — 사용자가 이미 명령한 것의 이어하기다
//   · **두 번째 관측만** — 첫 관측은 여기서 절대 만들어지지 않는다
//     (만료된 줄은 `planWorkerAttest` 가 `FIRST_EXPIRED` 로 거절한다)
//   · 본 적 있는 FAIL 줄은 제외 — 자동으로 지워 주면 증거 없는 PASS 다
//   · 한 번에 한 줄 — 거래소 조회가 세 번 나가므로 동시에 쏘면 한도에 걸린다
//   · 거래소에 **주문을 내지 않는다.** 읽기 세 번뿐이다
//
// 워커는 이미 `settle` 로 **포지션을 닫을** 권한이 있다. 여기서 늘어나는
// 것은 "읽기 한 번 더"이고, 그보다 약하다.
//
// 비밀은 아무것도 내보내지 않는다 — 단계·수치·시각뿐이다.
//
// 갈래가 둘인 이유
// ────────────────
// 같은 "사람이 시킨 확인을 워커가 이어서 끝낸다"가 두 장부에 있다:
//
//   ① 레거시 노출 (`state='UNKNOWN'` · `_attestation`)     — Binance
//   ② Gate 복구   (`state='FAIL'`    · `_gateRecovery`)     — Gate TESTNET
//
// ②는 자동 경로가 **아예 없었다.** 화면의 버튼(`gate-flat-evidence` POST)이
// 유일한 호출부여서, 사람이 10분 뒤에 TRAIGO 를 다시 열어 한 번 더 눌러야
// 했고, 60분이 지나면 처음부터였다. 테스트넷이 2026-11 부터 그 모양으로
// 멈춰 있었다.
//
// **새 라우트를 만들지 않고 여기에 붙인 이유:** 워커는 이미 이 경로를
// 60초마다 두드린다. 새 라우트를 만들면 `worker/src/index.ts` 에 fetch 를
// 하나 더 넣어야 하고, 그러면 "워커와 앱 사이 경로 하나 더"라는 실패
// 지점이 하나 더 는다. `CLAUDE.md` 가 적어 둔 것이 그것이다 —
// "새 자동화를 만들기 전에 항상 먼저 묻는다: 이 단계가 아예 없어질 수는 없는가."
//
// ①이 할 일이 없을 때만 ②를 본다 — 한 회차에 거래소 조회는 한 줄 몫만.
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import { toGateContract } from '@/lib/exchanges/gatePlan';
import { planWorkerAttest } from '@/lib/smoke/attestContinue';
import { observeAndRecord, type ObserveRow } from '@/lib/smoke/attestObserve';
import { GATE_RECOVERY_SCAN_CAP, planWorkerGateRecovery } from '@/lib/smoke/gateRecovery';
import { observeGateExposure } from '@/lib/smoke/gateRecoveryObserve';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

const bad = (code: string, status: number, extra: Record<string, any> = {}) =>
  NextResponse.json({ ok: false, code, ...extra }, { status, headers: NO_STORE });

/** 길이와 내용을 모두 상수 시간에 비교한다 */
function safeEqual(a: string | null, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function POST(req: NextRequest) {
  // **워커만.** 사용자 토큰 경로를 두지 않는다 — 사람은
  // `attest-exposure` 를 쓴다(그쪽은 관리자 우회가 없다).
  const adminSecret = process.env.ADMIN_SECRET || '';
  if (!adminSecret || !safeEqual(req.headers.get('x-admin-secret'), adminSecret)) {
    return bad('ADMIN_SECRET_REQUIRED', 401);
  }

  const sb = getSupabaseAdmin();
  if (!sb) return bad('DATABASE_UNAVAILABLE', 503);

  // 미해결 레거시 테스트넷 줄. **못 읽으면 "없음"이 아니다** — 503 이다.
  let rows: any[];
  try {
    const r = await (sb as any).from('smoke_tests')
      .select('id,user_id,connection_id,symbol,state,mode,steps,created_at')
      .eq('mode', 'TESTNET').eq('state', 'UNKNOWN')
      .in('symbol', ['BTCUSDT', 'ETHUSDT'])
      .order('created_at', { ascending: true }).limit(200);
    if (r.error || !Array.isArray(r.data)) return bad('SMOKE_ROW_UNREADABLE', 503);
    rows = r.data;
  } catch { return bad('SMOKE_ROW_UNREADABLE', 503); }

  const nowMs = Date.now();
  const decision = planWorkerAttest({ nowMs, rows });
  if (decision.kind === 'SKIP') {
    // ① 이 할 일이 없다. ② Gate 복구 차례가 있는지 본다.
    const gate = await continueGateRecovery(sb, nowMs);
    if (gate) return gate;
    return NextResponse.json({
      ok: true, acted: false, code: decision.code, reason: decision.reason,
      testId: decision.testId ?? null, scanned: rows.length,
    }, { headers: NO_STORE });
  }

  const row = rows.find(r => String(r?.id) === decision.testId) as ObserveRow | undefined;
  // 고른 줄이 사라졌으면 다음 회차에 다시 본다. 없는 줄에 쓰지 않는다.
  if (!row) return bad('SMOKE_ROW_VANISHED', 409, { testId: decision.testId });

  // **연결이 확인된 테스트넷인지는 `observeAndRecord` 가 자격증명으로
  // 판정한다** (`isTestnetRaw !== true` 면 거절). 여기서 다시 쓰면 둘이
  // 갈린다 — `smokeEnv.ts` 에서 실제로 그렇게 갈렸던 적이 있다.
  const out = await observeAndRecord({
    sb, row, nowMs, sha: process.env.VERCEL_GIT_COMMIT_SHA || null,
  });
  if (out.kind === 'REFUSED') return bad(out.code, out.status, { testId: row.id, ...(out.extra ?? {}) });

  return NextResponse.json({
    ok: true, acted: true,
    testId: row.id, symbol: row.symbol,
    phase: out.phase, code: out.observed.code,
    observedAt: new Date(out.observedAtMs).toISOString(),
    currentPositionCount: out.observed.positionCount,
    currentRegularOpenOrderCount: out.observed.regularOrderCount,
    currentConditionalAlgoOrderCount: out.observed.algoOrderCount,
    nextCheckInMs: out.waitMs,
    // 과거 판정은 그대로다. 이 경로는 과거를 고치지 않는다.
    priorSmokeVerdictUnchanged: true,
    // 진입 허가는 여기서 내리지 않는다. 시작 직전에 거래소를 다시 읽는다.
    mayStartSmoke: false,
    reason: out.reason,
  }, { status: 200, headers: NO_STORE });
}


/**
 * ② Gate 복구의 **두 번째** 확인을 보낸다.
 *
 * 돌려주는 값이 `null` 이면 "Gate 쪽도 차례가 없다" 이고, 그때는 호출부가
 * ① 의 사유를 그대로 답한다.
 *
 * **첫 확인은 여기서 만들어지지 않는다** — `planWorkerGateRecovery` 가
 * `FIRST_REQUIRED` 로 거절한다. 그래서 차단을 푸는 결정의 주체는 사람
 * 그대로이고, 늘어나는 것은 "사람이 이미 시킨 확인을 10분 뒤에 끝내는
 * 것"뿐이다.
 */
async function continueGateRecovery(sb: any, nowMs: number) {
  // **상한을 넘으면 조용히 건너뛰지 않는다.** 상한 밖에 차례인 줄이 있으면
  // "할 일 없음"이 거짓이 된다. `count` 로 전체를 세어 넘으면 시끄럽게 막는다.
  let rows: any[];
  let total: number | null;
  try {
    const r = await (sb as any).from('smoke_tests')
      .select('id,user_id,connection_id,symbol,mode,state,steps', { count: 'exact' })
      .eq('mode', 'TESTNET').eq('state', 'FAIL')
      .order('created_at', { ascending: false }).limit(GATE_RECOVERY_SCAN_CAP);
    if (r.error || !Array.isArray(r.data)) return bad('GATE_ROW_UNREADABLE', 503);
    rows = r.data;
    total = typeof r.count === 'number' ? r.count : null;
  } catch { return bad('GATE_ROW_UNREADABLE', 503); }

  if (total == null || total > GATE_RECOVERY_SCAN_CAP) {
    return bad('GATE_ROWS_TRUNCATED', 503, {
      scanned: rows.length, total,
      reason: total == null
        ? 'TESTNET 실패 줄의 전체 개수를 세지 못했습니다 — 상한 밖에 차례인 줄이 있는지 모릅니다'
        : `TESTNET 실패 줄이 ${total}건으로 상한 ${GATE_RECOVERY_SCAN_CAP}건을 넘습니다 — 차례인 줄을 놓칠 수 있어 멈춥니다`,
    });
  }

  const plan = planWorkerGateRecovery({ nowMs, rows });
  // 차례가 없으면 ① 의 사유를 답하게 둔다. 다만 "사람이 한 번 더 눌러야
  // 한다"는 조용히 넘기지 않는다 — 워커가 그것을 로그에 적어야 사람이 안다.
  if (plan.kind === 'SKIP') {
    if (plan.code !== 'FIRST_REQUIRED') return null;
    return NextResponse.json({
      ok: true, acted: false, code: 'GATE_FIRST_REQUIRED',
      reason: plan.reason, testId: plan.testId ?? null, scanned: rows.length,
    }, { headers: NO_STORE });
  }

  const row = rows.find(r => String(r?.id) === plan.testId);
  if (!row) return bad('SMOKE_ROW_VANISHED', 409, { testId: plan.testId });

  const contract = typeof row.symbol === 'string' ? toGateContract(row.symbol) : null;
  if (!contract || typeof row.user_id !== 'string' || typeof row.connection_id !== 'string') {
    return bad('GATE_TESTNET_FAILURE_REQUIRED', 409, { testId: row.id });
  }

  // 연결이 **확인된 Gate 테스트넷**인지는 `observeGateExposure` 가
  // 자격증명으로 판정한다. 여기서 다시 쓰면 둘이 갈린다.
  const out = await observeGateExposure({
    db: sb, contract, nowMs, persist: true,
    row: {
      id: String(row.id), user_id: row.user_id, connection_id: row.connection_id,
      symbol: String(row.symbol), steps: row.steps,
    },
  });
  if (out.kind === 'REFUSED') return bad(out.code, out.status, { testId: row.id });

  // 거래소에 아직 남아 있거나 못 읽었으면 **적지 않았다.** 그대로 적는다.
  if (!out.recorded) {
    return NextResponse.json({
      ok: out.readable, acted: false, code: `GATE_${out.code}`,
      testId: row.id, symbol: row.symbol,
      reason: out.readable
        ? '거래소에 남은 포지션 또는 주문이 있어 차단을 유지합니다'
        : '거래소를 다 읽지 못했습니다 — 0 으로 적지 않습니다',
      currentPositionCount: out.counts.openPositions,
      currentRegularOpenOrderCount: out.counts.regularOrders,
      currentConditionalAlgoOrderCount: out.counts.conditionalOrders,
      observedAt: new Date(out.observedAtMs).toISOString(),
    }, { status: out.readable ? 200 : 503, headers: NO_STORE });
  }

  return NextResponse.json({
    ok: true, acted: out.recorded.wrote,
    testId: row.id, symbol: row.symbol,
    phase: 'GATE_RECOVERY', code: out.recorded.code,
    observedAt: new Date(out.observedAtMs).toISOString(),
    currentPositionCount: out.counts.openPositions,
    currentRegularOpenOrderCount: out.counts.regularOrders,
    currentConditionalAlgoOrderCount: out.counts.conditionalOrders,
    // 과거 판정은 그대로다 — `ORDERS_ZERO=FAIL` 은 FAIL 로 남는다.
    priorSmokeVerdictUnchanged: true,
    // 진입 허가는 여기서 내리지 않는다. 시작 직전에 거래소를 다시 읽는다.
    mayStartSmoke: false,
    reason: out.recorded.code === 'CONFIRMED'
      ? 'Gate 복구 두 번째 확인을 적었습니다 — 다음 테스트 시작 시 서버가 거래소 상태를 다시 확인합니다'
      : plan.reason,
  }, { status: 200, headers: NO_STORE });
}
