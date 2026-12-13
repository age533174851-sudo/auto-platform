// /api/strategy-accounts
//
// **전략 계좌를 SQL 없이 만들고 읽는다.**
//
// 권한 표(039)에서 배운 것을 그대로 적용한다: 표를 만들어 놓고 값을
// 넣을 방법을 SQL 말고 안 만들면, 그 기능은 만든 사람 말고는 못 쓴다.
//
// 무엇을 지키는가
//  · **총 배정액이 실제 자금을 넘지 않는다.** 넘으면 두 전략이 같은
//    돈을 각자 자기 것으로 세고, 둘 다 진입하는 순간 증거금이 모자란다.
//    판정은 checkAllocation이 한다 — 여기서 다시 쓰지 않는다.
//  · **소유 수량은 이 라우트로 못 바꾼다.** positions는 체결이 만드는
//    값이다. 손으로 고칠 수 있으면 장부가 장부가 아니다.
//  · 표가 없으면 그렇다고 말한다. 조용히 빈 목록을 주면 화면이
//    "계좌가 하나도 없네"로 읽는다.
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/admin';
import { loadSleeves, saveSleeve, stageOf, type SleeveRecord } from '@/lib/strategies/sleeveStore';
import {
  checkAllocation, equityOf, availableOf, freshSleeve, STAGE_ORDER,
} from '@/lib/strategies/sleeveLedger';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * 본문·질의의 수를 읽는다 — **정본 하나를 쓴다.**
 *
 * 예전 한 줄은 `Number(v)` 였다. 세 가지가 새어 들어왔다 (실행으로 확인):
 *
 *   `'0x2710'` → 10000 · `'0b1010'` → 10 · `'0o144'` → 100
 *       진법 글자가 배정액·총자금·최대배율이 됐다.
 *   `[10000]`  → 10000
 *       배열이 총자금이 되어 배분 상한 검사가 **통과**했다.
 *   `'  '`     → **0**
 *       `v === ''` 는 공백만 적은 칸을 안 잡는다. 그래서 공백 한 칸이
 *       기존 배정 30,000 을 **0 으로 덮어썼다** — 이 파일이 아래에
 *       "못 읽었으면 쓰지 않는다. 장부를 0으로 덮어쓴다"고 적어 둔
 *       바로 그 실패를, 다른 문으로 낸 것이다.
 *
 * 그래서 못 읽은 것은 `null` 이고, 부르는 쪽이 막는다.
 */
const num = (v: any): number | null => positionAmountOrNull(v);

/** GET — 내 전략 계좌 목록 */
export async function GET(req: NextRequest) {
  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ ok: false, error: 'supabase_not_configured' }, { status: 503 });
  const uid = await resolveUserId(req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ ok: false, error: 'auth_required' }, { status: 401 });

  const load = await loadSleeves(sb, uid);

  // 총 자금은 질의로 받는다. 안 주면 배분 검사를 **하지 않는다** —
  // 0으로 치면 모든 배정이 초과로 보이고, 큰 수를 지어내면 초과를 못 잡는다.
  const totalRaw = req.nextUrl.searchParams.get('totalUsd');
  const total = num(totalRaw);
  // **적었는데 못 읽은 것과 안 적은 것은 다르다.** 둘 다 검사를 건너뛰지만,
  // 화면이 "검사하지 않았다"의 이유를 알아야 고칠 수 있다.
  const totalUnreadable = totalRaw != null && totalRaw.trim() !== '' && total == null;
  const alloc = total != null
    ? checkAllocation(total, load.records.map(r => r.spec))
    : null;

  return NextResponse.json({
    ok: true,
    installed: load.installed,
    known: load.known,
    reason: load.reason,
    stages: STAGE_ORDER,
    allocation: alloc,
    // 배분 검사를 건너뛴 이유. 적지 않으면 화면은 "검사 통과"와
    // "검사 안 함"을 구분할 수 없다.
    allocationSkipped: alloc == null
      ? (totalUnreadable ? 'total_unreadable' : 'total_not_given')
      : null,
    accounts: load.records.map(r => ({
      id: r.rowId,
      sleeveId: r.spec.id,
      label: r.spec.label,
      stage: r.spec.stage,
      allocated: r.spec.allocated,
      riskPerTradePct: r.spec.riskPerTradePct ?? null,
      maxDrawdownPct: r.spec.maxDrawdownPct ?? null,
      maxLeverage: r.spec.maxLeverage ?? null,
      connectionId: r.connectionId,
      halted: r.halted,
      haltReason: r.haltReason,
      // 장부
      equity: equityOf(r.state),
      available: availableOf(r.state),
      realizedPnl: r.state.realizedPnl,
      unrealizedPnl: r.state.unrealizedPnl,
      fees: r.state.fees,
      reservedMargin: r.state.reservedMargin,
      drawdownPct: r.state.maxDrawdownPct,
      positions: r.state.positions,
    })),
  }, { headers: { 'Cache-Control': 'no-store' } });
}

