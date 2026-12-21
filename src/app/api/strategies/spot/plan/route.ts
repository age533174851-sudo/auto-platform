// /api/strategies/spot/plan
//
// 현물 주문 계획을 만든다. **여기서도 주문은 내지 않는다.**
//
// 계획과 실행을 나누는 이유
// ─────────────────────────
// 실행은 /api/binance/spot/order 하나만 한다. 그 라우트에 현물 검사가
// 모여 있다 — 공매도 차단, 보유 확인, 레버리지 필드 거부, 수량 정밀도.
// 계획 라우트가 자기 실행 경로를 가지면 그 검사를 두 벌 관리하게 되고,
// 언젠가 한쪽만 고쳐진다.
//
// 그래서 여기서는 "이런 주문들을 이렇게 내면 된다"까지만 만들고,
// 호출자가 그 목록을 하나씩 기존 주문 라우트로 보낸다.
import { NextRequest, NextResponse } from 'next/server';
import { readSpotHeld, readSpotTrades, spotTradesKnown } from '@/lib/markets/wallets';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/server';
import {
  planSplit, planBracket, summarizeGuards,
  startTrailing, type PlanResult,
} from '@/lib/strategies/spotOrderPlan';
import { computeCostBasis } from '@/lib/markets/costBasis';
import { bodyNumber } from '@/lib/markets/bodyNumber';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * 현물 최소 주문 금액(NOTIONAL). 모르면 null — 그 검사만 빠진다.
 *
 * 여기에 조회를 새로 쓰지 않는다
 * ─────────────────────────────
 * 예전에는 이 파일이 `https://api.binance.com/api/v3/exchangeInfo`를 직접
 * 불렀다. `getSpotSymbolFilters`와 **같은 응답을 두 번째로 해석하는 코드**
 * 였고, 그래서 한쪽만 고쳐지는 전형적인 모양이었다.
 *
 * 실제로 갈려 있었다: 그 호출에는 **testnet 인자가 없었다.** 테스트넷
 * 연결로 분할 계획을 만들면 실전 최소 금액으로 판정했다 — 확인한 적 없는
 * 것을 확인했다고 적는 셈이다.
 */
async function fetchMinNotional(symbol: string, testnet: boolean): Promise<number | null> {
  try {
    const { getSpotSymbolFilters } = await import('@/lib/exchanges/binance');
    const f = await getSpotSymbolFilters(symbol, testnet);
    // 못 읽은 칸은 null이다. 여기서 값을 지어내지 않는다.
    return f?.minNotional ?? null;
  } catch { return null; }
}

