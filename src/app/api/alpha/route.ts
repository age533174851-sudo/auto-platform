import { NextRequest, NextResponse } from 'next/server';
import { getRSI, getMACD, getBollingerBands, getEMA, getSMA, getDailyCandles, getIntradayCandles } from '@/lib/providers/alphavantage';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const action   = searchParams.get('action') || 'candles';
  const symbol   = (searchParams.get('symbol') || 'AAPL').toUpperCase();
  const interval = searchParams.get('interval') || 'daily';

  // **못 읽은 기간을 지표 공급자에게 보내지 않는다.**
  //
  // 이 값은 `getRSI(symbol, period, …)` 처럼 공급자 호출에 그대로 들어가고
  // 응답에도 `period` 로 실린다. 기준 SHA `9ba32c72` 코드에 이 라우트를
  // 직접 호출해 **공급자가 실제로 받은 값**을 잰 표:
  //
  //     period       공급자가 받은 값
  //     (없음)       14
  //     'abc'        **NaN**   ← 응답에는 `period: null` 로 나갔다
  //     true         **NaN**
  //     ' '(공백)    **NaN**
  //     'Infinity'   **NaN**
  //     '0x10'       16        ← 16진수를 읽는다
  //     '1e3'        1         ← 1000 요청이 1
  //     '20개'       20        ← 접두만 읽었다
  //     '2,0'        2
  //     '-5'         -5        ← 음수 기간을 보냈다
  //
  // 형제 라우트와 **같은 정본**으로 읽는다. 상한은 새로 두지 않는다 —
  // 지금 통하는 기간을 여기서 더 막지 않고, 못 읽은 것만 막는다.
  const rawPeriod = searchParams.get('period');
  let period = 14;
  if (rawPeriod != null && rawPeriod !== '') {
    const n = positionAmountOrNull(rawPeriod);
    if (n == null || !Number.isInteger(n) || n < 1) {
      return NextResponse.json({
        ok: false,
        error: n == null ? 'period_unreadable' : 'period_out_of_range',
        message: n == null
          ? `기간을 수로 읽지 못했습니다 (period=${rawPeriod.slice(0, 20)}) — 기본값으로 대신하지 않습니다`
          : `기간은 1 이상의 정수여야 합니다 (period=${rawPeriod.slice(0, 20)})`,
      }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }
    period = n;
  }

  if (!process.env.ALPHA_VANTAGE_API_KEY || '') {
    return NextResponse.json({ error: 'ALPHA_VANTAGE_API_KEY not configured', source: 'unconfigured' }, { status: 503 });
  }

  // ── Candles ──
  if (action === 'candles') {
    const candles = interval === 'daily'
      ? await getDailyCandles(symbol)
      : await getIntradayCandles(symbol, interval);
    return NextResponse.json({ candles, symbol, interval, source: candles.length > 0 ? 'alphavantage' : 'empty' }, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
    });
  }

  // ── RSI ──
  if (action === 'rsi') {
    const data = await getRSI(symbol, period, interval === 'daily' ? 'daily' : '60min');
    return NextResponse.json({ rsi: data, symbol, period, source: data && data.length > 0 ? 'alphavantage' : 'empty' }, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
    });
  }

  // ── MACD ──
  if (action === 'macd') {
    const data = await getMACD(symbol, interval === 'daily' ? 'daily' : '60min');
    return NextResponse.json({ macd: data, symbol, source: data && data.length > 0 ? 'alphavantage' : 'empty' }, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
    });
  }

  // ── Bollinger Bands ──
  if (action === 'bbands') {
    const data = await getBollingerBands(symbol, period, interval === 'daily' ? 'daily' : '60min');
    return NextResponse.json({ bbands: data, symbol, period, source: data && data.length > 0 ? 'alphavantage' : 'empty' }, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
    });
  }

  // ── EMA ──
  if (action === 'ema') {
    const data = await getEMA(symbol, period, interval === 'daily' ? 'daily' : '60min');
    return NextResponse.json({ ema: data, symbol, period, source: data && data.length > 0 ? 'alphavantage' : 'empty' }, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
    });
  }

  // ── SMA ──
  if (action === 'sma') {
    const data = await getSMA(symbol, period, interval === 'daily' ? 'daily' : '60min');
    return NextResponse.json({ sma: data, symbol, period, source: data && data.length > 0 ? 'alphavantage' : 'empty' }, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
    });
  }

  return NextResponse.json({ error: 'Unknown action', actions: ['candles','rsi','macd','bbands','ema','sma'] }, { status: 400 });
}
