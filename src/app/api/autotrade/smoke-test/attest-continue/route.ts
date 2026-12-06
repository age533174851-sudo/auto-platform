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
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import { planWorkerAttest } from '@/lib/smoke/attestContinue';
import { observeAndRecord, type ObserveRow } from '@/lib/smoke/attestObserve';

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
