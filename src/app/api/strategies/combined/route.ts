// /api/strategies/combined
//
// 현물+선물 결합 전략을 평가한다. **주문은 내지 않는다.**
//
// 실행을 여기서 하지 않는 이유는 다른 전략 라우트와 같다 — 주문 경로는
// 시장마다 하나여야 한다. 결합 전략은 오히려 그게 더 중요하다: 다리가
// 두 시장에 걸쳐 있으니 각 시장의 검사(현물 공매도 차단, 선물 ISOLATED
// 강제)를 그 시장의 경로가 하게 해야 한다.
//
// 대신 여기서는 **순서와 실패 시 상태**를 정해 준다. 그게 결합 전략에서
// 가장 중요한 정보다.
import { NextRequest, NextResponse } from 'next/server';
import { readSpotHeld, readSpotTrades, spotTradesKnown } from '@/lib/markets/wallets';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/server';
import {
  planCombined, checkHedgeHealth, estimateFundingCost,
  readSymbolPositions, hedgeIntentOf,
  COMBINED_IDS, COMBINED_LABEL,
  type CombinedStrategyId, type CombinedContext,
} from '@/lib/strategies/combined';
import { computeCostBasis, unrealizedPnl } from '@/lib/markets/costBasis';
import { rsiLast } from '@/lib/strategies/spotStrategies';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function fetchJson(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

export async function GET(req: NextRequest) {
  const uid = await resolveUserId(
    req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ error: 'auth_required' }, { status: 401 });

  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });

  // 생략한 설정에만 기존 기본값을 쓴다. 명시한 값을 못 읽었는데 0/2/30으로
  // 바꾸면 다른 의도로 헤지를 '유지'라고 적거나 다른 계획을 만들게 된다.
  // 수치 판정은 포지션과 같은 정본을 재사용하며 범위·배율 정책은 바꾸지 않는다.
  const defaults = { exposure: 0, leverage: 2, holdDays: 30 } as const;
  const queryNumbers: Record<keyof typeof defaults, number> = { ...defaults };
  const unreadable: string[] = [];
  for (const key of Object.keys(defaults) as Array<keyof typeof defaults>) {
    const raw = req.nextUrl.searchParams.get(key);
    if (raw == null) continue;
    const value = positionAmountOrNull(raw);
    if (value == null) unreadable.push(key);
    else queryNumbers[key] = value;
  }
  if (unreadable.length) {
    return NextResponse.json({
      error: 'invalid_query_number', fields: unreadable,
      message: '명시한 숫자 입력을 읽지 못했습니다 — 기본값으로 대신 평가하지 않습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  const symbol = String(req.nextUrl.searchParams.get('symbol') || 'BTCUSDT')
    .toUpperCase().replace('/', '');
  const connectionId = req.nextUrl.searchParams.get('connectionId');
  const base = symbol.replace(/USDT$|BUSD$|USDC$/, '');

  // ── 시세·지표 ──
  const [priceJson, klines, premium] = await Promise.all([
    fetchJson(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`),
    fetchJson(`https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1d&limit=60`),
    fetchJson(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`),
  ]);

  const price = priceJson ? parseFloat(priceJson.price) : null;
  const closes = Array.isArray(klines)
    ? klines.map((k: any) => parseFloat(k?.[4])).filter((v: number) => Number.isFinite(v))
    : [];
  const fundingRaw = premium ? parseFloat(premium.lastFundingRate) : NaN;
  const fundingPct = Number.isFinite(fundingRaw) ? fundingRaw * 100 : null;
  const overheatScore = closes.length ? rsiLast(closes, 14) : null;

  // ── 포지션 ──
  // 한쪽이라도 못 읽으면 null로 둔다. 0으로 채우면 "현물 없음 → 헤지 불필요"나
  // "선물 없음 → 전량 숏"처럼 정반대 계획이 나온다.
  let spotQty: number | null = null;
  let spotAvgPrice: number | null = null;
  /** 못 읽은 체결 줄 수. **목록을 못 읽었으면 `null`**(0 이 아니다) */
  let spotTradesUnreadable: number | null = null;
  let spotAvgPriceUnknownReason = '';
  /**
   * 현물 평가손익. **평균가나 현재가를 모르면 null이다.**
   *
   * `costBasis.unrealizedPnl` 을 여기서 처음 부른다. 그 함수는 이미
   * fail-closed 로 쓰여 있었는데 **아무도 부르지 않았다** — 이 저장소가
   * 세는 고장 ① "만들어 놓고 배선을 안 함" 이다. `check-wiring.mjs` 가
   * 그것을 잡았다(그 전까지는 이 파일에 우연히 `p.unrealizedPnl` 이라는
   * 글자가 있어서 살아 있는 것으로 보였다).
   */
  let spotPnl: { pnl: number; pct: number } | null = null;
  let futuresQty: number | null = null;
  let futuresPnlUsd: number | null = null;
  let futuresMarginUsd: number | null = null;
  /** 선물 포지션을 왜 못 읽었는지. 읽었으면 null — 화면이 0으로 오해하지 않게 */
  let futuresUnreadableReason: string | null = null;

  if (connectionId) {
    const { data: conn } = await (sb.from('exchange_connections') as any)
      .select('api_key, api_secret_enc, encrypted_secret, has_withdrawal, is_testnet')
      .eq('id', connectionId).eq('user_id', uid).maybeSingle();

    if (conn && !conn.has_withdrawal) {
      const { decryptSecret } = await import('@/lib/exchanges/crypto');
      const secret = decryptSecret(conn.api_secret_enc || conn.encrypted_secret || '');
      const apiKey = conn.api_key || '';
      const testnet = conn.is_testnet === true;

      try {
        const bn = await import('@/lib/exchanges/binance');
        const balances = await bn.getBalancesBinance(apiKey, secret, testnet);
        // 같은 판정을 복제하지 않는다 — `wallets.readSpotHeld` 가 정본이다.
        // 못 읽으면 `null` 이고, 아래 `positionsReadable` 이 그것을 본다.
        spotQty = readSpotHeld(balances, base).qty;

        const raw = await bn.getSpotTrades(apiKey, secret, symbol, 500, testnet);
        // **정렬·칸 판정도 여기서 새로 적지 않는다.** `wallets.readSpotTrades`
        // 가 정본이다 — 하나라도 못 읽으면 체결을 돌려주지 않으므로, 일부로
        // 낸 평균 원가가 전체 평균 원가로 적히지 않는다.
        const read = readSpotTrades(raw, base);
        spotTradesUnreadable = read.unreadable;
        spotAvgPriceUnknownReason = read.reason;
        if (spotTradesKnown(read)) {
          const basis = computeCostBasis(read.trades);
          spotAvgPrice = basis.avgPrice;
          // **평가손익 판정을 여기서 새로 적지 않는다.** 정본이 이미 있고,
          // 평균가나 현재가를 모르면 null을 돌려준다.
          spotPnl = unrealizedPnl(basis, price);
        }
      } catch { /* null 유지 */ }

      try {
        const bf = await import('@/lib/exchanges/binanceFutures');
        const pos: any = await bf.getFuturesPositions(apiKey, secret, testnet);
        // **판정을 여기서 새로 적지 않는다.** 예전 두 줄은 수량·손익을
        // 숫자 변환 뒤 0 으로 떨어뜨렸다 — 못 읽은 줄이 0 이 되어 위
        // 머리말이 경고한 "선물 없음 → 전량 숏" 이 그대로 나왔다.
        // 실측(2026-12-05): 완전 헤지 상태에서 `amount` 만 못 읽게 두면
        // `INTACT "헤지가 유지되고 있습니다"` 가 나왔다.
        // 사유는 `readSymbolPositions` 가 문장으로 준다.
        const fr = readSymbolPositions(pos, symbol);
        futuresQty = fr.qty;
        futuresPnlUsd = fr.pnlUsd;
        futuresUnreadableReason = fr.reason || null;
        const bal: any = await bf.getFuturesBalance(apiKey, secret, testnet);
        if (bal?.success) {
          const v = Number(bal.available ?? bal.availableBalance);
          futuresMarginUsd = Number.isFinite(v) ? v : null;
        }
      } catch { /* null 유지 */ }
    }
  }

  const ctx: CombinedContext = {
    symbol, price, spotQty, futuresQty, futuresPnlUsd,
    spotAvgPrice, fundingPct, overheatScore, futuresMarginUsd,
  };

  const only = req.nextUrl.searchParams.get('strategy') as CombinedStrategyId | null;
  const ids = only && COMBINED_IDS.includes(only) ? [only] : COMBINED_IDS;

  const exposureRatio = queryNumbers.exposure;

  const plans = ids.map(id => {
    const p = planCombined(id, ctx, {
      targetExposureRatio: exposureRatio,
      leverage: queryNumbers.leverage,
      holdDays: queryNumbers.holdDays,
    });
    return {
      id, label: COMBINED_LABEL[id],
      ok: p.ok, reason: p.reason,
      legs: p.legs, warnings: p.warnings,
      targetNetExposure: p.targetNetExposure,
    };
  });

  // 지금 헤지가 살아 있는가 — 계획과 별개로 항상 본다.
  //
  // **의도한 순노출을 `spotQty` 로 넘기면 판정이 양방향으로 뒤집힌다.**
  // 실측(2026-12-05, 현물 1.0):
  //   완전 헤지(순 0)      → 의도 1.0 이라 `BROKEN "헤지가 깨졌습니다"`
  //   선물 다리 소멸(순 1.0) → 의도 1.0 과 같아 `INTACT "유지되고 있습니다"`
  // 즉 이 함수가 있는 이유인 "선물 다리가 사라졌습니다 — 지금 전액 노출
  // 상태입니다" 경고가 한 번도 뜰 수 없었다. 정본 시험(`combined.test.ts`)이
  // 쓰는 값은 처음부터 노출 비율 기준이다.
  const health = checkHedgeHealth(spotQty, futuresQty, hedgeIntentOf(spotQty, exposureRatio));
  const notional = spotQty != null && price != null ? Math.abs(spotQty) * price : 0;
  const funding = estimateFundingCost(fundingPct, notional, 30, 'SHORT');

  return NextResponse.json({
    ok: true,
    symbol, price,
    spotQty, spotAvgPrice, futuresQty, futuresPnlUsd, futuresMarginUsd,
    spotTradesUnreadable,
    spotAvgPriceUnknownReason: spotAvgPriceUnknownReason || null,
    /** 현물 평가손익 — 평균가·현재가 중 하나라도 모르면 null이다 */
    spotPnl,
    fundingPct, overheatScore,
    positionsReadable: spotQty != null && futuresQty != null,
    /** 선물 포지션을 못 읽은 사유 — 화면이 "포지션 없음"으로 적지 않게 */
    futuresUnreadableReason,
    netExposure: spotQty != null && futuresQty != null ? spotQty + futuresQty : null,
    hedgeHealth: health,
    fundingCost30d: funding,
    plans,
    note: '평가 결과입니다. 주문은 나가지 않았습니다 — 각 다리는 해당 시장의 주문 화면에서 실행하세요.',
  }, { headers: { 'Cache-Control': 'no-store' } });
}