export async function POST(req: NextRequest) {
  let body: any;
  try { body = await req.json(); }
  catch { return NextResponse.json({ error: 'invalid_json' }, { status: 400 }); }

  const uid = await resolveUserId(
    req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ error: 'auth_required' }, { status: 401 });

  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });

  const symbol = String(body.symbol || '').toUpperCase().replace('/', '');
  if (!symbol) return NextResponse.json({ error: 'missing_symbol' }, { status: 400 });

  const kind = String(body.kind || '');
  const connectionId = body.connectionId ? String(body.connectionId) : null;

  // ── 보유·평균가 ──
  // 매도 계획과 TP/SL은 이 값 없이는 만들 수 없다. 0으로 채우면
  // "팔 수 있다"고 계획했다가 거래소에서 거부된다.
  let heldQty: number | null = null;
  let avgPrice: number | null = null;
  /** 못 읽은 체결 줄 수. **목록을 못 읽었으면 `null`**(0 이 아니다) */
  let tradesUnreadable: number | null = null;
  let tradesUnknownReason = '';
  // **어느 거래소의 규격을 읽을지 정한다.** 연결이 없으면 실전이다 —
  // 테스트넷 연결이 있을 때만 테스트넷 규격으로 판정한다.
  let specTestnet = false;

  if (connectionId) {
    try {
      const { data: conn } = await (sb.from('exchange_connections') as any)
        .select('api_key, api_secret_enc, encrypted_secret, has_withdrawal, is_testnet')
        .eq('id', connectionId).eq('user_id', uid).maybeSingle();
      specTestnet = conn?.is_testnet === true;
      if (conn && !conn.has_withdrawal) {
        const { decryptSecret } = await import('@/lib/exchanges/crypto');
        const bn = await import('@/lib/exchanges/binance');
        const secret = decryptSecret(conn.api_secret_enc || conn.encrypted_secret || '');
        const base = symbol.replace(/USDT$|BUSD$|USDC$/, '');

        const balances = await bn.getBalancesBinance(conn.api_key || '', secret, conn.is_testnet === true);
        // 미체결에 묶인 물량은 팔 수 없다. free만 센다.
        // 같은 판정을 복제하지 않는다 — `wallets.readSpotHeld` 가 정본이다.
        // 이 경로는 **팔 수 있는 수량만** 센다(잠긴 수량은 팔 수 없다).
        // 못 읽으면 `null` 이고, 아래 `heldQty == null` 분기가 그것을 막는다.
        heldQty = readSpotHeld(balances, base, { freeOnly: true }).qty;

        const raw = await bn.getSpotTrades(conn.api_key || '', secret, symbol, 500, conn.is_testnet === true);
        // 체결을 하나라도 못 읽으면 **평균가를 내지 않는다.** 판정은
        // `wallets.readSpotTrades` 가 정본이다 — 네 호출부가 각자
        // 시각을 `Number(…)` 로 읽고 0 으로 접어서, 시각을 못 읽은
        // 체결이 가장 오래된 것이 되고 있었다(`computeCostBasis` 는
        // 시간 오름차순을 계약으로 적어 뒀다).
        const read = readSpotTrades(raw, base);
        tradesUnreadable = read.unreadable;
        tradesUnknownReason = read.reason;
        avgPrice = spotTradesKnown(read) ? computeCostBasis(read.trades).avgPrice : null;
      }
    } catch { /* 못 읽으면 null로 남는다 — 아래 계획 함수가 거부한다 */ }
  }

  // ── 본문의 수는 **한 곳에서** 읽는다 ──
  //
  // 예전에는 분기마다 `Number(body.x)` 였다. `Number()` 는 수가 아닌 것도
  // 수로 만들어서, 보내지 않은 가격이 계획에 들어갔다 (실행으로 확인):
  // `{fromPrice:true}` → 가격 1 · `{fromPrice:'0x64'}` → 100 ·
  // `{fromPrice:[100]}` → 100. 익절은 거부되긴 했지만 "익절가(1)가 평균
  // 매수가 이하"라는 **거짓 사유**가 붙었다.
  //
  // 값이 **왔는데 수로 못 읽히면** 여기서 막고 어느 칸인지 적는다.
  // 아예 안 온 칸은 막지 않는다 — 그것은 계획 함수가 자기 사유로 거부한다.
  const NUMERIC_FIELDS: Record<string, readonly string[]> = {
    split:    ['total', 'tranches', 'fromPrice', 'toPrice'],
    bracket:  ['takeProfit', 'stopLoss', 'coverPct'],
    trailing: ['entryPrice', 'trailPct'],
  };
  const nums: Record<string, number | null> = {};
  const unreadable: string[] = [];
  for (const key of NUMERIC_FIELDS[kind] ?? []) {
    const raw = body?.[key];
    if (raw == null) { nums[key] = null; continue; }
    const n = bodyNumber(raw);
    if (n == null) unreadable.push(key);
    else nums[key] = n;
  }
  if (unreadable.length > 0) {
    return NextResponse.json({
      error: 'unreadable_number',
      fields: unreadable,
      message: `${unreadable.join(', ')} 에 수가 아닌 값이 왔습니다 — `
             + '수로 읽지 못한 값으로 가격·수량을 만들지 않습니다',
    }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }

  const minNotional = await fetchMinNotional(symbol, specTestnet);

  let plan: PlanResult;
  let extra: Record<string, any> = {};

  switch (kind) {
    case 'split': {
      plan = planSplit({
        side: String(body.side).toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
        total: nums.total ?? NaN,
        tranches: nums.tranches ?? NaN,
        fromPrice: nums.fromPrice ?? NaN,
        toPrice: nums.toPrice ?? NaN,
        minNotionalUsd: minNotional ?? undefined,
        heldQty: heldQty ?? undefined,
      });
      break;
    }
    case 'bracket': {
      if (heldQty == null || avgPrice == null) {
        plan = {
          ok: false, orders: [],
          warnings: ['보유 수량이나 평균 매수가를 확인하지 못해 익절·손절을 계획할 수 없습니다',
            ...(tradesUnknownReason ? [tradesUnknownReason] : [])],
        };
        break;
      }
      plan = planBracket({
        heldQty, avgPrice,
        takeProfit: nums.takeProfit,
        stopLoss: nums.stopLoss,
        coverPct: nums.coverPct ?? undefined,
      });
      break;
    }
    case 'trailing': {
      // 트레일링은 주문을 만들지 않는다. 시작 상태만 돌려주고, 이후는
      // 서버가 가격을 보며 갱신한다 — 그래서 앱 보호다.
      const entry = nums.entryPrice ?? NaN;
      const pct = nums.trailPct ?? NaN;
      if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(pct) || pct <= 0 || pct >= 100) {
        plan = { ok: false, orders: [], warnings: ['시작가 또는 트레일링 비율이 유효하지 않습니다'] };
        break;
      }
      const state = startTrailing(entry, pct);
      extra = { trailing: state };
      plan = {
        ok: true, orders: [],
        warnings: [
          '트레일링 스톱은 거래소에 올라가지 않습니다. 서버가 가격을 보며 손절선을 옮기므로, ' +
          '서버가 멈추면 이 보호는 동작하지 않습니다.',
        ],
      };
      break;
    }
    default:
      return NextResponse.json(
        { error: 'unknown_kind', message: "kind는 'split' | 'bracket' | 'trailing' 중 하나여야 합니다" },
        { status: 400 });
  }

  const guards = summarizeGuards(
    plan.orders.length > 0 ? plan.orders : (kind === 'trailing' ? [{ guardedBy: 'APP' as const }] : []));

  return NextResponse.json({
    ok: plan.ok,
    marketType: 'SPOT',
    symbol, kind,
    heldQty, avgPrice, minNotional,
    tradesUnreadable,
    tradesUnknownReason: tradesUnknownReason || null,
    orders: plan.orders,
    warnings: plan.warnings,
    guards,
    ...extra,
    // 실행 경로를 응답에 박아 둔다. 호출자가 다른 경로를 만들지 않게.
    executeVia: '/api/binance/spot/order',
    note: '계획입니다. 주문은 나가지 않았습니다.',
  }, { headers: { 'Cache-Control': 'no-store' } });
}
