// GET /api/market-score — BTC 시장 점수
//
// **왜 force-dynamic 인가 — 이 라우트만 빌드 때 구워지고 있었다**
// ──────────────────────────────────────────────────────────
// 동적 신호(쿠키·헤더·질의)를 하나도 읽지 않아서, Next 가 이 라우트를
// **빌드 시점에 한 번 실행하고 그 응답을 정적 파일로 구워** 뒀다.
// API 라우트 178개 중 정적으로 구워진 것은 이 하나뿐이었다.
//
// 빌드 환경에서는 api.binance.com 에 닿지 못하므로, 구워진 본문은 늘
// 「못 읽음」 쪽이다. 예전 코드는 그것을 중립 점수로 지어냈기 때문에
// 배포된 사이트가 다음 배포 때까지 **이것을 200 으로 돌려줬다**:
//
//   {"overall":0,"condition":"SIDEWAYS","volumeQuality":50,
//    "updatedAt":"<빌드 시각>"}
//
// 화면은 HTTP 200 이라 "읽었다"고 믿고 「횡보장 · 점수 0」을 그렸다.
// 못 읽음을 fail-closed 로 바꾼 것만으로는 부족하다 — 구워지면 그
// **503 조차 굳어** 버리므로 매 요청마다 실제로 읽게 한다.
import { NextResponse } from 'next/server';
import { fetchMarketScore } from '@/lib/market';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const r = await fetchMarketScore('BTCUSDT');

  // **못 읽은 것을 200 으로 돌려주지 않는다.** 화면이 r.ok 로 갈라야
  // "읽지 못했습니다"를 말할 수 있고, 그래야 0 을 측정값으로 그리지 않는다.
  //
  // `=== false` 인 이유: 이 프로젝트의 웹 tsconfig 는 `strict: false` 라
  // **boolean 판별자의 부정 방향 좁히기가 안 된다** — `if (!r.ok)` 안에서는
  // `r.reason` 이 TS2339 로 막힌다 (실행으로 확인). `=== false` 는 좁혀진다.
  if (r.ok === false) {
    return NextResponse.json(
      { ok: false, error: 'market_unreadable', message: r.reason },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  // 성공 응답의 모양은 예전 그대로(MarketScore 본문)다 — 화면 계약을
  // 바꾸지 않는다. 캐시도 예전 의도대로 120초 유지한다.
  //
  // 다만 **펀딩비를 관측했는지**는 두 칸으로 덧붙인다. 봉만으로도 점수는
  // 낼 수 있어 기본값으로 계산을 이어가지만, 그 사실을 응답에 남기지
  // 않으면 화면은 기본값으로 낸 `fundingBias` 를 관측값으로 그린다.
  return NextResponse.json({
    ...r.score,
    fundingObserved: r.fundingObserved,
    fundingUnknownReason: r.fundingUnknownReason,
  }, {
    headers: { 'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=300' },
  });
}
