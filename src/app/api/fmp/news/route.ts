// /api/fmp/news — Financial Modeling Prep news
import { NextRequest, NextResponse } from 'next/server';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';
export const dynamic = 'force-dynamic';

const FMP_BASE = 'https://financialmodelingprep.com/api/v3';

const MOCK_NEWS = [
  { symbol:'BTC',  title:'비트코인, 9만 4천 달러 돌파… 기관 매수세 강세',
    site:'TRAIGO', publishedDate: new Date().toISOString(),
    text:'BTC가 신고가를 경신하며 기관 자금 유입이 가속화되고 있습니다.', url:'#', image:null },
  { symbol:'NVDA', title:'엔비디아, AI 칩 수요 폭증으로 분기 매출 사상 최대',
    site:'TRAIGO', publishedDate: new Date(Date.now()-3600_000).toISOString(),
    text:'데이터센터 매출이 전년 동기 대비 154% 증가했습니다.', url:'#', image:null },
  { symbol:'TSLA', title:'테슬라, 차세대 로보택시 공개… 자율주행 가속',
    site:'TRAIGO', publishedDate: new Date(Date.now()-7200_000).toISOString(),
    text:'완전 자율주행 차량 양산이 2026년 초로 앞당겨졌습니다.', url:'#', image:null },
];

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const symbol = searchParams.get('symbol') || '';

  // ── 조회 개수 ──
  // 쿼리로 오는 것은 **글자**다. `parseInt` 는 못 읽은 것을 `NaN` 으로,
  // 접두만 숫자인 것을 **조용히 다른 수**로 읽는다. `slice(0, NaN)` 은
  // 빈 배열이라 그대로 "뉴스 0건"이 되고, 응답은 `ok: true` 다.
  //
  // 실측(main 9ba32c72 에서 이 라우트를 직접 호출, FMP 키 없음 → mock 3건):
  //   limit=abc   → 200 ok=true 뉴스 0건   ← 조회한 적 없는 "없음"
  //   limit=true  → 같다 · limit=Infinity → 같다 · limit=-5 → 같다
  //   limit=20개  → 200 뉴스 3건           ← 접두만 읽어 20 이 됐다
  //   limit=2,0   → 200 뉴스 2건           ← 2 로 읽혔다
  //
  // 판정은 형제 라우트와 **같은 정본·같은 모양**을 쓴다 — `/api/safety` 의
  // 감사 로그 조회 개수가 이미 `positionAmountOrNull` + 정수·범위로 400 을 낸다.
  //
  // 공백 하나도 **못 읽은 것**으로 본다. 실측: 기준에서 `?limit=%20` 은
  // 200 ok=true 뉴스 0건이었다. (선례가 둘로 갈려 있다 — `/api/safety` 는
  // `trim() === ''` 를 "안 보냄"으로 보고, `/api/strategies/spot` 은 공백을
  // 못 읽음으로 막는다. **엄격한 쪽을 따른다.**)
  const rawLimit = searchParams.get('limit');
  let limit = 20;
  if (rawLimit != null && rawLimit !== '') {
    const n = positionAmountOrNull(rawLimit);
    if (n == null || !Number.isInteger(n) || n < 1 || n > 100) {
      return NextResponse.json({
        ok: false,
        error: n == null ? 'limit_unreadable' : 'limit_out_of_range',
        message: n == null
          ? `조회 개수를 수로 읽지 못했습니다 (limit=${rawLimit.slice(0, 20)}) `
            + '— 뉴스를 조회하지 않았습니다'
          : `조회 개수가 범위를 벗어났습니다 (limit=${n}, 가능 1~100) `
            + '— 뉴스를 조회하지 않았습니다',
      }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }
    limit = n;
  }
  const key = process.env.FMP_API_KEY || '';

  if (!key) {
    return NextResponse.json({ ok:true, source:'mock', data: MOCK_NEWS.slice(0, limit) });
  }

  try {
    const url = symbol
      ? `${FMP_BASE}/stock_news?tickers=${symbol}&limit=${limit}&apikey=${key}`
      : `${FMP_BASE}/stock_news?limit=${limit}&apikey=${key}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const arr = await r.json();
    const data = Array.isArray(arr) ? arr.slice(0, limit) : [];
    if (data.length === 0) throw new Error('Empty');
    return NextResponse.json({ ok:true, source:'live', data });
  } catch (e) {
    console.error('[fmp/news]', e);
    return NextResponse.json({ ok:true, source:'mock', data: MOCK_NEWS.slice(0, limit) });
  }
}
