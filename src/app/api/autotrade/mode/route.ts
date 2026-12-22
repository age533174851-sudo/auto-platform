// /api/autotrade/mode
//
// 지금 어느 단계에 있고, 다음 단계로 올라갈 수 있는지 보여준다.
//
// 판정은 lib/engine/operatingMode.ts(순수 함수)가 하고 여기서는 증거만
// 모은다. "표본 10건"을 화면과 서버가 각자 세면 서로 다른 답이 나온다.
//
// 읽기 전용이다. 모드 자체는 아직 환경변수 LADDER_MODE와 요청 본문의
// mode로 정한다 — 사용자별 저장은 컬럼 추가가 필요해서 나중에 한다.
import { NextRequest, NextResponse } from 'next/server';
import {
  LADDER, parseMode, capability, canChangeMode, stepOf,
  unresolvedOrdersOf, criticalMismatchesOf,
  type OperatingMode, type ModeEvidence,
} from '@/lib/engine/operatingMode';
import { PROVEN_FILL_STATUSES, isProvenFill } from '@/lib/engine/holdingEvidence';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const { getUserIdFromRequest, getSupabaseAdmin } = await import('@/lib/supabase/admin');
  const userId = await getUserIdFromRequest(req.headers.get('authorization'));
  if (!userId) {
    return NextResponse.json({ ok: false, error: '인증이 필요합니다' }, { status: 401 });
  }

  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ ok: false, error: 'supabase_not_configured' }, { status: 503 });

  const current: OperatingMode = parseMode(process.env.LADDER_MODE || 'TESTNET');

  // ── 증거 수집 ──
  // 승급 판단의 근거는 전부 실제 기록에서 온다. 사람이 "됐다고 치자"고
  // 넘길 수 있으면 사다리를 만든 의미가 없다.
  const ev: ModeEvidence = {
    completedTrades: 0, daysInMode: 0, samplesKnown: false, liveKeyKnown: false,
    // **읽기 전에는 모른다.** 0으로 시작하면 아래 조회가 던질 때 0이 남는다.
    unresolvedOrders: null, criticalMismatches: null,
    hasLiveKey: false, liveUnlocked: (require('@/lib/engine/liveTradingGate') as any).liveTradingGate().allowed,
  };

  try {
    // 이 모드에서 **체결이 증명된** 주문만 표본으로 센다.
    //
    // **여기는 `HOLDING_EVIDENCE_STATUSES`를 쓰지 않는다.** 그 목록은
    // "보유 가능성"이고 `ACKED`(거래소에 아직 열려 있음)를 포함한다.
    // 승급 근거는 **완주한 거래**이므로 열려 있는 주문을 세면 모드가
    // 끝나지도 않은 거래로 올라간다. 두 질문이 다르므로 목록도 다르다.
    //
    // 그리고 예전에는 `['FILLED','RECONCILED']`를 셌다. `RECONCILED`는
    // **최종 체결 결과를 모르는 상태**다 — 그걸 완주로 세면 체결된 적
    // 없는 주문이 실전 승급의 근거가 된다. 상태와 수량을 둘 다 보는
    // `isProvenFill` 하나로 판단한다.
    const { data: done, error: doneError } = await sb.from('live_orders')
      .select('created_at, status, filled_qty')
      .eq('user_id', userId).eq('mode', current)
      .in('status', [...PROVEN_FILL_STATUSES])
      .order('created_at', { ascending: true }).limit(500);
    if (!doneError && Array.isArray(done)) {
      const rows = done.filter(isProvenFill);
      ev.samplesKnown = true;
      ev.completedTrades = rows.length;
      ev.daysInMode = new Set(rows.map((r: any) => String(r.created_at).slice(0, 10))).size;
    }

    // **조회 실패를 "미확정 0건"으로 적지 않는다.** 실패해도 count는
    // null로 오고, 예전의 `?? 0`이 그것을 승급 허용으로 바꿨다.
    const unresolvedRead = await sb.from('live_orders')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId).eq('status', 'UNKNOWN');
    ev.unresolvedOrders = unresolvedOrdersOf(unresolvedRead);

    const { data: conn, error: connError } = await sb.from('exchange_connections')
      .select('is_testnet').eq('user_id', userId).eq('is_active', true).limit(20);
    if (!connError && Array.isArray(conn)) {
      ev.liveKeyKnown = true;
      ev.hasLiveKey = conn.some((c: any) => c.is_testnet === false);
    }
  } catch { /* 조회 실패는 증거 부족으로 남는다 — 승급이 막히는 쪽이라 안전하다 */ }

  // 상태 불일치는 거래소를 실제로 조회해야 알 수 있다. **닿지 않았으면
  // null(모름)이고, 승급 판정은 그것을 통과로 보지 않는다.** 예전에는
  // 0으로 남겨 "승급이 영원히 막히는 것"을 피했지만, 그건 확인하지 못한
  // 불일치를 안고 더 위험한 단계로 올라가도 된다고 답하는 것이었다.
  // 실패 사유는 그대로 함께 돌려준다 — 무엇이 막는지 보인다.
  let reconcileError: string | null = null;
  try {
    const { gatherAndReconcile } = await import('@/lib/engine/reconcileCheck');
    const r = await gatherAndReconcile(sb, userId, !capability(current).needsLiveKey);
    if (!r.reachable) reconcileError = r.error || '거래소 조회 실패';
    ev.criticalMismatches = criticalMismatchesOf(r);
  } catch (e: any) {
    reconcileError = e?.message || '대조 실패';
  }

  const next = LADDER[stepOf(current) + 1] ?? null;

  return NextResponse.json({
    ok: true,
    current,
    step: stepOf(current) + 1,
    total: LADDER.length,
    capability: capability(current),
    evidence: ev,
    reconcileError,
    next: next ? { mode: next, ...canChangeMode(current, next, ev) } : null,
    ladder: LADDER.map(m => ({
      mode: m,
      label: capability(m).label,
      sendsOrders: capability(m).sendsOrders,
      realMoney: capability(m).realMoney,
      maxNotionalUsd: capability(m).maxNotionalUsd,
      current: m === current,
    })),
    hint: '모드는 환경변수 LADDER_MODE 또는 요청 본문의 mode로 정합니다',
  }, { headers: { 'Cache-Control': 'no-store' } });
}
