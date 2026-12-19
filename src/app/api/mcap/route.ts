import { NextRequest, NextResponse } from 'next/server';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

const KRW = 1375;

// ─── Mock data (authoritative fallback) ───────────────────────
const MOCK: Record<string, any> = {
  NVDA:  { name:'엔비디아',   nameEn:'NVIDIA',        mcapT: 3.35, px: 874,    chg: +2.14, country:'🇺🇸', cat:['글로벌','미국','기술주','AI/반도체'] },
  MSFT:  { name:'마이크로소프트', nameEn:'Microsoft',  mcapT: 3.18, px: 428,    chg: +0.63, country:'🇺🇸', cat:['글로벌','미국','기술주','AI/반도체'] },
  AAPL:  { name:'애플',       nameEn:'Apple',         mcapT: 3.10, px: 201,    chg: +0.42, country:'🇺🇸', cat:['글로벌','미국','기술주'] },
  GOOGL: { name:'알파벳',     nameEn:'Alphabet',      mcapT: 2.35, px: 193,    chg: +1.05, country:'🇺🇸', cat:['글로벌','미국','기술주','AI/반도체'] },
  AMZN:  { name:'아마존',     nameEn:'Amazon',        mcapT: 2.25, px: 212,    chg: +0.88, country:'🇺🇸', cat:['글로벌','미국','기술주'] },
  META:  { name:'메타',       nameEn:'Meta',          mcapT: 1.72, px: 683,    chg: +1.35, country:'🇺🇸', cat:['글로벌','미국','기술주','AI/반도체'] },
  AVGO:  { name:'브로드컴',   nameEn:'Broadcom',      mcapT: 1.08, px: 236,    chg: +3.21, country:'🇺🇸', cat:['글로벌','미국','기술주','AI/반도체'] },
  TSLA:  { name:'테슬라',     nameEn:'Tesla',         mcapT: 0.98, px: 305,    chg: -1.20, country:'🇺🇸', cat:['글로벌','미국','기술주'] },
  BRK:   { name:'버크셔해서웨이', nameEn:'Berkshire', mcapT: 1.05, px: 466820, chg: +0.21, country:'🇺🇸', cat:['글로벌','미국'] },
  TSM:   { name:'TSMC',       nameEn:'TSMC',          mcapT: 0.93, px: 181,    chg: +1.88, country:'🇹🇼', cat:['글로벌','AI/반도체'] },
  // Korean stocks (KRX)
  '005930': { name:'삼성전자', nameEn:'Samsung',      mcapT: 0.31, px: 57900,  chg: -0.52, country:'🇰🇷', cat:['글로벌','한국','AI/반도체'], isKRW: true },
  '000660': { name:'SK하이닉스', nameEn:'SK Hynix',   mcapT: 0.12, px: 176500, chg: +2.11, country:'🇰🇷', cat:['한국','AI/반도체'], isKRW: true },
  '035420': { name:'NAVER',   nameEn:'Naver',         mcapT: 0.035,px: 218000, chg: +0.46, country:'🇰🇷', cat:['한국','기술주'], isKRW: true },
  '035720': { name:'카카오',  nameEn:'Kakao',         mcapT: 0.015,px: 38850,  chg: -0.90, country:'🇰🇷', cat:['한국','기술주'], isKRW: true },
  '068270': { name:'셀트리온', nameEn:'Celltrion',    mcapT: 0.025,px: 168000, chg: +1.20, country:'🇰🇷', cat:['한국'], isKRW: true },
};

// ─── Fetch live prices from Polygon (US stocks) ───────────────
async function fetchPolygonPrices(tickers: string[]): Promise<Record<string, number>> {
  const key = process.env.POLYGON_API_KEY || '';
  if (!key) return {};
  try {
    const url = `https://api.polygon.io/v2/snapshot/locale/us/markets/stocks/tickers?tickers=${tickers.join(',')}&apiKey=${key}`;
    const r   = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return {};
    const data = await r.json();
    const out: Record<string, number> = {};
    for (const t of data.tickers || []) {
      const px = t.day?.c || t.lastTrade?.p || 0;
      if (px > 0) out[t.ticker] = px;
    }
    return out;
  } catch { return {}; }
}

