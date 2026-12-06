// src/lib/markets/marketDataContract.test.ts
//
// **줄 수 없는 것을 줄 수 있는 것처럼 그리지 않는다.**
//
// 화면에 `1초 · 틱 · 월 · 년` 버튼을 늘어놓는 것은 쉽고, 눌러도 오류가
// 나지 않는다 — 빈 차트가 뜰 뿐이다. 그리고 빈 차트는 "이 종목은 거래가
// 없었다"로 읽힌다. 그래서 버튼을 만들기 전에 능력을 묻는다.
//
// 변동률도 같다. 주식의 `전일대비`(어제 종가)와 코인의 24시간 롤링은
// 다른 기준인데, 같은 말로 적으면 사용자는 코인 숫자를 어제 종가 대비로
// 읽는다. 장 마감이 없는 시장에서 그 해석은 틀렸고, 틀린 줄 알 방법도 없다.
import { test, eq, assert } from '../../test/harness';
import {
  INTERVAL_CAPABILITIES, intervalCapability, supportedIntervals, isIntervalUsable,
} from './intervalCapability';
import { changeBasisOf, changeLabelOf, changeView } from './changeBasis';
// 파생 스냅샷도 같은 계약이다: **못 읽은 값은 null 이고 NaN 이 아니다.**
// 판정을 복제하지 않고 그 모듈의 실제 함수를 불러 시험한다.
import {
  fetchBinanceDerivatives, fetchGateDerivatives, analyzeDerivatives,
} from '../derivatives';

