// /api/binance/futures/tpsl — TP/SL·트레일링 설정·교체. **Vercel에서 직접 실행한다.**
//
// POST {
//   connectionId, symbol, positionSide,
//   tpPrice?, slPrice?,
//   portionPct?,      // 1~100. 없거나 100이면 전량(closePosition)
//   trigger?,         // 'MARK' | 'LAST'. 기본 MARK
//   trailing?: { callbackRate, activationPrice? },
// }
//
// 예전에는 jobs 큐에 SET_TPSL을 적재했고 Worker만 실행했다. 그 워커를 쓰지 않게
// 된 뒤로 이 경로는 아무 일도 하지 않았다 — 손절을 옮겼다고 믿은 사용자에게는
// 가장 나쁜 실패다.
//
// 기존 TP/SL은 **전량 청산용(closePosition=true)만** 취소한다. 분할 익절
// 사다리와 다른 전략의 보호주문은 남긴다 (감사 지적 6번).
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/admin';
import { loadFuturesCreds } from '@/lib/exchanges/loadCreds';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'invalid_json' }, { status: 400 }); }

  const uid = await resolveUserId(req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ error: 'auth_required' }, { status: 401 });
  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });

  const { symbol, positionSide, tpPrice, slPrice } = body;
  const trailing = body?.trailing || null;
  if (!symbol || !positionSide) return NextResponse.json({ error: 'missing_params' }, { status: 400 });
  if (positionSide !== 'LONG' && positionSide !== 'SHORT') return NextResponse.json({ error: 'invalid_position_side' }, { status: 400 });
  // ── `''` 는 「안 보냈다」다 ──
  //
  // 같은 파일이 `portionPct` 와 `trailing.activationPrice` 에서 이미 그렇게
  // 읽는다(`== null || === ''`). 한 파일 안에서 같은 값이 두 가지를 뜻하면
  // 언젠가 갈린다 — 실제로 갈렸다: 앞 커밋의 관문은 `tpPrice: ''` 를
  // **「보냈는데 못 읽음」**으로 읽어서, "익절만 걸겠다"는 뜻으로
  // `slPrice: ''` 를 같이 보낸 요청을 **전부 거절했다.** 실행으로 본 값:
  //
  //   tpPrice 52000 + slPrice ''  → 400, 익절 0건 손절 0건  ← 거짓 차단
  //   tpPrice 52000 만            → 200, 익절 1건
  //   slPrice 49000 + portionPct ''      → 200   ← 같은 파일, 같은 `''`
  //   slPrice 49000 + activationPrice '' → 200   ← 같은 파일, 같은 `''`
  //
  // 그래서 판정을 **한 곳**에서 만들고 아래 관문도 이 둘을 쓴다.
  // `''` 하나만 와서 걸 것이 없으면 여기 `no_tp_sl` 이 그대로 막는다 —
  // 조용히 `ok: true` 로 나가지 않는다.
  const tpGiven = tpPrice != null && tpPrice !== '';
  const slGiven = slPrice != null && slPrice !== '';
  if (!tpGiven && !slGiven && !trailing) {
    return NextResponse.json({ error: 'no_tp_sl', message: 'TP·SL 또는 트레일링 중 하나는 있어야 합니다' }, { status: 400 });
  }

  // **거래소를 가리지 않는다.**
  //
  // 예전에는 loadBinanceCreds라 Gate 연결이면 not_binance로 끝났다.
  // 그래서 Gate 사용자는 **앱에서 손절을 걸 방법이 아예 없었다** —
  // 거래소 앱으로 나가야 했고, 그 사이 포지션은 보호 없이 열려 있었다.
  //
  // 판정(방향·청산가 검사)은 거래소를 안 가린다. 갈라지는 것은
  // **읽는 쪽과 거는 쪽**뿐이다.
  const creds = await loadFuturesCreds(sb, uid, body.connectionId);
  if (!creds.ok) return NextResponse.json({ error: creds.error, message: creds.message }, { status: creds.status });

  const want = String(symbol).toUpperCase().replace('/', '');

  // 포지션이 있어야 한다. 전량 종료 주문은 포지션 없이 걸면 거래소가
  // 거부하거나, 걸린 뒤 다음 진입을 예상치 못하게 닫는다.
  const { futuresPositionRisk } = await import('@/lib/exchanges/futuresAdapter');
  const rr = await futuresPositionRisk(creds.exchange!, creds.key!, creds.secret!, want, creds.testnet!);
  if (!rr.risk || rr.risk.positionAmt == null) {
    return NextResponse.json({
      ok: false, queued: false, error: 'position_lookup_failed',
      message: `포지션을 확인하지 못해 TP/SL을 걸지 않았습니다: ${rr.error || '사유 미상'}`,
    }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
  const amt = Number(rr.risk.positionAmt) || 0;
  if (Math.abs(amt) === 0) {
    return NextResponse.json({
      ok: false, queued: false, error: 'no_position',
      message: `${want} 포지션이 없습니다. TP/SL은 포지션이 있을 때만 걸 수 있습니다.`,
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  // 방향은 부호에서 뽑는다. **여기가 틀리면 손절이 익절 자리에 걸린다.**
  const pos = {
    side: amt > 0 ? 'LONG' : 'SHORT',
    amount: amt,
    markPrice: rr.risk.markPrice,
    liquidationPrice: rr.risk.liquidationPrice,
  };
  if (pos.side !== positionSide) {
    return NextResponse.json({
      ok: false, queued: false, error: 'side_mismatch',
      message: `방향 불일치 — 요청 ${positionSide}, 실제 ${pos.side}`,
    }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  }

  // ── 보내기 전에 판단한다 ──
  //
  // 익절·손절은 **방향이 틀려도 거래소가 받아 준다.** 롱인데 손절을 현재가
  // 위에 걸면 주문은 정상 접수되고 다음 틱에 발동한다. 화면에는 그때까지
  // '설정됨'으로 떠 있다 — 사용자는 보호가 걸린 줄 안다.
  const {
    checkTakeProfit, checkStopLoss, checkTrailing, portionQty, normalizeTrigger,
  } = await import('@/lib/exchanges/tpslPlan');

  const ref = Number(pos.markPrice) > 0 ? Number(pos.markPrice) : null;
  const liq = Number(pos.liquidationPrice) > 0 ? Number(pos.liquidationPrice) : null;
  const workingType = normalizeTrigger(body?.trigger);

  const reject = (message: string, error = 'plan_rejected') =>
    NextResponse.json({ ok: false, queued: false, error, message, refPrice: ref, liquidationPrice: liq },
      { status: 400, headers: { 'Cache-Control': 'no-store' } });

  // ── 본문 수는 **정본 하나**로 읽는다 (`positionAmountOrNull`) ──
  //
  // `Number()`는 boolean과 한 칸 배열을 수로 바꾼다. 이 라우트를 그대로
  // 실행해서 본 것(보유 2.0 · 기준가 50000 · 청산가 40000):
  //
  //   portionPct: true  → 보호 수량 **0.02** (포지션의 1%)  ·  [50] → 1 (50%)
  //   portionPct: [[25]]→ 0.5 (25%)
  //   trailing.callbackRate: true → **콜백 1%**  ·  [3] → 3%
  //
  // 그리고 더 나쁜 것이 있었다. 못 읽은 값은 `Number(x) > 0`이 false라
  // **주문을 아예 보내지 않고 조용히 건너뛰었고**, 아래 `slFailed`는
  // `out.sl != null`일 때만 실패로 세므로 null은 통과였다:
  //
  //   slPrice: 'abc' · 0 · -5 · [] · false · ''  → 손절 **0건**, `ok: true`
  //   tpPrice 52000 + slPrice 'abc'              → 익절만 걸리고 `ok: true`
  //
  // 이 파일 아래쪽 주석이 바로 그것을 금지한다 — *"익절만 걸리고 손절이
  // 실패했는데 ok:true를 주면, 사용자는 보호가 걸렸다고 믿는다."* 실패는
  // 막았는데 **아예 보내지 않은 것**은 막지 않았다.
  //
  // 읽을 수 있는 값은 그대로 쓴다: `'1e2'` 비율은 전량이고, 방향이 거꾸로인
  // 값·청산가 너머는 기존 `checkTakeProfit` · `checkStopLoss` ·
  // `checkTrailing`이 그대로 막는다.
  // 위에서 만든 판정을 그대로 쓴다 — 두 벌로 만들지 않는다.
  const tpAsked = tpGiven;
  const slAsked = slGiven;
  const tpNum = tpAsked ? positionAmountOrNull(tpPrice) : null;
  const slNum = slAsked ? positionAmountOrNull(slPrice) : null;
  if (tpAsked && !(tpNum != null && tpNum > 0)) {
    return reject('익절가를 수로 읽지 못했습니다 — 익절을 걸지 않은 것을 '
      + '「설정 완료」로 적지 않습니다', 'tp_price_unreadable');
  }
  if (slAsked && !(slNum != null && slNum > 0)) {
    return reject('손절가를 수로 읽지 못했습니다 — 손절을 걸지 않은 것을 '
      + '「설정 완료」로 적지 않습니다', 'sl_price_unreadable');
  }

  const pctAsked = body?.portionPct != null && body.portionPct !== '';
  const pctNum = pctAsked ? positionAmountOrNull(body.portionPct) : null;
  if (pctAsked && pctNum == null) {
    return reject('부분 비율을 수로 읽지 못했습니다 — 1%로 대신 걸지 않습니다',
      'portion_unreadable');
  }

  const cbNum = trailing ? positionAmountOrNull(trailing.callbackRate) : null;
  if (trailing && cbNum == null) {
    return reject('콜백 비율을 수로 읽지 못했습니다 — 1%로 대신 걸지 않습니다',
      'callback_unreadable');
  }
  const actAsked = !!trailing && trailing.activationPrice != null
    && trailing.activationPrice !== '';
  const actNum = actAsked ? positionAmountOrNull(trailing.activationPrice) : null;
  if (actAsked && actNum == null) {
    return reject('트레일링 발동가를 수로 읽지 못했습니다 — 지어낸 가격으로 '
      + '추적을 시작하지 않습니다', 'activation_unreadable');
  }

  if (tpNum != null) {
    const v = checkTakeProfit(tpNum, ref, positionSide);
    if (!v.ok) return reject(v.reason);
  }
  if (slNum != null) {
    const v = checkStopLoss(slNum, ref, positionSide, liq);
    if (!v.ok) return reject(v.reason);
  }
  if (trailing) {
    const v = checkTrailing(cbNum as number, actNum, ref, positionSide);
    if (!v.ok) return reject(v.reason);
  }

  // 부분 수량. **전량은 null이다** — 0과 섞으면 거래소가 거부한다.
  const portion = portionQty(Math.abs(Number(pos.amount)), pctNum);
  if (portion.reason) return reject(portion.reason, 'invalid_portion');

  const exitSide: 'BUY' | 'SELL' = pos.side === 'LONG' ? 'SELL' : 'BUY';
  const out: { tp?: any; sl?: any; trail?: any } = {};
  let cancelled: any = null;
  // 거래소로 **실제로 보내는** 값. 바이낸스 갈래가 단위에 맞춰 바꾼다.
  let tpSend: number | null = tpNum;
  let slSend: number | null = slNum;
  let actSend: number | null = actNum;
  let qtySend: number | null = portion.qty;

  if (creds.exchange === 'gate') {
    // ── Gate ──
    //
    // 조건부 주문이 별도 통(price_orders)에 있어 취소 경로도 다르다.
    // 그리고 **부분 수량과 트레일링은 아직 지원하지 않는다** —
    // 여기서 계약 수를 직접 계산해 넣으면 배수 오독이 그대로 수량
    // 오류가 되고, 그건 이미 한 번 밟은 자리다. 지원 안 하는 것을
    // 지원하는 척하지 않는다.
    if (portion.qty != null) {
      return reject('Gate는 아직 부분 TP/SL을 지원하지 않습니다 — 전량으로 거세요', 'gate_no_portion');
    }
    if (trailing) {
      return reject('Gate는 아직 트레일링 손절을 지원하지 않습니다', 'gate_no_trailing');
    }

    const gp = await import('@/lib/exchanges/gatePlan');
    const gf = await import('@/lib/exchanges/gateFutures');
    const contract = gp.toGateContract(want);
    if (!contract) return reject(`Gate 계약 이름을 만들 수 없습니다 (${want})`, 'gate_contract');

    // ── 기존 보호주문을 **읽는다. 지우지 않는다** ──
    //
    //   예전에는 `futuresCancelProtection`을 불러 Gate의
    //   `DELETE /price_orders?contract=…`로 **그 계약의 조건부 주문을
    //   전부** 지웠다. 그건 `Cancel All`이고, CLAUDE.md의 절대 규칙이
    //   금지하는 자리다 — **다른 전략의 보호주문을 지운다.**
    //
    //   그리고 결과를 보지 않았다: `cancelled = { cancelled: cp.cancelled }`
    //   뒤에 바로 새 주문을 걸었다. `cp.cancelled === null`(조회·취소
    //   실패)이어도, 200에 비배열 본문이 와서 `cancelled: 0`이 되어도
    //   `ok: true, executed: true`가 나갔다.
    //
    //   안전하게 **내 것만** 골라 지우려면 소유권 분류와 범위 취소가
    //   필요하고, 그 설계는 #365(`replaceProtectiveScope`)가 들고 있다.
    //   여기서 복제하지 않는다. 대신 **지우는 일을 아예 하지 않는다**:
    //
    //     · 못 읽었으면      → 거절 (무엇이 걸려 있는지 모른다)
    //     · 하나라도 있으면  → 거절 (남의 것까지 지우지 않는다)
    //     · 비어 있으면      → 지울 것이 없다 → 그대로 건다
    //
    //   세 번째가 정상 경로다. 두 번째는 Gate에서 보호주문 **교체**를
    //   앱에서 못 하게 만든다 — 그건 기능 후퇴다. 그래도 남의 손절을
    //   지우는 것보다 낫고, 사용자에게 **무엇을 해야 하는지** 알린다.
    //   제대로 된 복구는 #365의 범위 취소가 들어온 뒤다.
    const existing = await gf.getPriceOrdersGateFutures(
      creds.key!, creds.secret!, contract, creds.testnet!);
    if (existing == null) {
      return NextResponse.json({
        ok: false, queued: false, executed: false,
        error: 'gate_protective_lookup_failed',
        message: '기존 보호주문을 확인하지 못해 새 주문을 보내지 않았습니다 — '
               + '겹쳐 걸면 손절이 둘이 됩니다. 거래소에서 직접 확인하세요',
      }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }
    if (existing.length > 0) {
      return NextResponse.json({
        ok: false, queued: false, executed: false,
        error: 'gate_protective_exists',
        existingProtective: existing.length,
        message: `이 계약에 조건부 주문이 이미 ${existing.length}건 있습니다 — `
               + '그것만 골라 지우는 기능이 아직 없어 겹쳐 걸지 않았습니다. '
               + '거래소에서 기존 주문을 정리한 뒤 다시 시도하세요 '
               + '(계약 전체를 일괄 취소하면 다른 전략의 보호주문까지 지워집니다)',
      }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }
    // 비어 있다 — 지운 것이 없으므로 0이다. '못 읽음'이 아니다.
    cancelled = { cancelled: 0 };

    const spec = await gf.getGateContractSpec(contract, creds.testnet!);

    const place = async (price: number, kind: 'SL' | 'TP') => {
      // rule·autoSize·triggerPrice를 한 덩어리로 만든다. 예전에 이 셋을
      // 따로 넘기다가 triggerPrice만 반올림 전 값이 나가 Gate가 400을
      // 돌려준 적이 있다 — 그래서 spec 객체 하나로 받는다.
      //
      // **손절과 익절은 부등호가 반대라 함수가 다르다.** 손절 함수로
      // 익절을 만들면 롱의 익절이 현재가 아래에 걸려, 오르지 않고
      // 조금만 내려도 '익절'이라는 이름으로 손실이 확정된다.
      const st = kind === 'SL'
        ? gp.gateStopSpec(pos.side as 'LONG' | 'SHORT', price, ref, spec)
        : gp.gateTakeProfitSpec(pos.side as 'LONG' | 'SHORT', price, ref, spec);
      if (!st || !st.ok || st.triggerPrice == null) {
        return { success: false,
          message: `Gate ${kind === 'SL' ? '손절' : '익절'} 조건을 만들 수 없습니다`
                 + `${st?.reason ? ` — ${st.reason}` : ''}` };
      }
      return gf.placeStopGateFutures(creds.key!, creds.secret!, {
        contract,
        spec: { rule: st.rule, autoSize: st.autoSize, triggerPrice: st.triggerPrice },
      }, creds.testnet!);
    };

    if (tpNum != null) out.tp = await place(tpNum, 'TP');
    if (slNum != null) out.sl = await place(slNum, 'SL');
  } else {
    const bf = await import('@/lib/exchanges/binanceFutures');

    // ── 거래소 단위에 맞춘다 — **기존 보호를 지우기 전에** ──
    //
    //   Gate 갈래는 `gateStopSpec`이, `futuresExec.placeTpsl`은
    //   `roundTrigger`가 호가에 맞추는데 **이 갈래만 받은 수를 그대로
    //   보냈다.** 손절 49000.07(tick 0.1)·부분 수량 0.0035(step 0.001)는
    //   거래소가 -4014/-1111로 거절한다 — 그리고 그 거절은 아래
    //   `cancelOpenTPSL`이 옛 손절을 지운 **뒤에** 온다.
    //
    //   그래서 맞추는 일과 "맞출 수 없으면 멈추는 일"을 취소보다 앞에 둔다.
    //   규격을 못 읽으면 값을 지어내지 않고 그대로 보낸다 — `futuresExec`와
    //   같은 계약이고, 보호 자체를 막지 않는다(`quantizeOrder` reduceOnly).
    const { roundTrigger } = await import('@/lib/engine/fillBasedExit');
    const { quantizeOrder } = await import('@/lib/exchanges/quantize');
    let filters: Awaited<ReturnType<typeof bf.getSymbolFilters>> = null;
    try { filters = await bf.getSymbolFilters(want, creds.testnet!); } catch { filters = null; }
    const tick = filters?.tickSize != null && filters.tickSize > 0 ? filters.tickSize : null;
    const side = pos.side as 'LONG' | 'SHORT';

    // 손절·익절은 진입에서 멀어지는 쪽. 트레일링 발동가는 이익 쪽에 있어야
    // 하므로 익절과 같은 방향으로 맞춘다.
    const align = (p: number | null, kind: 'STOP' | 'TAKE_PROFIT') =>
      p == null ? null : roundTrigger(p, side, kind, tick);
    const tpR = align(tpNum, 'TAKE_PROFIT');
    const slR = align(slNum, 'STOP');
    const actR = align(actNum, 'TAKE_PROFIT');
    for (const [r, label] of [[tpR, '익절가'], [slR, '손절가'], [actR, '발동가']] as const) {
      if (r && r.price == null) return reject(`${label}를 호가 단위에 맞추지 못했습니다 — ${r.note}`, 'tick_align_failed');
    }
    tpSend = tpR?.price ?? null;
    slSend = slR?.price ?? null;
    actSend = actR?.price ?? null;
    // 맞춘 값으로 **다시** 판정한다 — 내림한 손절이 청산가에 닿을 수 있다.
    if (tpSend != null) { const v = checkTakeProfit(tpSend, ref, side); if (!v.ok) return reject(v.reason); }
    if (slSend != null) { const v = checkStopLoss(slSend, ref, side, liq); if (!v.ok) return reject(v.reason); }
    if (trailing) { const v = checkTrailing(cbNum as number, actSend, ref, side); if (!v.ok) return reject(v.reason); }

    if (portion.qty != null) {
      const q = quantizeOrder(portion.qty, null, filters, { orderType: 'MARKET', reduceOnly: true });
      if (!q.ok || q.quantity == null) {
        return reject(`부분 수량 ${portion.qty}을 거래소 수량 단위에 맞출 수 없습니다 — ${q.reason}`,
          'invalid_portion');
      }
      qtySend = q.quantity;
    }

    cancelled = await bf.cancelOpenTPSL(creds.key!, creds.secret!, want, creds.testnet!);

    // ── 취소 결과를 **보고** 새 주문을 낸다 ──
    //
    //   `cancelOpenTPSL`은 기존 보호주문을 확인하지 못했거나 못 지웠으면
    //   `success: false`를 돌려준다. 그런데 이 라우트는 그 값을 보지 않고
    //   바로 새 TP/SL을 POST했고, `ok` 계산에서도 제외했다 — **만들어
    //   놓고 배선을 안 한 자리**다.
    //
    //   그러면 같은 포지션에 보호주문이 **둘**이 된다(옛것이 남은 채로
    //   새것이 붙는다). 그리고 화면에는 `ok: true`가 뜬다.
    //
    //   그래서 새 주문을 보내지 않는다:
    //     · 하나도 못 지웠으면 **옛 보호는 그대로 살아 있다** — 그 상태가
    //       새것을 겹쳐 거는 것보다 안전하다.
    //     · 일부만 지웠으면 남은 것이 무엇인지 모른다. 그 위에 겹쳐 걸지
    //       않고, **보호가 불완전할 수 있다는 사실**을 그대로 돌려준다.
    //
    //   `Cancel All`로 쓸어내는 길은 쓰지 않는다 — 다른 전략의 보호주문을
    //   지우기 때문이다.
    if (cancelled && cancelled.success !== true) {
      const partial = Number(cancelled.cancelled) > 0;
      return NextResponse.json({
        ok: false, queued: false, executed: false,
        error: 'existing_protective_unresolved',
        cancelledExisting: cancelled.cancelled ?? 0,
        tp: null, sl: null, trailing: null,
        testnet: creds.testnet, workingType, portionQty: qtySend,
        message: partial
          ? `기존 보호주문을 일부만 지웠습니다 (${cancelled.cancelled}건) — `
            + '겹쳐 걸지 않고 멈췄습니다. 보호가 불완전할 수 있으니 거래소에서 '
            + `직접 확인하세요: ${cancelled.message || '사유 미상'}`
          : '기존 보호주문을 확인·정리하지 못해 새 주문을 보내지 않았습니다 — '
            + `옛 보호주문이 남아 있을 수 있습니다: ${cancelled.message || '사유 미상'}`,
      }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }

    if (tpSend != null) {
      out.tp = await bf.placeFuturesTPSL(creds.key!, creds.secret!, {
        symbol: want, side: exitSide, stopPrice: tpSend, type: 'TAKE_PROFIT_MARKET',
        quantity: qtySend ?? undefined, workingType,
      }, creds.testnet!);
    }
    if (slSend != null) {
      out.sl = await bf.placeFuturesTPSL(creds.key!, creds.secret!, {
        symbol: want, side: exitSide, stopPrice: slSend, type: 'STOP_MARKET',
        quantity: qtySend ?? undefined, workingType,
      }, creds.testnet!);
    }
    if (trailing) {
      out.trail = await bf.placeFuturesTrailingStop(creds.key!, creds.secret!, {
        symbol: want, side: exitSide,
        callbackRate: cbNum as number,
        quantity: qtySend,
        activationPrice: actSend,
        workingType,
      }, creds.testnet!);
    }
  }

  // 손절 실패를 성공에 섞지 않는다. 익절만 걸리고 손절이 실패했는데 ok:true를
  // 주면, 사용자는 보호가 걸렸다고 믿는다.
  const slFailed = out.sl != null && !out.sl.success;
  const tpFailed = out.tp != null && !out.tp.success;
  const trailFailed = out.trail != null && !out.trail.success;
  // **요청했는데 보내지 않은 것**도 성공이 아니다. 위 관문이 못 읽은 값을
  // 이미 거절하므로 여기까지 오지 않아야 하지만, 이 판정은 **갈래가 둘**이고
  // (Gate · 바이낸스) 한쪽만 고치면 언젠가 갈린다. 그래서 보낸 결과로
  // 직접 센다 — null은 '걸렸다'가 아니다.
  const slMissing = slNum != null && out.sl == null;
  const tpMissing = tpNum != null && out.tp == null;
  const trailMissing = trailing != null && out.trail == null;
  const ok = !slFailed && !tpFailed && !trailFailed
    && !slMissing && !tpMissing && !trailMissing;

  return NextResponse.json({
    ok, queued: false, executed: ok,
    cancelledExisting: cancelled?.cancelled ?? 0,
    tp: out.tp ? { success: out.tp.success, orderId: out.tp.orderId, message: out.tp.message } : null,
    sl: out.sl ? { success: out.sl.success, orderId: out.sl.orderId, message: out.sl.message } : null,
    trailing: out.trail ? { success: out.trail.success, orderId: out.trail.orderId, message: out.trail.message } : null,
    testnet: creds.testnet,
    // 무엇을 기준으로 걸었는지 남긴다. 나중에 '왜 이 값에 발동했지'를
    // 되짚을 때 트리거 기준이 없으면 재구성이 안 된다.
    workingType,
    portionQty: qtySend,
    message: ok
      ? `설정 완료 (${qtySend == null ? '전량' : `${qtySend}`} · ${workingType === 'MARK_PRICE' ? 'Mark' : 'Last'} 기준)`
      : (slMissing || tpMissing || trailMissing)
        ? `${slMissing ? '손절' : tpMissing ? '익절' : '트레일링'}을 요청했는데 `
          + '주문이 나가지 않았습니다 — 보호가 걸리지 않았습니다. '
          + '거래소에서 직접 확인하세요'
        : `${slFailed ? '손절' : tpFailed ? '익절' : '트레일링'} 설정 실패 — 거래소에서 직접 확인하세요`,
  }, { status: ok ? 200 : 502, headers: { 'Cache-Control': 'no-store' } });
}
