// /api/strategies/spot
//
// 현물 전략 10종을 평가한다. **주문은 내지 않는다.**
//
// 왜 여기서 주문하지 않나
// ───────────────────────
// 주문 경로는 시장마다 하나여야 한다(/api/binance/spot/order). 전략
// 라우트가 자기 주문 경로를 따로 가지면, 현물 주문 검사(공매도 차단·
// 보유 확인·레버리지 필드 거부)를 두 곳에서 관리하게 되고 언젠가
// 한쪽만 고쳐진다.
//
// 그래서 여기서는 "무엇을 해야 하는가"만 돌려주고, 실행은 호출자가
// 기존 현물 주문 라우트로 한다.
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/server';
import { HOLDING_EVIDENCE_STATUSES } from '@/lib/engine/holdingEvidence';
import {
  decideSpot, SPOT_STRATEGY_IDS, SPOT_STRATEGY_LABEL,
  type SpotStrategyId, type SpotContext,
} from '@/lib/strategies/spotStrategies';
import { computeCostBasis } from '@/lib/markets/costBasis';
import { strategyOf, orderTimeMsOrNull } from '@/lib/strategies/ledger';
import { priceAssets, totalValueUsd } from '@/lib/markets/pricing';
import {
  readSpotHeld, readSpotAmounts, spotTotalKnown, readSpotTrades, spotTradesKnown,
} from '@/lib/markets/wallets';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

/**
 * 예산을 적지 않았을 때 쓰는 값. 화면(`SpotStrategyPanel`)의 기본값과 같다.
 * **못 읽은 예산의 대체값이 아니다** — 아래 관문을 보라.
 */
