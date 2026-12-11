// /api/binance/coinm/order
//
// COIN-M 선물 주문. **현물·USDⓈ-M과 코드를 공유하지 않는다.**
//
// 이 시장의 고유 위험
// ───────────────────
// 수량 단위가 **계약**이다. 코인 개수가 아니다. BTCUSD_PERP은
// 1계약 = 100 USD다. 사용자가 0.5를 넣으며 "0.5 BTC"를 생각했다면
// 실제로는 0.5계약(소수라 거부)이고, 3을 넣었다면 300 USD다.
//
// 그래서 이 라우트는 계약 수를 받되, 사용자가 금액으로 생각했을 수 있는
// 경우를 위해 notionalUsd도 받아 **서버에서 변환**한다. 변환은 항상
// 내림이다 — 올리면 의도보다 큰 포지션이 열린다.
//
// 확인 토큰도 다르다. 현물·USDⓈ-M과 같은 값이면 엔드포인트만 바꿔치기해도
// 통과한다.
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/server';
import {
  checkCoinMIntent, resolveContractSize, notionalToContracts,
  requiredMarginCoin, isCoinMSymbol, coinMStopPlan, inverseLiquidationPrice,
} from '@/lib/markets/coinM';
import { tagSignalId } from '@/lib/markets/marketType';
import { tagStrategy } from '@/lib/strategies/ledger';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  let body: any;
  try { body = await req.json(); }
  catch { return NextResponse.json({ error: 'invalid_json' }, { status: 400 }); }

  const uid = await resolveUserId(
    req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ error: 'auth_required' }, { status: 401 });

  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });

  if (body.confirmToken !== 'COINM_ORDER_CONFIRMED') {
    return NextResponse.json({ error: 'confirmation_required' }, { status: 400 });
  }
  if (!body.connectionId) {
    return NextResponse.json({ error: 'missing_connectionId' }, { status: 400 });
  }

  const symbol = String(body.symbol || '').toUpperCase();
  if (!isCoinMSymbol(symbol)) {
    return NextResponse.json({
      error: 'not_coinm',
      message: `'${symbol}'은 COIN-M 심볼이 아닙니다. BTCUSD_PERP 형식이어야 합니다 ` +
               `(BTCUSDT는 USDⓈ-M 선물입니다).`,
    }, { status: 400 });
  }

  const side = String(body.side || '').toUpperCase() as 'BUY' | 'SELL';
  const type = String(body.type || 'MARKET').toUpperCase() as 'MARKET' | 'LIMIT';
  // 본문 수는 **정본 하나**로 읽는다(`positionAmountOrNull`). `Number()`는
  // boolean과 한 칸 배열을 수로 바꾸므로, 수가 아닌 것이 **값으로 둔갑해서**
  // 관문을 지나간다. 이 라우트에서 실제로 돌려 본 결과(계약 1 = 100 USD):
  //
  //   contracts: true  → 1계약 실주문    ·  contracts: [5]    → 5계약
  //   contracts: '1e3' → 1000계약        ·  notionalUsd: [10000] → 100계약
  //   leverage: true   → **거래소 배율이 1x로 설정됨**
  //   leverage: [50]   → 50x            ·  leverage: '1e2'   → 100x
  //   stopLossPct: true→ 손절 1%(49500) ·  stopPrice: true    → 손절가 $1
  //   LIMIT price: true→ 지정가 $1      ·  LIMIT price 미전달 → 가격 없는 LIMIT
  //
  // `'abc'`는 원래도 막혔다 — NaN은 아래 검사들이 잡는다. 막지 못한 것은
  // **수로 바뀌어 버리는 값들**뿐이다. 배율을 1로 대신 넣는 것은 조용히
  // 낮추는 것이고, 그건 사용자가 고른 배율이 아니다.
  const leverage = body.leverage != null ? positionAmountOrNull(body.leverage) : 1;
  if (leverage == null) {
    return NextResponse.json({
      error: 'leverage_unreadable',
      message: '레버리지를 수로 읽지 못했습니다 — 1배로 대신 설정하지 않습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  // **이 주문이 실제로 쓰는 칸만 본다.**
  //
  // `price`는 지정가에서만 거래소로 나간다(아래 `placeCoinMOrder`는
  // `type === 'LIMIT' ? price : undefined`를 넘긴다). 시장가에 낡은 가격이
  // 같이 실려 와도 **그것 때문에 유효한 주문을 막지 않는다.**
  //
  // 처음 이 관문을 넣을 때는 시장가의 `price: true`도 거절했다. 쓰지도 않는
  // 칸으로 멀쩡한 주문을 막는 것이고, 같은 모양을 이 저장소에서 두 번
  // 고쳤다(#1029 현물 실행기 · #1030 현물 라우트 명목가). 그리고 그 관문은
  // 자기 안에서도 갈려 있었다 — 시장가의 `price: 0`은 통과했다.
  const usesPrice = type === 'LIMIT';
  const price = usesPrice && body.price != null ? positionAmountOrNull(body.price) : null;
  if (usesPrice && body.price != null && price == null) {
    return NextResponse.json({
      error: 'price_unreadable',
      message: '지정가를 수로 읽지 못했습니다 — 1로 대신 내지 않습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  // 지정가인데 가격이 없으면 가격 없는 LIMIT이 거래소로 나간다.
  if (usesPrice && !(price != null && price > 0)) {
    return NextResponse.json({
      error: 'price_required',
      message: '지정가 주문인데 가격이 없습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  // ── 연결 ──
  const { data: conn } = await (sb.from('exchange_connections') as any)
    .select('id, exchange_id, api_key, api_secret_enc, encrypted_secret, has_withdrawal, is_testnet')
    .eq('id', body.connectionId).eq('user_id', uid).maybeSingle();

  if (!conn) return NextResponse.json({ error: 'connection_not_found' }, { status: 404 });
  if (String(conn.exchange_id).toLowerCase() !== 'binance') {
    return NextResponse.json({ error: 'not_binance' }, { status: 400 });
  }
  if (conn.has_withdrawal === true) {
    return NextResponse.json({ error: 'withdrawal_key_blocked' }, { status: 403 });
  }

  // ── 킬 스위치 ──
  //
  // **여기 없었다.** 킬스위치가 선물(USDT-M)에만 있고 COIN-M에는
  // 없으면, 사용자가 켠 뒤에도 COIN-M 주문은 계속 나간다.
  // 경로가 둘인데 한쪽만 고친 자리다.
  {
    const { killSwitchGate } = await import('@/lib/risk/killSwitch');
    const ksg = await killSwitchGate(sb, body.connectionId);
    if (!ksg.allowed) {
      return NextResponse.json({ error: ksg.error, message: ksg.message }, { status: ksg.status });
    }
  }

  const { decryptSecret } = await import('@/lib/exchanges/crypto');
  const dapi = await import('@/lib/exchanges/binanceCoinFutures');
  const apiKey = conn.api_key || '';
  const testnet = conn.is_testnet === true;
  let secret: string;
  try { secret = decryptSecret(conn.api_secret_enc || conn.encrypted_secret || ''); }
  catch { return NextResponse.json({ error: 'decrypt_failed' }, { status: 500 }); }

  // ── 계약 크기 ──
  // 거래소에서 받는 것이 원칙이다. 못 받고 아는 값도 없으면 주문하지 않는다 —
  // 알트를 10으로 추측했다가 실제가 100이면 10배 큰 주문이 나간다.
  const fromExchange = await dapi.getCoinMContractSize(symbol, testnet);
  const spec = resolveContractSize(symbol, fromExchange);
  if (!spec) {
    return NextResponse.json({
      error: 'unknown_contract_size',
      message: `${symbol}의 계약 크기를 확인하지 못했습니다. 추측해서 주문하지 않습니다.`,
    }, { status: 502 });
  }

  // ── 수량 결정 ──
  // contracts를 직접 줬으면 그대로, notionalUsd를 줬으면 내림 변환.
  let contracts: number;
  let conversionNote: string | null = null;

  if (body.contracts != null) {
    const n = positionAmountOrNull(body.contracts);
    if (n == null) {
      return NextResponse.json({
        error: 'contracts_unreadable',
        message: '계약 수를 수로 읽지 못했습니다 — 1계약으로 대신 내지 않습니다',
      }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }
    contracts = n;
  } else if (body.notionalUsd != null) {
    const nUsd = positionAmountOrNull(body.notionalUsd);
    // 못 읽은 것을 1 USD로 넘기면 "1 USD로는 한 계약도 살 수 없습니다"라는
    // **지어낸 사유**가 나간다. 사용자는 1 USD를 보낸 적이 없다.
    if (nUsd == null) {
      return NextResponse.json({
        error: 'notional_unreadable',
        message: '명목가를 수로 읽지 못했습니다 — 금액을 지어내지 않습니다',
      }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }
    const c = notionalToContracts(nUsd, spec.contractUsd);
    if (!c.ok) {
      return NextResponse.json({ error: 'notional_too_small', message: c.reason }, { status: 400 });
    }
    contracts = c.contracts;
    if (c.shortfallUsd > 0) {
      // 조용히 줄이면 왜 주문이 작은지 알 수 없다
      conversionNote =
        `${body.notionalUsd} USD → ${contracts}계약(${c.actualNotionalUsd} USD). ` +
        `1계약이 ${spec.contractUsd} USD라 ${c.shortfallUsd.toFixed(2)} USD는 주문되지 않습니다.`;
    }
  } else {
    return NextResponse.json({
      error: 'missing_quantity',
      message: 'contracts(계약 수) 또는 notionalUsd(명목가)가 필요합니다',
    }, { status: 400 });
  }

  const intent = checkCoinMIntent({ symbol, side, contracts, leverage });
  if (!intent.ok) {
    return NextResponse.json({ error: intent.code, message: intent.reason }, { status: 400 });
  }

  const isExit = body.reduceOnly === true;

  // ── 손절가 ──
  //
  // 진입에는 반드시 있어야 한다. 없으면 아래 체크리스트의 STOP_ATTACHED가
  // 막는다 — 예전에는 그 검사가 COIN-M을 비껴갔고, 이 경로는 손절을 아예
  // 붙이지 않았다. 포지션 크기는 손절이 있다는 전제로 계산되는데 그 전제가
  // 없었던 것이다.
  //
  // stopLossPct(%)로 와도 받는다. 역방향 계약이라 퍼센트는 **가격 기준**이다
  // (코인 수량이 아니다) — 마크가에서 계산한다. 마크가를 모르면 손절가를
  // 만들지 않는다. 추측한 기준가로 손절을 적으면 실제와 다른 값이 걸린다.
  const markPrice = await dapi.getCoinMMarkPrice(symbol, testnet);
  // 보냈는데 못 읽은 퍼센트로 손절을 만들지 않는다 — `true`가 1%가 되면
  // 사용자가 적지 않은 손절 폭이 걸린다.
  //
  // 퍼센트도 **쓰는 때만** 본다: 아래 `stopPrice` 계산은 `body.stopPrice`가
  // 있으면 그것을 쓰고 퍼센트를 읽지 않는다. 가격을 직접 준 주문을 낡은
  // 퍼센트 때문에 막지 않는다.
  const usesPct = body.stopPrice == null;
  const slPct = usesPct && body.stopLossPct != null
    ? (positionAmountOrNull(body.stopLossPct) ?? NaN) : NaN;
  if (usesPct && body.stopLossPct != null && !Number.isFinite(slPct)) {
    return NextResponse.json({
      error: 'stop_pct_unreadable',
      message: '손절 퍼센트를 수로 읽지 못했습니다 — 1%로 대신 걸지 않습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  // 손절가도 같다. 못 읽으면 null로 두고, 아래 coinMStopPlan이 거부한다 —
  // $1 손절은 **영원히 발동하지 않는 손절**이고 화면에는 '손절 걸림'으로 보인다.
  const stopPrice = body.stopPrice != null
    ? positionAmountOrNull(body.stopPrice)
    : (markPrice != null && Number.isFinite(slPct) && slPct > 0
        ? (side === 'BUY' ? markPrice * (1 - slPct / 100) : markPrice * (1 + slPct / 100))
        : null);

  // 방향을 보내기 전에 검사한다. 주문을 낸 뒤에 알면 이미 늦다.
  const stopPlan = coinMStopPlan(side, stopPrice, markPrice);
  if (!isExit && !stopPlan.ok) {
    return NextResponse.json({
      error: 'stop_required',
      message: `손절을 걸 수 없어 진입하지 않습니다 — ${stopPlan.reason}`,
      hint: 'stopPrice(가격) 또는 stopLossPct(%)를 보내세요.',
    }, { status: 400 });
  }

  // 점검을 통과해서 나간 것과 **사용자가 넘겨서 나간 것**은 다르다.
  let overrideNote: string | null = null;
  let safetyLogError: string | null = null;

  // ── ISOLATED 강제 ──
  // USDⓈ-M과 같은 이유다. CROSSED면 손실이 그 코인 지갑 전체로 번진다.
  const mt = await dapi.setCoinMMarginType(apiKey, secret, symbol, 'ISOLATED', testnet);
  if (!mt.success) {
    return NextResponse.json({
      error: 'margin_type_failed',
      message: `ISOLATED 설정 실패로 주문을 중단했습니다: ${mt.message}`,
    }, { status: 400 });
  }

  const lev = await dapi.setCoinMLeverage(apiKey, secret, symbol, leverage, testnet);
  if (!lev.success) {
    return NextResponse.json({
      error: 'leverage_failed',
      message: `레버리지 설정 실패로 주문을 중단했습니다: ${lev.message}`,
    }, { status: 400 });
  }

  // 이 심볼의 실제 위험 정보. 포지션이 없어도 돌려주는 함수를 쓴다 —
  // getCoinMPositions는 수량 0을 걸러내므로 신규 진입 심볼이 목록에 없다.
  const risk = await dapi.getCoinMSymbolRisk(apiKey, secret, symbol, testnet);

  // ── 거래 전 점검 ──
  //
  // 여기 끼우는 이유: 바로 위에서 ISOLATED와 배율 설정이 **성공을 확인하고**
  // 통과했다. 그 앞에서 점검하면 마진 모드를 아직 모르는 상태가 되고,
  // 그러면 필수 항목 unknown으로 모든 COIN-M 주문이 막힌다.
  {
    const { fromLegacyMode, gateOrder } = await import('@/lib/engine/operatingMode');
    const { runChecklist } = await import('@/lib/engine/preTradeChecklist');

    // 명목가는 계약 수 × 계약 크기(USD)다. 코인 수량이 아니다 —
    // COIN-M에서 그 둘을 섞으면 자릿수가 통째로 틀린다.
    const notionalUsd = contracts * spec.contractUsd;

    // 필요 증거금은 코인 단위다. 마크가를 못 읽으면 계산하지 않는다 —
    // 추측한 가격으로 증거금을 적으면 그 판정이 거짓말이 된다.
    let marginInput: { required: number | null; available: number | null } | null = null;
    if (!isExit && markPrice != null) {
      // requiredMarginCoin은 결과 객체를 준다. ok:false면 계산이 안 된 것이라
      // marginCoin(0)을 쓰면 안 된다 — 0은 '증거금이 필요 없다'가 아니다.
      const req = requiredMarginCoin(contracts, spec.contractUsd, markPrice, leverage);
      if (req.ok) {
        const bal = await dapi.getCoinMBalances(apiKey, secret, testnet);
        // 심볼에서 담보 코인을 뽑는다: BTCUSD_PERP → BTC
        const coin = symbol.split('USD')[0];
        const hit = bal.success
          ? bal.balances.find(b => b.asset.toUpperCase() === coin.toUpperCase())
          : null;
        marginInput = {
          required: req.marginCoin,
          available: hit ? (hit.availableBalance ?? hit.balance) : null,
        };
      }
    }

    const localMs = Date.now();
    // COIN-M은 dapi 호스트다. 선물(fapi) 시각을 쓰면 다른 호스트에 물어보는
    // 것이 된다 — premiumIndex 호출로 도달성은 이미 확인됐으므로, 시각만
    // 따로 읽는다.
    const serverMs = await dapi.getCoinMServerTime(testnet);

    const mode = fromLegacyMode(process.env.NEXT_PUBLIC_APP_MODE ?? null);
    const g = gateOrder(mode, notionalUsd, { overrideMaxNotionalUsd: (() => { const n = Number(process.env.LIVE_MAX_NOTIONAL_USD); return Number.isFinite(n) && n > 0 ? n : null; })() });

    // 손실 잠금 셋. **이 라우트도 넣은 적이 없어서 진입이 전부 막혀 있었다**
    // (현물 라우트와 같은 자리, 같은 이유).
    const limits = isExit
      ? { dailyLoss: null, weeklyLoss: null, lossStreak: null, aiVeto: null, aiPredictionId: null }
      : await (await import('@/lib/risk/collectLimits')).collectAllLimits({
          sb, userId: uid, connectionId: body.connectionId, testnet,
          equityUsd: marginInput?.available ?? null,
          symbol, side: side === 'BUY' ? 'LONG' : 'SHORT',
          // COIN-M은 여기서 열린 포지션 목록을 들고 있지 않다. **빈 배열로
          // 치지 않는다** — 못 읽은 것을 0으로 세면 한도가 넉넉해진다.
          // openUse를 안 넘기면 판정이 unknown이 되어 막힌다. 서브계좌를
          // 안 쓰는 사람에게는 영향이 없어야 하므로, 그 경우만 통과시킨다.
          market: 'COINM',
          addMarginUsd: marginInput?.required ?? null,
          openUse: null,
        });

    const checklist = runChecklist({
      mode: { disposition: g.disposition, reason: g.reason },
      clock: serverMs != null ? { localMs, serverMs } : null,
      ...limits,
      // 위에서 성공을 확인한 값들이다
      marginType: 'isolated',
      leverage: { actual: leverage, intended: leverage },
      // 실제로 센다. 0을 그냥 적으면 "확인했고 없다"가 되는데, 그건
      // 확인하지 않은 것을 통과로 적는 것이다 — 이 체크리스트가 막으려는
      // 바로 그 실패다. 조회가 실패하면 null이 되어 unknown으로 막힌다.
      unresolvedOrderCount: await (async () => {
        const q = await sb.from('live_orders')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', uid).eq('status', 'UNKNOWN');
        return q.error ? null : (q.count ?? 0);
      })(),
      // 조회가 실패하면 null이다 — 0으로 적으면 '확인했고 없다'가 된다
      // USDⓈ-M 경로와 **같은 모양**으로 둔다. 0은 '없음'이고 null은
      // '모름'이며, 점검은 0을 PASS로 읽는다 — 둘을 섞으면 안 된다.
      existingPositionQty: risk?.contracts != null ? Math.abs(risk.contracts) : null,
      margin: marginInput,
      side: side === 'SELL' ? 'SHORT' : 'LONG',
      stopPrice,
      // 청산가: 거래소 값이 있으면 그것, 없으면 **보수적 추정값**.
      //
      // 신규 진입에는 거래소 청산가가 없다(포지션이 없으니까). 그렇다고 비워
      // 두면 청산거리 검사가 unknown으로 모든 첫 주문을 막는다 — 일일 사다리가
      // 계획의 계산값을 넘기는 것과 같은 이유로 추정값을 쓴다.
      //
      // 추정은 실제보다 **멀게** 나온다(inverseLiquidationPrice 주석). 그대로
      // 쓰면 검사가 느슨해져 실제 청산 너머의 손절이 통과할 수 있다. 그래서
      // 유지증거금률을 넉넉히(1%) 잡아 청산가를 진입가 쪽으로 당긴다 —
      // 틀리더라도 **더 엄격한 쪽으로** 틀리게.
      liquidationPrice: risk?.liquidationPrice
        || (markPrice != null
            ? inverseLiquidationPrice(markPrice, leverage, side === 'SELL' ? 'SHORT' : 'LONG', 1.0)
            : null),
    }, { market: 'COINM', intent: isExit ? 'EXIT' : 'ENTRY', aiVeto: !!limits.aiVeto });

    // 이 AI 판단이 실제로 어떻게 쓰였는지 원장에 되짚는다.
    // 막은 것만 채점하면 "AI가 막았을 때는 늘 맞더라"는 착시가 생긴다 —
    // 통과시킨 것도 같이 채점해야 그 확신도가 신호인지 알 수 있다.
    if (limits.aiPredictionId) {
      const { markApplied } = await import('@/lib/ai/vetoCheck');
      await markApplied(sb, limits.aiPredictionId,
        limits.aiVeto?.status === 'blocked' ? 'VETO' : 'PASS',
        side === 'BUY' ? 'LONG' : 'SHORT', markPrice ?? null);
    }

    if (!checklist.allowed) {
      // 확인창에서 "네"를 누른 항목을 적용한다. 자세한 규칙은
      // checkOverride.ts — 손실 한도·연패 잠금은 지목해도 안 넘어간다.
      const { gateWithOverrides, readOverrides } = await import('@/lib/engine/overrideGate');
      const gateRes = await gateWithOverrides(
        sb, uid, checklist as any, readOverrides(body),
        { market: 'COINM', symbol: String(symbol || '') });
      if (gateRes.blocked) {
        return NextResponse.json({
          safetyLogError: gateRes.logError,
          error: 'checklist_blocked',
          message: checklist.summary,
          refusedOverrides: gateRes.refused.map(b => b.id),
          checklist: {
            allowed: false, market: checklist.market, intent: checklist.intent,
            passed: checklist.passed, total: checklist.total,
            unknownCount: checklist.unknownCount,
            results: checklist.results, blockers: gateRes.remaining,
          },
        }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
      }
      overrideNote = `사용자가 점검 ${gateRes.waived.length}개를 확인하고 진행: `
        + gateRes.waived.map(b => b.label || b.id).join(', ');
      safetyLogError = gateRes.logError;
    }
  }

  // ── 의도 기록 ──
  const clientOrderId = `CM${Date.now().toString(36).toUpperCase()}${symbol}`.slice(0, 36);
  let signalId = tagSignalId(String(body.signalId || 'manual-coinm'), 'COIN_FUTURES');
  if (body.strategyId) signalId = tagStrategy(signalId, String(body.strategyId));

  const intentRow: Record<string, any> = {
    client_order_id: clientOrderId,
    signal_id: signalId,
    user_id: uid,
    connection_id: body.connectionId,
    exchange: 'binance',
    mode: testnet ? 'TESTNET' : 'LIVE',
    symbol, side, order_type: type,
    // 여기 저장되는 quantity는 **계약 수**다. 다른 시장의 수량과 단위가
    // 다르므로 나중에 합산하면 안 된다 — signal_id의 [COIN_FUTURES]
    // 표식이 그 구분을 남긴다.
    quantity: contracts,
    price: type === 'LIMIT' ? price : null,
    leverage,
    status: 'INTENT',
    market_type: 'COIN_FUTURES',
  };

  const insert = (row: Record<string, any>) =>
    sb.from('live_orders').insert(row).select('id').single();
  let res = await insert(intentRow);
  if (res.error) {
    const { market_type: _drop, ...legacy } = intentRow;
    res = await insert(legacy);
  }
  const rowId = res.data?.id ?? null;

  const patch = async (p: Record<string, any>) => {
    if (!rowId) return;
    try {
      await sb.from('live_orders')
        .update({ ...p, updated_at: new Date().toISOString() }).eq('id', rowId);
    } catch { /* 기록 실패가 주문 결과를 바꾸지 않는다 */ }
  };

  await patch({ status: 'SENT', sent_at: new Date().toISOString() });

  const r = await dapi.placeCoinMOrder(apiKey, secret, {
    symbol, side, type, contracts,
    price: type === 'LIMIT' ? (price ?? undefined) : undefined,
    reduceOnly: body.reduceOnly === true,
    clientOrderId,
  }, testnet);

  if (!r.success) {
    // placeCoinMOrder는 네트워크 오류도 success:false로 돌려준다.
    // 응답을 못 받은 경우와 거부된 경우를 구분해야 재시도 여부를 정할 수 있다.
    //
    // **이 판정이 여기 복제돼 있었다.** 목록이 `timeout|ETIMEDOUT|
    // ECONNRESET|socket hang up|fetch failed` 다섯뿐이어서, USDⓈ-M 쪽
    // 판정이 넓어지고 기본 방향까지 뒤집히는 동안 이 경로만 옛 규칙으로
    // 남아 있었다 — 같은 판단이 두 곳에 있으면 언젠가 갈린다.
    const { unknownResultVerdict } = await import('@/lib/exchanges/futuresExec');
    const unknown = unknownResultVerdict(r.message).unknown;
    await patch({
      status: unknown ? 'UNKNOWN' : 'REJECTED',
      error_message: r.message,
    });
    return NextResponse.json({
      ok: false, marketType: 'COIN_FUTURES',
      status: unknown ? 'UNKNOWN' : 'REJECTED',
      error: unknown ? 'no_response' : 'order_rejected',
      message: unknown
        ? '주문 전송 후 응답을 받지 못했습니다. 재시도하지 말고 COIN-M 내역을 확인하세요.'
        : r.message,
    }, { status: unknown ? 502 : 400 });
  }

  // ── 접수는 체결이 아니다 ──
  //
  //   여기는 `r.success`면 **무조건** `status: 'FILLED'`를 적었다.
  //   미체결 LIMIT 주문도, 부분 체결도 전량 체결로 장부에 남았고
  //   `filled_qty`에는 0이 적혔다 — `FILLED` + 수량 0은 모순이다.
  //   USDⓈ-M 경로와 같은 정본(증거가 있을 때만 FILLED)을 쓴다.
  const { ledgerStatusOfBinance } = await import('@/lib/engine/reconcileLedgerStatus');
  const verdict = ledgerStatusOfBinance(r.exchangeStatus, r.filledContracts ?? null);
  await patch({
    status: verdict.status,
    exchange_order_id: String(r.orderId ?? ''),
    filled_qty: r.filledContracts ?? null,
    avg_price: r.avgPrice ?? null,
    acked_at: new Date().toISOString(),
    ...(verdict.terminal ? { reconciled_at: new Date().toISOString() } : {}),
    ...(verdict.needsAttention
      ? { needs_attention: true, error_message: verdict.attentionReason }
      : {}),
  });

  // ── 손절 부착 ──
  //
  // 청산 주문에는 붙이지 않는다(나가는 주문이다). 진입에는 반드시 붙이고,
  // **실패하면 방금 연 포지션을 즉시 닫는다** — USDⓈ-M·Gate 경로와 같은
  // 규칙이다(감사 지적 3번). 포지션 크기는 손절이 있다는 전제로 계산됐으므로,
  // 그 전제가 없으면 그 크기를 정당화할 근거가 사라진다.
  //
  // 되돌리기까지 실패하면 그 사실을 그대로 돌려준다. 여기서 ok:true를 주면
  // 화면에는 '진입 성공'이 뜨고, 보호 없는 역방향 포지션이 남는다.
  let slOrderId: number | undefined;
  let stopNote: string | null = null;

  if (!isExit) {
    // 체결 후의 **실제** 청산가로 손절 위치를 다시 본다. 주문 전 판정은 추정값을
    // 썼고, 실제 청산가는 그보다 가깝다. 손절이 청산 너머면 그 손절은 작동할
    // 기회가 없다 — 그런 포지션은 열어 둘 이유가 없다.
    const after = await dapi.getCoinMSymbolRisk(apiKey, secret, symbol, testnet);
    const realLiq = after?.liquidationPrice || null;
    const stopBeyondLiq = realLiq != null && stopPrice != null
      && (side === 'BUY' ? stopPrice <= realLiq : stopPrice >= realLiq);

    if (stopBeyondLiq) {
      const undo = await dapi.closeCoinMPosition(apiKey, secret, symbol, testnet);
      const msg = `손절 ${stopPrice} / 실제 청산 ${realLiq} — 청산이 먼저 닿아 `
        + `포지션을 되돌렸습니다 (배율을 낮추거나 손절을 진입가에 붙이세요)`
        + (undo.success ? '' : ` / ⚠ 되돌리기도 실패: ${undo.message} — 거래소에서 직접 확인하세요`);
      await patch({ status: 'FAILED', error_message: msg });
      return NextResponse.json({
        ok: false, marketType: 'COIN_FUTURES', status: 'FAILED',
        error: 'liquidation_before_stop', clientOrderId, orderId: r.orderId,
        rolledBack: undo.success, message: msg,
      }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
    }

    // 손절 주문 이름은 진입 주문 이름과 **달라야 한다.** `${id}SL`을 그냥 36자로
    // 자르면 원본이 이미 길 때 'SL'이 잘려 나가고 두 이름이 같아진다 —
    // 거래소는 그걸 중복 주문으로 거부하고, 화면에는 '손절 실패'만 남는다.
    // (Gate 경로에서 같은 함정을 겪었다.) 접미사를 지키려면 앞을 잘라야 한다.
    const slClientId = `${clientOrderId.slice(0, 34)}SL`;

    const sl = await dapi.placeCoinMStop(apiKey, secret, {
      symbol, stopSide: stopPlan.stopSide, stopPrice: stopPrice as number,
      clientOrderId: slClientId,
    }, testnet);

    if (sl.success) {
      slOrderId = sl.orderId;
      await patch({ sl_order_id: sl.orderId != null ? String(sl.orderId) : null });
      if (realLiq == null) {
        stopNote = '실제 청산가를 읽지 못해 추정값으로 판정했습니다 — 청산거리를 직접 확인하세요';
      }
    } else {
      const undo = await dapi.closeCoinMPosition(apiKey, secret, symbol, testnet);
      const msg = `손절을 걸지 못해 포지션을 되돌렸습니다 — ${sl.message}`
        + (undo.success ? '' : ` / ⚠ 되돌리기도 실패: ${undo.message} — 거래소에서 직접 확인하세요`);
      await patch({ status: 'FAILED', error_message: msg });
      return NextResponse.json({
        ok: false, marketType: 'COIN_FUTURES', status: 'FAILED',
        error: 'stop_attach_failed', clientOrderId, orderId: r.orderId,
        rolledBack: undo.success, message: msg,
      }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }
  }

  // 참고용 증거금 — **코인 단위**다
  const margin = r.avgPrice
    ? requiredMarginCoin(contracts, spec.contractUsd, r.avgPrice, leverage)
    : null;

  return NextResponse.json({
    ok: true, marketType: 'COIN_FUTURES',
    clientOrderId, orderId: r.orderId,
    contracts, contractUsd: spec.contractUsd,
    contractSizeSource: spec.source,
    // 장부에 적은 것과 **같은 판정**을 돌려준다. 화면이 "진입 완료"로
    // 그리는지 "접수됨"으로 그리는지가 이 값에 달려 있다.
    status: verdict.status,
    settled: verdict.terminal,
    exchangeStatus: r.exchangeStatus ?? null,
    filledContracts: r.filledContracts ?? null,
    avgPrice: r.avgPrice ?? null,
    marginCoin: margin?.ok ? margin.marginCoin : null,
    baseAsset: symbol.replace(/USD_(PERP|\d{6})$/, ''),
    conversionNote,
    checklist: { allowed: true, overridden: overrideNote != null, overrideNote },
    safetyLogError,
    stopPrice: isExit ? null : stopPrice,
    slOrderId: slOrderId ?? null,
    stopNote,
    // 체결됐다고 쓰지 않는다 — 증거가 있을 때만 그렇게 쓴다.
    message: (isExit
      ? `COIN-M 청산 — ${contracts}계약`
      : `COIN-M ${side === 'BUY' ? 'LONG 진입' : 'SHORT 진입'} — ${contracts}계약`
        + (slOrderId ? ` · 손절 ${stopPrice} 부착` : ''))
      + (verdict.status === 'FILLED'
        ? ` · 체결 ${r.filledContracts}계약`
        : ` · 접수됨 (거래소 상태 ${r.exchangeStatus ?? '불명'} · 체결 미확정)`)
      + (verdict.needsAttention ? ` · ${verdict.attentionReason}` : ''),
  }, { headers: { 'Cache-Control': 'no-store' } });
}
