// src/app/api/fx/route.ts — 환율 (failover: exchangerate-api → open.er-api)
//
// **폴백 상수를 두지 않는다.**
//
// 예전에는 이 파일이 `FALLBACK = { USDKRW: 1375, … }`을 들고 있었고, 두
// 공급원이 모두 실패해도 `ok: true`에 그 값을 담아 200으로 답했다.
// 형제 라우트 `/api/fx/usd`가 같은 상수를 지우면서 적어 둔 이유가 그대로
// 여기에도 해당한다 — "그 값이 언제 것인지는 아무도 모르고, 화면에는 그냥
// 원화 금액으로 보인다. 못 읽었다는 표시가 없다."
//
// 실측(main b1032e91, 이 라우트를 직접 호출):
//   두 공급원 throw         → ok=true status=mock rates.USDKRW=1375
//   두 공급원 HTTP 500      → 같음
//   본문에 rates 없음       → 같음
//   KRW 범위 밖(99999)      → 같음
//   **KRW만 있고 교차환율 없음 → ok=true status=live**
//     EURKRW 1522 · JPYKRW 9.27 · GBPKRW 1772 · CNYKRW 193.64
//     — 공급원이 주지 않은 통화를 `?? 0.92`·`?? 151`·`?? 0.79`·`?? 7.23`
//       상수로 지어내고 그것을 **live** 라고 적었다. mock 보다 나쁘다.
//
// 그래서 이제:
//   · 쓸 수 있는 KRW 값을 한 공급원도 주지 않으면 `ok: false` · `rates: null`
//   · 공급원이 주지 않은 교차통화는 **빼고**, 무엇이 빠졌는지 `unavailable`에 적는다
//
// 응답 모양은 형제 `/api/fx/usd`를 따른다 — HTTP 200 + `ok: false`.
// `src/lib/api.ts`의 `api()`가 `!r.ok`면 null을 돌려주므로, 502로 답하면
// 호출자가 "응답을 못 받았다"와 "환율을 못 읽었다"를 구분할 수 없다.
import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

const SOURCES = [
  { name: 'exchangerate-api', url: 'https://api.exchangerate-api.com/v4/latest/USD' },
  { name: 'open-er-api', url: 'https://open.er-api.com/v6/latest/USD' },
] as const;

/** 교차환율로 쓸 수 있는 수인가. 0·음수·비유한은 나눗셈에 넣지 않는다 */
function usableRate(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** USD/KRW 로 받아들일 범위. 범위 밖은 공급원이 다른 것을 준 것이다 */
function usableKrw(v: unknown): number | null {
  const n = usableRate(v);
  return n != null && n > 500 && n < 3000 ? n : null;
}

const CROSS = [
  { key: 'EURKRW', code: 'EUR', digits: 0 },
  { key: 'JPYKRW', code: 'JPY', digits: 2 },
  { key: 'GBPKRW', code: 'GBP', digits: 0 },
  { key: 'CNYKRW', code: 'CNY', digits: 2 },
] as const;

export async function GET() {
  for (const src of SOURCES) {
    let d: any = null;
    try {
      const r = await fetch(src.url, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) continue;
      d = await r.json();
    } catch { continue; }

    const krw = usableKrw(d?.rates?.KRW);
    if (krw == null) continue;

    const rates: Record<string, number> = { USDKRW: Math.round(krw) };
    const unavailable: string[] = [];
    for (const c of CROSS) {
      const per = usableRate(d?.rates?.[c.code]);
      // **없는 통화를 상수로 지어내지 않는다.** 빼고, 빠졌다고 적는다.
      if (per == null) { unavailable.push(c.key); continue; }
      const v = krw / per;
      rates[c.key] = c.digits === 0 ? Math.round(v) : +v.toFixed(c.digits);
    }

    return NextResponse.json({
      ok: true, source: src.name, status: 'live',
      failoverChain: SOURCES.map(s => s.name),
      updatedAt: new Date().toISOString(),
      rates,
      unavailable,
      ...(unavailable.length > 0
        ? { message: `${unavailable.join(', ')} 은(는) 공급원이 주지 않아 비웠습니다 — 0 이라는 뜻이 아닙니다` }
        : {}),
    }, { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' } });
  }

  return NextResponse.json({
    ok: false, source: null, status: 'unavailable',
    failoverChain: SOURCES.map(s => s.name),
    updatedAt: new Date().toISOString(),
    rates: null,
    unavailable: ['USDKRW', ...CROSS.map(c => c.key)],
    message: '환율을 읽지 못했습니다 — 1375원이라는 뜻이 아닙니다',
  }, { headers: { 'Cache-Control': 'no-store' } });
}