/** POST — 만들거나 설정을 고친다 */
export async function POST(req: NextRequest) {
  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ ok: false, error: 'supabase_not_configured' }, { status: 503 });
  const uid = await resolveUserId(req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ ok: false, error: 'auth_required' }, { status: 401 });

  let body: any;
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 }); }

  const sleeveId = String(body?.sleeveId ?? '').trim().toUpperCase();
  if (!sleeveId) {
    return NextResponse.json({
      ok: false, error: 'sleeve_id_required',
      message: '전략 식별자가 필요합니다 — 주문에 이 값이 새겨집니다',
    }, { status: 400 });
  }

  const load = await loadSleeves(sb, uid);
  if (!load.installed) {
    return NextResponse.json({
      ok: false, error: 'not_installed', message: load.reason,
    }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  // **못 읽었으면 쓰지 않는다.** 기존 계좌를 못 본 채로 upsert하면
  // 장부(realized_pnl·positions)를 0으로 덮어쓴다.
  if (!load.known) {
    return NextResponse.json({
      ok: false, error: 'read_failed',
      message: `${load.reason} — 기존 장부를 덮어쓰지 않기 위해 저장하지 않았습니다`,
    }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }

  const existing = load.records.find(r => r.spec.id === sleeveId) ?? null;

  // ── 적었는데 수로 못 읽은 칸은 **기존값이나 0 으로 대신 쓰지 않는다** ──
  //
  // 아래의 `?? existing ?? 0` 는 "안 보낸 칸은 그대로 둔다"는 뜻이다.
  // 못 읽은 칸까지 그 길로 보내면 사용자가 **바꾸려고 적은 값**이 조용히
  // 옛 값으로 되돌아가고, 새 계좌에서는 0 이 된다. 어느 쪽도 사용자가
  // 요청한 것이 아니다 — 어느 칸이었는지 적고 막는다.
  const NUMERIC_FIELDS = [
    'allocated', 'totalUsd', 'riskPerTradePct', 'maxDrawdownPct', 'maxLeverage',
  ] as const;
  const unreadable = NUMERIC_FIELDS.filter(k => {
    const raw = (body as any)?.[k];
    if (raw == null) return false;              // 안 보낸 칸은 막지 않는다
    if (typeof raw === 'string' && raw.trim() === '') return false;  // 비운 칸도 아니다
    return num(raw) == null;
  });
  if (unreadable.length > 0) {
    return NextResponse.json({
      ok: false, error: 'unreadable_number', fields: unreadable,
      message: `${unreadable.join(', ')} 에 수가 아닌 값이 왔습니다 — `
             + '수로 읽지 못한 값으로 배정액·한도를 적지 않습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  const allocated = num(body?.allocated) ?? existing?.spec.allocated ?? 0;
  if (allocated < 0) {
    return NextResponse.json({ ok: false, error: 'bad_allocation' }, { status: 400 });
  }

  // ── 총 자금을 넘기지 않는다 ──
  //
  // 이 검사가 없으면 전략 열둘이 각자 $10,000을 배정받아 총 $120,000이
  // 되고, 실제 계좌에는 $50,000뿐이다. 그러면 넷째 전략부터는 진입할
  // 때마다 증거금 부족으로 거부되는데, 화면에는 배정액이 멀쩡히 떠 있다.
  const totalUsd = num(body?.totalUsd);
  if (totalUsd != null) {
    const specs = load.records
      .filter(r => r.spec.id !== sleeveId)
      .map(r => r.spec)
      .concat([{ id: sleeveId, label: String(body?.label ?? sleeveId), allocated }]);
    const check = checkAllocation(totalUsd, specs);
    if (!check.ok) {
      return NextResponse.json({
        ok: false, error: 'allocation_exceeded', message: check.reason, allocation: check,
      }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
    }
  }

  const spec = {
    id: sleeveId,
    label: String(body?.label ?? existing?.spec.label ?? sleeveId),
    allocated,
    riskPerTradePct: num(body?.riskPerTradePct) ?? existing?.spec.riskPerTradePct ?? null,
    maxDrawdownPct: num(body?.maxDrawdownPct) ?? existing?.spec.maxDrawdownPct ?? null,
    maxLeverage: num(body?.maxLeverage) ?? existing?.spec.maxLeverage ?? null,
    stage: body?.stage != null ? stageOf(body.stage) : (existing?.spec.stage ?? 'SPECIFICATION'),
  };

  // **정지 여부를 참·거짓으로 못 읽으면 저장하지 않는다.**
  //
  // 예전에는 `!!body.halted` 였다. `!!` 는 `0`·`''`·`NaN` 을 **false** 로
  // 접는다. 기준 SHA `e88a660e` 의 이 라우트를 모형 저장소로 그대로 불러
  // 잰 값 — 정지 중(`halted: true`)인 계좌에 POST 했을 때 **저장된 값**:
  //
  //     halted: (안 보냄)             -> true   (정상 — 기존 정지 유지)
  //     halted: false                -> false  (정상 — 사용자가 끈 것)
  //     halted: 0                    -> false  ← 사용자가 세운 정지가 풀렸다
  //     halted: ''                   -> false  ← 같다
  //     halted: NaN                  -> false  ← 같다
  //     halted: 'false'              -> true   (끄려는 글자가 오히려 켠다)
  //     halted: 'off' · '0' · [] · {} -> true   (같다)
  //
  // 정지는 사용자가 **손으로 세운 보호**다. 못 읽은 칸이 그것을 거두는 것은
  // 지어낸 값으로 보호를 푸는 것이고, 그 뒤의 주문은 사용자가 막아 둔 계좌에서
  // 나간다(`binance/futures/order` 가 `rec?.halted` 로 막는 바로 그 칸이다).
  //
  // 읽기 쪽은 이미 엄격하다 — `sleeveStore.recordOf` 는 `row.halted === true`
  // 로 읽는다. **쓰기만 느슨했다.** 승패를 읽는 `/api/safety`
  // `record-result` 와 같은 규칙(`typeof !== 'boolean'` 이면 400)을 쓴다.
  const haltedSent = body?.halted != null;
  if (haltedSent && typeof body.halted !== 'boolean') {
    return NextResponse.json({
      ok: false, error: 'halted_unreadable',
      message: '정지 여부를 참·거짓으로 읽지 못해 전략 계좌를 저장하지 않았습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  // **장부는 그대로 둔다.** 있으면 기존 것, 없으면 새 것.
  // positions·realized_pnl은 체결이 만드는 값이라 이 라우트가 만지지 않는다.
  const record: SleeveRecord = {
    rowId: existing?.rowId ?? null,
    spec,
    state: existing
      ? { ...existing.state, allocated: spec.allocated,
          // 배정을 늘렸으면 최고점도 그만큼 올린다 — 안 올리면 늘린
          // 순간 낙폭이 생긴 것으로 계산된다.
          peakEquity: Math.max(existing.state.peakEquity, spec.allocated) }
      : freshSleeve(spec),
    connectionId: body?.connectionId != null
      ? (String(body.connectionId) || null)
      : (existing?.connectionId ?? null),
    halted: haltedSent ? body.halted : (existing?.halted ?? false),
    haltReason: String(body?.haltReason ?? existing?.haltReason ?? ''),
  };

  const saved = await saveSleeve(sb, uid, record);
  if (!saved.ok) {
    return NextResponse.json({ ok: false, error: 'save_failed', message: saved.error },
      { status: 500, headers: { 'Cache-Control': 'no-store' } });
  }

  return NextResponse.json({
    ok: true, id: saved.rowId, sleeveId,
    created: existing == null,
    message: existing ? `${spec.label} 설정을 바꿨습니다` : `${spec.label} 전략 계좌를 만들었습니다`,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