const DEFAULT_BUDGET_USD = 1000;

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** 일봉 종가. 지표 계산용 — 현물 시장에서 받는다 */
async function fetchCloses(symbol: string, limit = 120): Promise<number[]> {
  try {
    const r = await fetch(
      `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1d&limit=${limit}`,
      { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return [];
    const d = await r.json();
    return (Array.isArray(d) ? d : [])
      .map((k: any) => parseFloat(k?.[4]))
      .filter((v: number) => Number.isFinite(v));
  } catch { return []; }
}

async function fetchSpotPrice(symbol: string): Promise<number | null> {
  try {
    const r = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`,
      { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    const v = parseFloat(j?.price);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

export async function GET(req: NextRequest) {
  const uid = await resolveUserId(
    req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ error: 'auth_required' }, { status: 401 });

  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });

  const symbol = String(req.nextUrl.searchParams.get('symbol') || 'BTCUSDT')
    .toUpperCase().replace('/', '');
  const connectionId = req.nextUrl.searchParams.get('connectionId');
  const only = req.nextUrl.searchParams.get('strategy') as SpotStrategyId | null;
  // ── 예산 ──
  // 쿼리로 오는 것은 **글자**다. `Number()`로 바로 접으면 사람이 흔히 적는
  // `'5,0'`·`'50원'`과 오타 `'abc'`가 전부 `NaN`이 되고, `NaN`은
  // `clampIntent`의 예산 상한을 **통과한다** — `100 > NaN`은 false다.
  //
  // 실측(main b1032e91 에서 이 라우트를 직접 호출):
  //   budget=50   → dca BUY 50 USD  clamped=true  "예산에 맞춰 100.00 → 50.00 USD로 줄였습니다"
  //   budget=5,0  → dca BUY 100 USD clamped=false note=null   ← 상한이 사라진다 (BUY 6전략 전부)
  //   budget=50원 → 같다 · budget=abc → 같다 · budget=Infinity → 같다
  //   budget=' '  → `Number(' ')`는 0이라 "예산 소진" HOLD — 쓴 적 없는 거짓 사유
  //
  // 그래서 **읽지 못한 예산으로는 평가하지 않는다.** 기본값으로 바꿔서
  // 평가하지도 않는다: 사용자가 적은 50 을 1000 으로 읽으면 상한이 20배 열린다.
  //
  // 판정은 형제 라우트와 **같은 정본·같은 코드·같은 문장**을 쓴다.
  // `/api/strategies/combined` 이 쿼리로 온 `exposure`·`leverage`·`holdDays`
  // 를 이미 `positionAmountOrNull` 로 읽고 `invalid_query_number` 로 400 을
  // 낸다. 그 함수의 주석이 적어 둔 이유가 그것이다 — "같은 판정을 두 벌로
  // 만들지 않도록 이 한 곳을 쓰게 한다." (`ui/display`의 `numOrNull` 도
  // 이제 같은 정본을 부른다 — 예전에는 `'0x32'`를 50, `' '`를 0 으로 읽어
  // 이 경계에 더 느슨했다.)
  const budgetParam = req.nextUrl.searchParams.get('budget');
  const budgetUsd = (budgetParam == null || budgetParam === '')
    ? DEFAULT_BUDGET_USD
    : positionAmountOrNull(budgetParam);
  if (budgetUsd == null) {
    return NextResponse.json({
      error: 'invalid_query_number', fields: ['budget'],
      message: '명시한 숫자 입력을 읽지 못했습니다 — 기본값으로 대신 평가하지 않습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  if (!(budgetUsd > 0)) {
    return NextResponse.json({
      error: 'invalid_budget',
      message: '예산은 0보다 커야 합니다 — 예산 칸의 숫자를 다시 적어 주세요',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  const [price, closes] = await Promise.all([fetchSpotPrice(symbol), fetchCloses(symbol)]);

  // ── 보유·평균가 ──
  // 연결을 요청했으면 조회가 확인되기 전까지 보유는 모른다.
  /**
   * 지금 보유 수량. **읽으려다 못 읽었으면 `null`**(0 이 아니다).
   *
   * 연결을 고르지 않았으면 조회 자체를 하지 않는다 — 그때는 "보유 없음
   * 가정" 미리보기이므로 0 이다. `null` 은 **조회를 했는데 실패했다**는
   * 뜻만 쓴다. 두 가지를 한 칸으로 적으면 미리보기가 쓸모없어지거나
   * (전부 보류) 모르는 것이 0 으로 샌다.
   */
  let heldQty: number | null = connectionId ? null : 0;
  /** 평균가를 **읽으려다** 못 읽었다 (연결을 안 고른 것과 다르다) */
  let avgPriceUnknown = !!connectionId;
  let avgPrice: number | null = null;
  /** 못 읽은 체결 줄 수. **목록을 못 읽었으면 `null`**(0 이 아니다) */
  let tradesUnreadable: number | null = null;
  let avgPriceUnknownReason = '';
  let portfolioValueUsd: number | null = null;
  let holdingsReadable = false;
  /** 보유를 못 읽은 이유. 화면이 '0' 으로 오해하지 않게 적는다 */
  let heldUnknownReason = connectionId
    ? '현물 연결을 확인하지 못해 보유를 조회하지 않았습니다 — 보유 0 이라는 뜻이 아닙니다'
    : '';
  /** 총 평가액을 못 낸 이유 */
  let portfolioUnknownReason = '';

  if (connectionId) {
    try {
      const { data: conn, error } = await (sb.from('exchange_connections') as any)
        .select('api_key, api_secret_enc, encrypted_secret, has_withdrawal, is_testnet')
        .eq('id', connectionId).eq('user_id', uid).maybeSingle();
      // 오류와 함께 온 부분 응답으로 거래소를 조회하지 않는다.
      if (error) throw new Error('spot_connection_unavailable');
      if (conn && !conn.has_withdrawal) {
        const { decryptSecret } = await import('@/lib/exchanges/crypto');
        const bn = await import('@/lib/exchanges/binance');
        const secret = decryptSecret(conn.api_secret_enc || conn.encrypted_secret || '');
        const base = symbol.replace(/USDT$|BUSD$|USDC$/, '');

        const balances = await bn.getBalancesBinance(conn.api_key || '', secret, conn.is_testnet === true);
        // 보유 판정은 `wallets.readSpotHeld` 한 곳에서 한다. 예전에는
        // 여기서 접었고, 목록이 배열이 아니어도 `holdingsReadable` 이 참이
        // 돼 아래 `holdingsReadable ? heldQty : null` 관문이 열려 있었다.
        const held = readSpotHeld(balances, base);
        // 못 읽은 수량을 0 으로 접지 않는다. 접으면 전략이 "보유 0" 과
        // 구분하지 못해 `hodl` 이 "장기 보유 최초 매수" 를 낸다(실측).
        heldQty = held.qty;
        heldUnknownReason = held.reason;
        holdingsReadable = held.listOk && held.qty != null;

        // 리밸런싱은 전체 평가액이 필요하다. 거래소는 USD 값을 주지 않으므로
        // 여기서 매긴다. 값을 못 구한 자산이 하나라도 있으면 null이고,
        // 그러면 리밸런싱이 보류된다 — 반쪽 합계로 비중을 내면 그 비중을
        // 근거로 팔아버린다.
        // 못 읽은 잔고를 0 으로 접어 넣으면 `totalValueUsd` 의 null 보호가
        // 무력화된다(0 × 가격 = 0 은 유한한 숫자다). 실측: ETH 를 못 읽었는데
        // 총액이 $50,000 으로 단정됐고, 그러면 BTC 비중이 100% 로 보인다.
        const amounts = readSpotAmounts(balances);
        const priced = await priceAssets(amounts.assets);
        portfolioValueUsd = spotTotalKnown(amounts) ? totalValueUsd(priced) : null;
        portfolioUnknownReason = spotTotalKnown(amounts) ? ''
          : amounts.unreadable == null
            ? '현물 잔고 목록을 읽지 못해 총 평가액을 내지 않았습니다'
            : `수량을 못 읽은 자산이 ${amounts.unreadable}건 있어 총 평가액을 내지 않았습니다`;

        const raw = await bn.getSpotTrades(conn.api_key || '', secret, symbol, 500, conn.is_testnet === true);
        // computeCostBasis는 시간 오름차순을 가정한다. 순서가 뒤집히면
        // 평균 원가가 틀린다 — 그 정렬을 **여기서 다시 쓰지 않는다.**
        // `wallets.readSpotTrades` 가 정본이고, 시각·수량·가격·방향을
        // 하나라도 못 읽으면 체결을 돌려주지 않는다. 예전 이 자리는
        // 시각을 `Number(…)` 로 읽고 0 으로 접어서 **시각을 못 읽은
        // 체결이 가장 오래된 것**이 됐고, 방향을 참·거짓으로 접어서
        // **칸이 없는 줄을 매도로 단정**했다. 그 두 식은 이 파일에
        // 남아 있지 않다 — `wallets.test.ts` 의 배선 시험이 센다.
        const read = readSpotTrades(raw, base);
        tradesUnreadable = read.unreadable;
        avgPriceUnknownReason = read.reason;
        avgPrice = spotTradesKnown(read) ? computeCostBasis(read.trades).avgPrice : null;
        avgPriceUnknown = !spotTradesKnown(read);
      }
    } catch {
      // 조회가 통째로 실패했다. 0/null 로 두면 "보유 없음" 과 같아진다.
      heldQty = null;
      avgPriceUnknown = true;
      holdingsReadable = false;
      if (!heldUnknownReason) heldUnknownReason = '현물 잔고를 조회하지 못했습니다 — 보유 0 이라는 뜻이 아닙니다';
    }
  }

  // ── 이 전략이 마지막으로 산 시각 ──
  // 적립식·이동평균 적립이 주기를 지키려면 필요하다.
  const lastBuyAt = new Map<string, number>();
  /**
   * 마지막 매수 시각을 **못 읽은** 전략. `lastBuyAt` 에 없는 것과 다르다 —
   * 없는 것은 "산 적 없다", 여기 있는 것은 "모른다"다.
   */
  const lastBuyUnknown = new Set<string>();
  /** 매수 장부 자체를 못 읽었다. 그러면 **모든** 전략이 주기를 모른다 */
  let ledgerUnreadable = false;
  try {
    const { data, error } = await sb.from('live_orders')
      // strategy_id 컬럼은 아직 없다. strategyOf가 signal_id 표식으로
      // 읽으므로 여기서는 요청하지 않는다 (요청하면 조회 자체가 실패한다).
      .select('signal_id, created_at, side, symbol')
      .eq('user_id', uid).eq('symbol', symbol).eq('side', 'BUY')
      .in('status', [...HOLDING_EVIDENCE_STATUSES])
      .order('created_at', { ascending: false }).limit(200);
    // 조회 실패를 빈 목록으로 접지 않는다. 예전에는 `error` 를 받지도
    // 않아서 **조회가 실패한 날 적립 전략이 주기를 무시하고 또 샀다**
    // (실측: 어제 샀는데 "7일 주기 적립 매수" BUY).
    if (error || !Array.isArray(data)) {
      ledgerUnreadable = true;
    } else {
      for (const r of data) {
        const s = strategyOf(r);
        // 주인을 모르는 줄은 어느 전략에도 귀속시키지 않는다
        if (!s || lastBuyAt.has(s) || lastBuyUnknown.has(s)) continue;
        // 목록은 최신순이다. 그 전략의 **가장 최근 줄**의 시각을 못 읽으면
        // 더 옛 줄로 대신하지 않는다 — 더 옛 줄을 쓰면 "오래 전에 샀다"가
        // 되어 주기가 지난 것처럼 보인다.
        const ms = orderTimeMsOrNull(r?.created_at);
        if (ms == null) { lastBuyUnknown.add(s); continue; }
        lastBuyAt.set(s, ms);
      }
      // 최신 200건까지만 읽는다. 상한에 닿은 목록에서 보이지 않는
      // 전략은 그 뒤에 매수가 있을 수 있어 "산 적 없음"으로 확정하지 않는다.
      // 보이는 최신 매수는 그대로 믿고, 확인된 빈 목록의 첫 매수도 유지한다.
      if (data.length >= 200) {
        for (const id of SPOT_STRATEGY_IDS) {
          if (!lastBuyAt.has(id)) lastBuyUnknown.add(id);
        }
      }
    }
  } catch { ledgerUnreadable = true; }

  const ids = only && SPOT_STRATEGY_IDS.includes(only) ? [only] : SPOT_STRATEGY_IDS;
  const now = Date.now();

  const results = ids.map(id => {
    const ctx: SpotContext = {
      symbol, price, closes,
      heldQty, avgPrice, portfolioValueUsd,
      // 체결 목록을 못 읽은 것을 "체결 없음"으로 적지 않는다.
      avgPriceUnknown,
      budgetUsd,
      // 사용액은 전략별 예산 장부가 생기기 전까지 0으로 둔다.
      // 0이라고 해서 예산이 무제한이 되지는 않는다 — budgetUsd가 상한이다.
      usedUsd: 0,
      now,
      lastBuyAt: lastBuyAt.get(id) ?? null,
      lastBuyUnknown: ledgerUnreadable || lastBuyUnknown.has(id),
    };
    const r = decideSpot(id, ctx, {});
    return {
      id, label: SPOT_STRATEGY_LABEL[id],
      action: r.intent.action,
      quoteUsd: r.intent.quoteUsd ?? null,
      qty: r.intent.qty ?? null,
      reason: r.intent.reason,
      clamped: r.clamped,
      note: r.note ?? null,
    };
  });

  return NextResponse.json({
    ok: true,
    marketType: 'SPOT',
    symbol,
    price,
    heldQty: holdingsReadable ? heldQty : null,   // 정본과 같은 값이다 (못 읽으면 양쪽 다 null)
    heldUnknownReason,
    portfolioUnknownReason,
    avgPrice,
    tradesUnreadable,
    avgPriceUnknownReason: avgPriceUnknownReason || null,
    /** 매수 장부를 못 읽은 이유. **0건과 구분해서** 적는다 */
    lastBuyUnknownReason: ledgerUnreadable
      ? '매수 장부를 읽지 못해 적립 주기를 판단하지 않았습니다'
      : (lastBuyUnknown.size > 0
        ? `마지막 매수 시각을 읽지 못한 전략이 ${lastBuyUnknown.size}건 있습니다`
        : null),
    holdingsReadable,
    portfolioValueUsd,
    results,
    // 이 라우트는 판단만 한다는 사실을 응답에도 남긴다
    note: '평가 결과입니다. 주문은 나가지 않았습니다 — 실행은 현물 주문 화면에서 하세요.',
  }, { headers: { 'Cache-Control': 'no-store' } });
}