export function runMarketDataContractTests() {
  console.log('[봉 주기 능력]');

  test('★ 요청된 주기 11개가 모두 분류돼 있다 — 빠뜨린 칸이 없다', () => {
    for (const id of ['1s', 'tick', '1m', '5m', '15m', '1h', '4h', '1d', '1w', 'month', 'year']) {
      const c = INTERVAL_CAPABILITIES.find(x => x.id === id);
      assert(!!c, `${id}가 능력표에 없습니다`);
    }
  });

  test('★ 지금 줄 수 있는 것은 다섯뿐이다', () => {
    eq(supportedIntervals().map(c => c.id).join(','), '1m,15m,1h,4h,1d');
  });

  test('★ 능력표와 봉 라우트 화이트리스트가 같다 — 한쪽만 늘면 400을 받는 버튼이 생긴다', () => {
    // `/api/market/candles`의 INTERVALS와 같아야 한다. 다르면 화면이
    // 누를 수 있게 그려 놓고 서버가 거절한다.
    const ROUTE = ['1m', '15m', '1h', '4h', '1d'];
    eq(supportedIntervals().map(c => c.id).join(','), ROUTE.join(','));
  });

  test('★ 체결 스트림이 없으므로 1초·틱은 지원이 아니다', () => {
    for (const id of ['1s', 'tick']) {
      eq(intervalCapability(id).support, 'UNSUPPORTED', `${id}가 지원으로 잡혀 있습니다`);
      eq(isIntervalUsable(id), false, `${id}가 누를 수 있는 버튼이 됩니다`);
      assert(!!intervalCapability(id).reason, `${id}에 사유가 없습니다`);
    }
  });

  test('★ venue에 있어도 우리 경로가 안 이으면 지원이 아니다', () => {
    for (const id of ['5m', '1w', 'month', 'year']) {
      eq(intervalCapability(id).support, 'REQUIRES_SOURCE_OR_AGGREGATION', id);
      eq(isIntervalUsable(id), false, `${id}가 누를 수 있는 버튼이 됩니다`);
    }
  });

  test('★ 모르는 주기는 통과시키지 않는다', () => {
    for (const bad of ['2s', '', null, undefined, '3분', 0, {}]) {
      eq(isIntervalUsable(bad as any), false, `${String(bad)}가 사용 가능으로 나옵니다`);
      eq(intervalCapability(bad as any).support, 'UNSUPPORTED');
    }
  });

  test('지원하는 주기에는 사유가 없다 — 사유는 못 줄 때만 적는다', () => {
    for (const c of supportedIntervals()) eq(c.reason, null, c.id);
  });

  console.log('[변동률 기준]');

  test('★ 코인은 24시간이고 주식은 전일대비다 — 같은 말로 적지 않는다', () => {
    eq(changeBasisOf('USDM'), 'ROLLING_24H');
    eq(changeBasisOf('SPOT'), 'ROLLING_24H');
    eq(changeBasisOf('STOCK'), 'PREVIOUS_CLOSE');
    eq(changeBasisOf('KRSTOCK'), 'PREVIOUS_CLOSE');
    assert(changeLabelOf('USDM').label !== changeLabelOf('STOCK').label,
      '코인과 주식이 같은 기준 이름을 씁니다');
    eq(changeLabelOf('USDM').label, '24시간');
    eq(changeLabelOf('STOCK').label, '전일대비');
  });

  test('★ 모르는 시장은 숫자를 적지 않는다', () => {
    for (const m of ['', null, undefined, 'FUTURES_X', 123]) {
      const v = changeView({ market: m as any, price: 100, referencePrice: 90 });
      eq(v.basis, 'UNKNOWN', String(m));
      eq(v.pct, null, `${String(m)}에서 변동률을 지어냈습니다`);
      eq(v.amount, null);
      assert(!!v.unknownReason);
    }
  });

  test('★ 기준가를 모르면 변동액을 만들지 않는다 — 0이 아니다', () => {
    const v = changeView({ market: 'STOCK', price: 100 });
    eq(v.amount, null, '기준가 없이 변동액이 나왔습니다');
    eq(v.pct, null);
    assert(!!v.unknownReason);
  });

  test('★ 거래소가 준 변동률이 있으면 다시 계산하지 않는다', () => {
    // 우리가 다시 계산하면 반올림이 갈리고, 같은 화면에 두 숫자가 생긴다.
    const v = changeView({ market: 'USDM', price: 100, referencePrice: 90, changePct: 2.31 });
    eq(v.pct, 2.31);
    eq(v.basis, 'ROLLING_24H');
  });

  test('기준가가 있으면 변동액을 낸다', () => {
    const v = changeView({ market: 'STOCK', price: 110, referencePrice: 100 });
    eq(v.amount, 10);
    eq(v.pct, 10);
    eq(v.label, '전일대비');
    eq(v.unknownReason, null);
  });

  test('★ 기준가 0을 나눗셈에 쓰지 않는다', () => {
    const v = changeView({ market: 'STOCK', price: 110, referencePrice: 0 });
    eq(v.pct, null, '0으로 나눠 무한대를 만들었습니다');
  });

  // ── 파생 데이터: 못 읽은 값은 null 이고 NaN 이 아니다 ──
  //
  // 스냅샷은 모르는 값을 `null`로 적겠다고 선언해 두고(`fundingRate: null`로
  // 시작한다) 채울 때는 `!= null`만 보고 `parseFloat`를 썼다. 거래소가
  // **필드를 주긴 했는데 읽을 수 없는 값**을 주면 `NaN`이 그 자리에 앉고,
  // `analyzeDerivatives`는 모름을 `== null`로 세므로 **"데이터 없음"을 적지
  // 않고 신뢰도를 깎지 않는다.** 기준 main 6a97bbae 에서 실제로 돌려 본 값:
  //
  //   전부 못 읽는 값 → fundingRate NaN · markPrice NaN · OI NaN
  //   → 신뢰도 65 (정직하면 0) · "없음" 주석 1개 (정직하면 3개)
  //
  // `JSON.stringify(NaN)`이 `"null"`이라 응답만 보면 정직해 보이는 것이
  // 이것을 오래 숨겼다 — 판정은 서버에서 먼저 끝난다.
  console.log('[파생 스냅샷 — 못 읽은 값]');

  const DERIV_UNREADABLE: Record<string, any> = {
    premiumIndex: { lastFundingRate: 'abc', nextFundingTime: 'soon', markPrice: '' },
    openInterest: { openInterest: 'n/a' },
    ticker: { priceChangePercent: '--' },
    hist: [{ sumOpenInterest: 'x' }, { sumOpenInterest: 'y' }],
    gate: [{ funding_rate: 'abc', mark_price: '', change_percentage: '--', total_size: 'n/a' }],
  };
  const DERIV_GOOD: Record<string, any> = {
    premiumIndex: { lastFundingRate: '0.0001', nextFundingTime: '1800000000000', markPrice: '60000.5' },
    openInterest: { openInterest: '12345.6' },
    ticker: { priceChangePercent: '2.5' },
    hist: [{ sumOpenInterest: '100' }, { sumOpenInterest: '110' }],
    gate: [{ funding_rate: '0.0002', mark_price: '60001', change_percentage: '-1.5', total_size: '999' }],
  };

  /**
   * 거래소 호출을 **주입으로** 묶는다. 네트워크는 나가지 않는다.
   *
   * 전역 `fetch`를 갈아 끼우지 않는다 — 같은 과정에서 비동기로 도는 다른
   * 시험이 그 가짜를 집어 주문 수량 규격 조회가 깨졌다(실제로 겪었다).
   */
  const venueFetch = (bodies: Record<string, any>) => async (url: string) => {
    const body = url.includes('premiumIndex') ? bodies.premiumIndex
      : url.includes('openInterestHist') ? bodies.hist
      : url.includes('openInterest?') ? bodies.openInterest
      : url.includes('ticker/24hr') ? bodies.ticker
      : url.includes('futures/usdt/tickers') ? bodies.gate
      : {};
    return { json: async () => body };
  };

  test('★ 거래소가 못 읽는 값을 주면 파생 스냅샷은 null 이다 (NaN 이 아니다)', async () => {
    const snap = await fetchBinanceDerivatives('BTCUSDT', false, venueFetch(DERIV_UNREADABLE));
    // `eq(x, null)`은 NaN 과 null 을 구분한다 — NaN === null 이 아니다.
    eq(snap.fundingRate, null, '못 읽은 펀딩비');
    eq(snap.markPrice, null, '못 읽은 마크가');
    eq(snap.openInterest, null, '못 읽은 미결제약정');
    eq(snap.openInterestValue, null, '못 읽은 미결제약정 가치');
    eq(snap.priceChangePct24h, null, '못 읽은 24시간 변화');
    eq(snap.oiChangePct24h, null, '못 읽은 OI 변화');
    eq(snap.nextFundingTime, null, '못 읽은 다음 펀딩시각');
  });

  test('★ Gate 도 같은 계약이다', async () => {
    const snap = await fetchGateDerivatives('BTCUSDT', false, venueFetch(DERIV_UNREADABLE));
    eq(snap.fundingRate, null);
    eq(snap.markPrice, null);
    eq(snap.openInterest, null);
    eq(snap.openInterestValue, null);
    eq(snap.priceChangePct24h, null);
  });

  test('★★ 못 읽은 파생 데이터로 "신뢰도 100"을 적지 않는다', async () => {
    const snap = await fetchBinanceDerivatives('BTCUSDT', false, venueFetch(DERIV_UNREADABLE));
    const sig = analyzeDerivatives(snap);
    // 100 - 35(가격) - 35(OI) - 30(펀딩) = 0
    eq(sig.reliability, 0, `신뢰도: ${sig.reliability} · ${JSON.stringify(sig.notes)}`);
    const missing = (sig.notes || []).filter(n => n.includes('없음'));
    assert(missing.length >= 3, `"없음" 주석이 셋 다 없다: ${JSON.stringify(sig.notes)}`);
    eq(sig.pattern, 'NEUTRAL', '못 읽은 값으로 패턴을 단정하지 않는다');
  });

  test('대조군: 정상 값은 그대로 읽고 신뢰도 100 이다', async () => {
    const snap = await fetchBinanceDerivatives('ETHUSDT', false, venueFetch(DERIV_GOOD));
    assert(Math.abs((snap.fundingRate as number) - 0.01) < 1e-9, `펀딩비: ${snap.fundingRate}`);
    eq(snap.markPrice, 60000.5);
    eq(snap.openInterest, 12345.6);
    assert(Math.abs((snap.openInterestValue as number) - 12345.6 * 60000.5) < 1e-6,
      `OI 가치: ${snap.openInterestValue}`);
    eq(snap.priceChangePct24h, 2.5);
    assert(Math.abs((snap.oiChangePct24h as number) - 10) < 1e-9, `OI 변화: ${snap.oiChangePct24h}`);
    eq(snap.nextFundingTime, 1800000000000);
    eq(analyzeDerivatives(snap).reliability, 100);
  });

  test('대조군: Gate 정상 값도 그대로 읽는다', async () => {
    const snap = await fetchGateDerivatives('ETHUSDT', false, venueFetch(DERIV_GOOD));
    assert(Math.abs((snap.fundingRate as number) - 0.02) < 1e-9, `펀딩비: ${snap.fundingRate}`);
    eq(snap.markPrice, 60001);
    eq(snap.openInterest, 999);
    eq(snap.priceChangePct24h, -1.5);
  });

}
