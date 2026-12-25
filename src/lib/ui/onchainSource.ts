// 온체인 탭의 수가 **실데이터인가** — 판정은 이 한 곳에만 둔다.
//
// `/api/onchain`은 거래소 입출금·스테이블코인·고래·ETF·리스크 지수를 전부
// 난수(`getOnchainMock`)로 만든다. Binance 펀딩비가 읽히면 응답 `source`가
// `'binance+mock'`이 되는데, 화면은 `source === 'mock'`일 때만 「모의
// 데이터」를 붙였다. 그 순간 꼬리표만 사라지고 화면의 수는 그대로 난수였다
// (펀딩비는 이 탭에 그려지지도 않는다).
//
// 그래서 **목록에 있는 출처만** 실데이터로 친다. 지금 그 목록은 비어 있다 —
// 실제 온체인 공급원(Glassnode·CryptoQuant 등)을 라우트에 붙이는 변경이
// 그 이름을 여기에 더한다. 모르는 출처·빈 값은 실데이터가 아니다.
export const ONCHAIN_LIVE_SOURCES: readonly string[] = [];

export function onchainIsSimulated(source: unknown): boolean {
  if (typeof source !== 'string' || source === '') return true;
  // 일부만 읽은 응답(`binance+mock`)도 모의다 — 그려지는 칸이 모의이기 때문이다.
  if (source.split('+').includes('mock')) return true;
  return !ONCHAIN_LIVE_SOURCES.includes(source);
}
