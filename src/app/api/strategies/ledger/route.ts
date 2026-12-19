// /api/strategies/ledger
//
// 전략별 장부를 만들고 거래소와 대조한다.
//
// 장부는 어디서 오나
// ──────────────────
// live_orders의 체결 기록에서 만든다. 각 주문에는 소유 전략이 표식으로
// 붙어 있다(lib/strategies/ledger.ts의 tagStrategy).
//
// 거래소는 전략을 모르므로, 이 장부는 **우리가 붙인 귀속**이다.
// 그래서 마지막에 반드시 거래소 실제 수량과 대조하고, 차이가 있으면
// 그 차이를 전략들에 나눠 붙이지 않고 '미귀속'으로 따로 보고한다.
import { NextRequest, NextResponse } from 'next/server';
import { ledgerFillQty } from '@/lib/engine/ledgerFillQty';
import { HOLDING_EVIDENCE_STATUSES } from '@/lib/engine/holdingEvidence';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/server';
import { marketTypeOf } from '@/lib/markets/marketType';
import {
  strategyOf, attribute, detectConflicts, readExchangeQty, exchangeQtyFor,
  type StrategyHolding, type StrategyIntent, type ExchangeQtyRead,
} from '@/lib/strategies/ledger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** 주인 없는 주문을 담는 자리. 임의의 전략에 붙이지 않는다. */
const UNOWNED = '(주인 미상)';

