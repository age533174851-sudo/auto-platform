// /api/binance/spot/trades
//
// 현물 체결 내역 + 그 종목의 평균 매수가·미실현 손익.
//
// 평균 매수가를 여기서 계산하는 이유
// ──────────────────────────────────
// 거래소는 현물 평균 매수가를 주지 않는다. 체결 내역에서 직접 구해야 한다.
// 화면마다 각자 계산하면 화면마다 다른 수익률이 나온다 — 한 곳에서 낸다.
//
// 계산은 **이동평균 원가**다. 매수하면 원가에 섞고, 매도하면 수량만 줄이고
// 단가는 유지한다(그때 실현손익이 확정된다). 수수료는 받은 그대로 뺀다.
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/server';
// 평균 매수가 계산은 순수 함수라 lib에 둔다. 라우트 파일은 정해진 이름만
// export할 수 있고, 무엇보다 이 계산에는 테스트가 필요하다.
import { computeCostBasis } from '@/lib/markets/costBasis';
import { readSpotPairMetadata } from '@/lib/exchanges/binanceSpotPair';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const decimal=(v:unknown):number=>{
  if(typeof v!=='number'&&!(typeof v==='string'&&/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim())))return NaN;
  const n=Number(v);return Number.isFinite(n)?n:NaN;
};

export async function GET(req: NextRequest) {
  const uid = await resolveUserId(
    req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ error: 'auth_required' }, { status: 401 });

  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });

  const connectionId = req.nextUrl.searchParams.get('connectionId');
  const symbol = req.nextUrl.searchParams.get('symbol');
  if (!connectionId) return NextResponse.json({ error: 'missing_connectionId' }, { status: 400 });
  // 거래소가 전체 체결을 주지 않는다. symbol 없이 빈 배열을 돌려주면
  // "거래 내역이 없다"로 읽히므로 명시적으로 요구한다.
  if (!symbol) {
    return NextResponse.json(
      { error: 'missing_symbol', message: '현물 체결 내역은 종목을 지정해야 조회됩니다' },
      { status: 400 });
  }

  const { data: conn } = await (sb.from('exchange_connections') as any)
    .select('id, exchange_id, api_key, api_secret_enc, encrypted_secret, has_withdrawal, is_testnet')
    .eq('id', connectionId).eq('user_id', uid).maybeSingle();

  if (!conn) return NextResponse.json({ error: 'connection_not_found' }, { status: 404 });
  if (String(conn.exchange_id).toLowerCase() !== 'binance') {
    return NextResponse.json({ error: 'not_binance' }, { status: 400 });
  }
  if (conn.has_withdrawal === true) {
    return NextResponse.json({ error: 'withdrawal_key_blocked' }, { status: 403 });
  }

  try {
    const { decryptSecret } = await import('@/lib/exchanges/crypto');
    const { getSpotTrades } = await import('@/lib/exchanges/binance');
    const secret = decryptSecret(conn.api_secret_enc || conn.encrypted_secret || '');
    const sym = symbol.toUpperCase().replace('/', '');
    const pair=await readSpotPairMetadata(sym,conn.is_testnet===true);
    if(!pair)return NextResponse.json({ok:false,error:'pair_metadata_unavailable',message:'거래소 페어 통화를 확인하지 못했습니다'}, {status:502});
    const {baseAsset,quoteAsset}=pair;

    const raw = await getSpotTrades(conn.api_key || '', secret, sym, 500, conn.is_testnet === true);
    const trades = raw
      .map((t: any) => ({
        id: t.id, orderId: t.orderId, time: Number(t.time),
        isBuyer: !!t.isBuyer,
        qty: typeof t.isBuyer==='boolean'?decimal(t.qty):NaN, price: decimal(t.price),
        quoteQty: Number(t.quoteQty),
        commission: decimal(t.commission), commissionAsset: typeof t.commissionAsset==='string'?t.commissionAsset.trim().toUpperCase():'',
        baseAsset,quoteAsset,
      }))
      .sort((a, b) => a.time - b.time);

    return NextResponse.json({
      ok: true, marketType: 'SPOT', symbol: sym,
      costBasis: computeCostBasis(trades),
      pair,
      history:{complete:false,limit:500,returned:trades.length},
      // 화면에는 최신이 위에 오는 게 자연스럽다
      trades: [...trades].reverse().slice(0, 200),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, error: 'query_failed', message: e?.message || '현물 체결 조회 실패' },
      { status: 502 });
  }
}