// ─── GET /api/mcap ─────────────────────────────────────────────
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const cat   = searchParams.get('cat') || '글로벌';

  // **조회 개수를 수로 읽지 못하면 「0건」으로 적지 않는다.**
  //
  // 기준 SHA `9ba32c72` 코드에 이 라우트를 직접 호출해 잰 값
  // (`scripts/test-query-limit-siblings.mjs` 가 같은 표를 지킨다):
  //
  //     limit        종목    왜
  //     (없음)       10건    기본값
  //     'abc'        0건     NaN → slice(0, NaN) ← 조회한 적 없는 "없음"
  //     true         0건     같다
  //     ' '(공백)    0건     같다
  //     'Infinity'   0건     같다
  //     '0x10'       15건    **16진수를 읽는다**
  //     '1e3'        1건     'e' 앞에서 끊겨 1000 요청이 1건
  //     '20개'       15건    접두만 읽어 20
  //     '2,0'        2건     2 로 읽혔다
  //     '-5'         10건    **slice(0,-5) 는 뒤에서 5개를 버린다** —
  //                          음수가 "상위 N개"가 아니라 "하위 5개 제외"가 된다
  //
  // 판정은 형제 라우트와 **같은 정본**을 쓴다 (`/api/fmp/news` · `/api/safety`).
  // **상한은 바꾸지 않는다** — 유효한 수에 대한 기존 `Math.min(20, …)` 를
  // 그대로 두고, 못 읽은 것만 막는다. 되는 입력을 여기서 더 막지 않는다.
  const rawLimit = searchParams.get('limit');
  let limit = 10;
  if (rawLimit != null && rawLimit !== '') {
    const n = positionAmountOrNull(rawLimit);
    if (n == null || !Number.isInteger(n) || n < 1) {
      return NextResponse.json({
        ok: false,
        error: n == null ? 'limit_unreadable' : 'limit_out_of_range',
        message: n == null
          ? `조회 개수를 수로 읽지 못했습니다 (limit=${rawLimit.slice(0, 20)}) — 0건이라는 뜻이 아닙니다`
          : `조회 개수는 1 이상의 정수여야 합니다 (limit=${rawLimit.slice(0, 20)})`,
      }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }
    limit = n;
  }
  limit = Math.min(20, limit);

  // Filter by category
  const filtered = Object.entries(MOCK)
    .filter(([, d]) => cat === '전체' || d.cat.includes(cat))
    .map(([ticker, d]) => ({ ticker, ...d }));

  // Sort by market cap desc
  const sorted = filtered.sort((a, b) => b.mcapT - a.mcapT).slice(0, limit);
  const usTickers = sorted.filter(s => !s.isKRW).map(s => s.ticker);

  // Try to get live prices for US stocks
  let livePrices: Record<string, number> = {};
  if (usTickers.length > 0) {
    livePrices = await fetchPolygonPrices(usTickers);
  }

  const result = sorted.map((s, i) => {
    const livePrice = livePrices[s.ticker];
    const price = livePrice || s.px;
    const priceKRW = s.isKRW ? price : price * KRW;
    const mcapKRW  = s.mcapT * 1e12 * (s.isKRW ? 1 : KRW);

    return {
      rank:    i + 1,
      ticker:  s.ticker,
      name:    s.name,
      nameEn:  s.nameEn,
      country: s.country,
      price,
      priceKRW,
      priceUSD: s.isKRW ? price / KRW : price,
      mcapT:   s.mcapT,
      mcapKRW,
      change:  s.chg,
      isKRW:   !!s.isKRW,
      isLive:  !!livePrice,
      cat:     s.cat,
    };
  });

  return NextResponse.json({
    data:      result,
    cat,
    source:    Object.keys(livePrices).length > 0 ? 'polygon+mock' : 'mock',
    timestamp: Date.now(),
  }, {
    headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=120' },
  });
}
