// /api/fmp/quote — Financial Modeling Prep quote (server-side, key safe)
import { NextRequest, NextResponse } from 'next/server';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';
export const dynamic = 'force-dynamic';

const FMP_BASE = 'https://financialmodelingprep.com/api/v3';

// 티커가 될 수 없는 글자(? # / 공백 ..)를 바깥 요청에 붙이지 않는다.
// 이 라우트는 symbol 을 **경로 자리**에 끼워 넣으므로, ? 하나만 섞여도
// 질의 시작점이 앞으로 당겨져 호출자가 보낸 값이 apikey 앞에 놓인다.
// 미국 티커는 BRK.B / BRK-B 처럼 점·하이픈까지만 쓴다(크립토용
// [A-Z0-9]{2,20} 정본은 이 둘을 거부하므로 여기서 재사용하지 않는다).
const US_TICKER_SHAPE = /^[A-Z0-9.-]{1,12}$/;

const MOCK: Record<string, { price: number; change: number; changesPercentage: number; name: string }> = {
  AAPL: { price: 192.5, change: 1.2,  changesPercentage: 0.63,  name: 'Apple Inc.' },
  NVDA: { price: 875.2, change: 28.4, changesPercentage: 3.36,  name: 'NVIDIA Corp.' },
  AMD:  { price: 156.4, change: 3.2,  changesPercentage: 2.09,  name: 'Advanced Micro Devices' },
  PLTR: { price: 24.8,  change: 0.4,  changesPercentage: 1.64,  name: 'Palantir Technologies' },
  COIN: { price: 215.3, change: 8.5,  changesPercentage: 4.11,  name: 'Coinbase Global' },
  SMCI: { price: 38.5,  change: -0.5, changesPercentage: -1.28, name: 'Super Micro Computer' },
  TSLA: { price: 187.2, change: -2.8, changesPercentage: -1.47, name: 'Tesla Inc.' },
  MSFT: { price: 421.8, change: 4.6,  changesPercentage: 1.10,  name: 'Microsoft Corp.' },
  GOOGL:{ price: 175.3, change: 1.5,  changesPercentage: 0.86,  name: 'Alphabet Inc.' },
  META: { price: 512.4, change: 11.5, changesPercentage: 2.30,  name: 'Meta Platforms' },
};

// **못 받은 시세를 지어내지 않는다.** 예전에는 세 자리에서 지어냈다:
//   · 공급원이 price 칸 없이 답하면 `q.price ?? 0` → source:'live' · 0원 · ok:true
//   · 키가 있는데 호출이 실패하면 catch 가 위 예시 표를 ok:true 로 돌려줬다
//     (AAPL 192.5 같은 고정 숫자가 「조회 실패」 대신 시세 자리에 앉았다)
//   · 키가 없을 때 예시 표에 없는 종목은 0원 · ok:true
// 0원은 「상장폐지」로, 0 등락은 「변동 없음」으로 읽힌다. 확인하지 못한 것은
// 실패로 답하고, 부가 칸은 null 로 둔다. 숫자 판정은 정본 하나
// (`positionAmountOrNull` — `Number('')`·`Number(null)` 이 0 인 함정을 막는다).
function unreadable(symbol: string, status: number, code: string, message: string) {
  return NextResponse.json(
    { ok: false, code, symbol, message },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const symbol = (searchParams.get('symbol') || 'AAPL').toUpperCase().trim();

  // 모양이 틀린 것은 시세가 0인 종목이 아니라 **조회하지 못한 것**이다.
  // 지어낸 0원 시세를 돌려주지 않고 거절한다.
  // encodeURIComponent는 점을 남긴다. URL이 정규화하는 경로 구간은 티커가 아니다.
  if (!US_TICKER_SHAPE.test(symbol) || symbol === '.' || symbol === '..') {
    return NextResponse.json(
      {
        ok: false,
        code: 'BAD_SYMBOL',
        symbol,
        message: '티커로 읽을 수 없는 종목 기호입니다 — 영문·숫자·점·하이픈 12자까지만 조회합니다.',
      },
      { status: 400 },
    );
  }

  const key = process.env.FMP_API_KEY || '';

  if (!key) {
    const m = Object.prototype.hasOwnProperty.call(MOCK, symbol) ? MOCK[symbol] : null;
    if (!m) {
      return unreadable(symbol, 404, 'NO_DEMO_QUOTE',
        '시세 공급원이 연결되지 않았고 이 종목의 예시 시세도 없습니다 — 시세가 0원이라는 뜻이 아닙니다');
    }
    return NextResponse.json({
      ok: true, source: 'mock', symbol,
      data: [{ symbol, name: m.name, price: m.price, change: m.change,
        changesPercentage: m.changesPercentage, image: null }],
    });
  }

  let quote: unknown = null;
  let profile: unknown = null;
  try {
    const [qRes, pRes] = await Promise.all([
      fetch(`${FMP_BASE}/quote/${encodeURIComponent(symbol)}?apikey=${key}`, { signal: AbortSignal.timeout(5000) }),
      fetch(`${FMP_BASE}/profile/${encodeURIComponent(symbol)}?apikey=${key}`,{ signal: AbortSignal.timeout(5000) }),
    ]);
    quote   = qRes.ok ? await qRes.json() : null;
    profile = pRes.ok ? await pRes.json() : null;
  } catch (e) {
    // 원문 오류만 남긴다. 예시 표로 **대신 채우지 않는다.**
    console.error('[fmp/quote]', String((e as any)?.name ?? 'error'));
    quote = null;
  }
  const q: any = Array.isArray(quote)   ? quote[0]   : null;
  const p: any = Array.isArray(profile) ? profile[0] : null;

  const price = positionAmountOrNull(q?.price);
  if (!q || price == null || !(price > 0)) {
    return unreadable(symbol, 502, 'QUOTE_UNREADABLE',
      '시세를 받지 못했습니다 — 시세가 0원이라는 뜻이 아닙니다');
  }
  return NextResponse.json({
    ok: true, source: 'live', symbol,
    data: [{
      symbol:            typeof q.symbol === 'string' && q.symbol ? q.symbol : symbol,
      name:              q.name              ?? p?.companyName ?? symbol,
      price,
      // 못 받은 칸은 null — 0 은 「변동 없음」·「거래 없음」이라는 다른 사실이다.
      change:            positionAmountOrNull(q.change),
      changesPercentage: positionAmountOrNull(q.changesPercentage),
      dayHigh:           positionAmountOrNull(q.dayHigh),
      dayLow:            positionAmountOrNull(q.dayLow),
      volume:            positionAmountOrNull(q.volume),
      image:             p?.image            ?? null,
      sector:            p?.sector           ?? null,
    }],
  }, { headers: { 'Cache-Control': 'no-store' } });
}
