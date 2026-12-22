// src/lib/ui/fearGreed.ts
//
// **카드들이 `/api/feargreed`를 부르는 한 곳.** 응답 판정은 여기서 다시
// 만들지 않는다 — 정본은 `lib/dca/aiDca.ts`의 `readFearGreedValue`다.
//
// 무엇이 문제였나: 「AI 매수 DCA」 카드는 그 정본으로 고쳐졌는데, 같은
// 지수를 읽는 카드 다섯 곳(투자위원회·배분·레버리지·전략 시장·전술)은
// 각자 `d?.crypto?.value ?? d?.value ?? 50`으로 읽고 있었다 — 경로가 둘인데
// 한쪽만 고친 것이다. 공급원이 죽어 있어도 「중립(F&G 50) — 관망」이
// 관측값처럼 적혔다.
import { readFearGreedValue } from '../dca/aiDca';

/** 0~100 지수. 실패·비정상 응답은 전부 `null` — 50 이 아니다 */
export async function fetchFearGreedValue(): Promise<number | null> {
  try {
    const r = await fetch('/api/feargreed', { cache: 'no-store' });
    return readFearGreedValue(r.ok, await r.json());
  } catch {
    return null;
  }
}