export async function GET(req: NextRequest) {
  const uid = await resolveUserId(
    req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ error: 'auth_required' }, { status: 401 });

  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });

  const connectionId = req.nextUrl.searchParams.get('connectionId');

  // ── 체결된 주문에서 장부를 쌓는다 ──
  const { data: rows, error } = await sb.from('live_orders')
    .select('*')
    .eq('user_id', uid)
    .in('status', [...HOLDING_EVIDENCE_STATUSES])
    .order('created_at', { ascending: true })
    .limit(1000);

  if (error) {
    return NextResponse.json(
      { ok: false, error: 'query_failed', message: error.message }, { status: 500 });
  }

  // key: strategy|market|symbol
  const book = new Map<string, StrategyHolding>();
  let unownedCount = 0;

  // 요청 수량으로 대신한 줄의 수. **확인하지 못한 것을 통과로 적지 않는다.**
  let assumedFills = 0;
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const market = marketTypeOf(r);
    // 시장 유형을 모르는 주문은 장부에 넣지 않는다. 현물인지 선물인지
    // 모르면 어느 장부에 넣어도 틀린다.
    if (!market) continue;

    const strategy = strategyOf(r) ?? UNOWNED;
    if (strategy === UNOWNED) unownedCount++;

    // 요청 수량으로 대신한 줄은 세서 응답에 드러낸다 (ledgerFillQty 주석).
    const fq = ledgerFillQty(r);
    const qty = fq.qty;
    if (fq.assumed && qty > 0) assumedFills += 1;
    if (qty <= 0) continue;
    const price = Number(r.avg_price ?? r.price) || null;

    // 현물은 매수가 +, 매도가 −. 선물은 BUY가 LONG(+), SELL이 SHORT(−).
    // 둘의 부호 규칙이 같아 보이지만 뜻이 다르다 — 현물 −는 보유 감소,
    // 선물 −는 반대 포지션이다. 장부를 시장별로 나눠 두는 이유다.
    const signed = String(r.side).toUpperCase() === 'BUY' ? qty : -qty;

    const key = `${strategy}|${market}|${r.symbol}`;
    const prev = book.get(key);
    if (!prev) {
      book.set(key, {
        strategyId: strategy, symbol: String(r.symbol), market,
        qty: signed, avgPrice: price,
      });
      continue;
    }

    // 같은 방향으로 더하면 평균가를 섞고, 반대면 수량만 줄인다.
    if (prev.qty === 0 || (prev.qty > 0) === (signed > 0)) {
      const totalQty = prev.qty + signed;
      if (price != null && prev.avgPrice != null && totalQty !== 0) {
        prev.avgPrice = (prev.avgPrice * Math.abs(prev.qty) + price * qty) / Math.abs(totalQty);
      }
      prev.qty = totalQty;
    } else {
      prev.qty = prev.qty + signed;
      if (Math.abs(prev.qty) < 1e-12) { prev.qty = 0; prev.avgPrice = null; }
    }
  }

  const holdings = Array.from(book.values()).filter(h => Math.abs(h.qty) > 1e-12);

  // ── 거래소 실제 수량 ──
  // 못 읽으면 null로 둔다. 0으로 채우면 "전부 미귀속"이 되어 경고가 도배된다.
  // 수량 판정은 `ledger.readExchangeQty` 한 곳에서 한다. 예전에는 여기서
  // 행마다 숫자로 강제 변환하고 떨어지면 0으로 접었고, 경계가 "있다·모른다"
  // 로 남긴 `NaN`이 **거래소 수량 0**이 됐다 — 그 0 이 "강제 청산" 추정과
  // "일치합니다"를 만들었다(실측 RED 4건).
  //
  // ★ 이 주석에 그 식을 그대로 적지 않는다. 배선 시험이 파일 본문에서
  //   그 토큰을 찾는데, 주석이 담으면 시험이 제 주석에 걸린다 — 주석
  //   제거기를 세 번째로 복제하는 쪽이 더 비싸다.
  let exRead: ExchangeQtyRead | null = null;
  let exchangeReadable = false;
  if (connectionId) {
    try {
      const { data: conn } = await (sb.from('exchange_connections') as any)
        .select('api_key, api_secret_enc, encrypted_secret, has_withdrawal, is_testnet')
        .eq('id', connectionId).eq('user_id', uid).maybeSingle();
      if (conn && !conn.has_withdrawal) {
        const { decryptSecret } = await import('@/lib/exchanges/crypto');
        const bf = await import('@/lib/exchanges/binanceFutures');
        const secret = decryptSecret(conn.api_secret_enc || conn.encrypted_secret || '');
        const pos: any = await bf.getFuturesPositions(conn.api_key || '', secret, conn.is_testnet === true);
        if (pos?.success) {
          exRead = readExchangeQty(pos.positions, 'USDT_FUTURES');
          // **`success: true` 는 목록을 읽었다는 뜻이 아니다.** 합성으로
          // `{ success: true, positions: null }` 을 주면 행별 판정은 null
          // 인데 응답의 `exchangeReadable` 만 참으로 남았다(실측). 화면은
          // 그 깃발을 "대조했다"로 읽는다 — 목록 판독 결과로 정한다.
          exchangeReadable = exRead.unreadableRows !== null;
        }
      }
    } catch { /* 못 읽으면 exchangeReadable=false */ }
  }

  // ── 대조 ──
  const pairs = new Set(holdings.map(h => `${h.market}|${h.symbol}`));
  // 거래소에는 있는데 장부에 아예 없는 종목도 대조 대상이다
  // 수량을 못 읽은 종목도 대조 대상이다 — 빼면 다시 "없음"이 된다.
  for (const k of (exRead?.byPair.keys() ?? [])) pairs.add(k);

  const attribution = Array.from(pairs).map(k => {
    const [market, symbol] = k.split('|');
    // 세 가지를 구분한다: 거래소 못 읽음 · 그 종목 없음(0) · 그 종목 수량 못 읽음
    const ex = exchangeQtyFor(exRead, exchangeReadable, k);
    return attribute(holdings, symbol, market as any, ex);
  });

  // ── 충돌 ──
  const intents: StrategyIntent[] = holdings.map(h => ({
    strategyId: h.strategyId, symbol: h.symbol, market: h.market, qty: h.qty,
  }));
  const conflicts = detectConflicts(intents.filter(i => i.strategyId !== UNOWNED));

  // 전략 목록 — 화면이 이걸로 필터를 만든다
  const strategies = Array.from(new Set(holdings.map(h => h.strategyId))).sort();

  return NextResponse.json({
    ok: true,
    holdings,
    strategies,
    attribution,
    conflicts,
    exchangeReadable,
    /**
     * 거래소 목록은 읽었는데 **수량을 못 읽은 행의 수.** 0이 아니면 이
     * 대조표의 일부는 "일치/불일치"가 아니라 **모름**이다.
     * 목록 자체를 못 읽었으면 `null`이다 — 0으로 적지 않는다.
     */
    exchangeUnreadableRows: exchangeReadable ? (exRead?.unreadableRows ?? null) : null,
    /**
     * 이 대조가 **실제로 조회한 시장.** 장부에 다른 시장 보유가 있으면
     * 그 줄은 대조되지 않았다 — `attribution` 의 그 줄은 `null` 이다.
     */
    exchangeMarket: exchangeReadable ? (exRead?.market ?? null) : null,
    unownedCount,
    // **확인하지 못한 것을 통과로 적지 않는다.** 체결 수량을 거래소가
    // 증명하지 않아 요청 수량으로 대신한 줄의 수다. 0이 아니면 이 장부의
    // 수량 일부는 증거가 아니라 추정이다.
    assumedFills,
    note: exchangeReadable
      ? '장부는 앱이 붙인 귀속입니다. 거래소가 사실이고, 차이는 미귀속으로 표시됩니다.'
      : '거래소 수량을 읽지 못해 대조하지 못했습니다 — 일치한다는 뜻이 아닙니다.',
    exchangeUnreadableNote: exchangeReadable && (exRead?.unreadableRows ?? 0) > 0
      ? `거래소 포지션 응답 ${exRead!.unreadableRows}개 행을 완전히 읽지 못했습니다`
        + ' — 확인할 수 없는 수량은 일치도 불일치도 아니라 모름입니다'
      : null,
    assumedNote: assumedFills > 0
      ? `체결 수량을 확인하지 못해 요청 수량으로 대신한 주문 ${assumedFills}건이 섞여 있습니다`
        + ' — 이 장부의 수량 일부는 거래소가 증명한 값이 아닙니다'
      : null,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
