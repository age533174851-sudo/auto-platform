// /api/fmp/quote — Financial Modeling Prep quote (server-side, key safe)
import { NextRequest, NextResponse } from 'next/server';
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
    const m = MOCK[symbol] ?? { price: 0, change: 0, changesPercentage: 0, name: symbol };
    return NextResponse.json({
      ok: true, source: 'mock', symbol,
      data: [{ symbol, name: m.name, price: m.price, change: m.change,
        changesPercentage: m.changesPercentage, image: null }],
    });
  }

  try {
    const [qRes, pRes] = await Promise.all([
      fetch(`${FMP_BASE}/quote/${encodeURIComponent(symbol)}?apikey=${key}`, { signal: AbortSignal.timeout(5000) }),
      fetch(`${FMP_BASE}/profile/${encodeURIComponent(symbol)}?apikey=${key}`,{ signal: AbortSignal.timeout(5000) }),
    ]);
    const quote   = qRes.ok ? await qRes.json() : null;
    const profile = pRes.ok ? await pRes.json() : null;
    const q = Array.isArray(quote)   ? quote[0]   : null;
    const p = Array.isArray(profile) ? profile[0] : null;

    if (!q) throw new Error('No quote');
    return NextResponse.json({
      ok: true, source: 'live', symbol,
      data: [{
        symbol:            q.symbol            ?? symbol,
        name:              q.name              ?? p?.companyName ?? symbol,
        price:             q.price             ?? 0,
        change:            q.change            ?? 0,
        changesPercentage: q.changesPercentage ?? 0,
        dayHigh:           q.dayHigh           ?? 0,
        dayLow:            q.dayLow            ?? 0,
        volume:            q.volume            ?? 0,
        image:             p?.image            ?? null,
        sector:            p?.sector           ?? null,
      }],
    });
  } catch (e) {
    console.error('[fmp/quote]', e);
    const m = MOCK[symbol] ?? { price: 0, change: 0, changesPercentage: 0, name: symbol };
    return NextResponse.json({
      ok: true, source: 'mock', symbol,
      data: [{ symbol, name: m.name, price: m.price, change: m.change,
        changesPercentage: m.changesPercentage, image: null }],
    });
  }
}
