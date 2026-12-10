// src/lib/exchanges/binanceTpSlFallback.test.ts
//
// **대체 시도를 못 했을 때, 판단까지 같이 사라졌다.**
//
// 2026-11-14 스모크에서 사용자가 본 문장은 이것이었다:
//
//   진입 실패: 손절 부착 실패([-4120] Order type not supported for this
//   endpoint. Please use the Algo Order API endpoints instead.)
//
// 영어 원문뿐이다. 그래서 사용자는 API 키 권한과 IP 설정을 뒤졌다.
// 둘 다 원인이 아니었다.
//
// 바로 윗줄 코드는 이 상황을 **판단할 줄 안다** — `closePosition`과
// `수량` 두 모양을 바꿔 시도하고, 둘 다 -4120이면 "이 환경이 그 주문
// 유형을 받지 않습니다. 키·권한·수량 문제가 아닙니다"라고 적는다.
//
// 그 길로 못 간 이유는 **수량을 몰라 대체 시도를 건너뛰었기** 때문이다.
// 건너뛴 순간 원문만 남았다. 못 한 것을 적지 않으면, 사람은 안 해도 될
// 곳을 뒤진다.
//
// 그렇다고 한 모양만 보고 "환경이 안 받는다"로 단정하지도 않는다 —
// 그건 아직 모르는 일이다. **시도한 것과 못 한 것을 그대로 적는다.**
import { test, assert, eq } from '../../test/harness';
import { netTest, withFetch } from '../../test/netStub';
import { tpslFailureVerdict, placeFuturesTPSL } from './binanceFutures';

const PATH = '/fapi/v1/order';
const E4120 = '[-4120] Order type not supported for this endpoint. '
  + 'Please use the Algo Order API endpoints instead.';

export function runBinanceTpSlFallbackTests() {
  console.log('[바이낸스 보호주문 — 대체 시도를 못 했으면 그렇게 적는다]');

  test('★★ 대체를 못 했으면 그 이유가 남는다 — 원문만 던지지 않는다', () => {
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: true,
      firstError: E4120, secondError: null,
      retrySkippedReason: '수량을 몰라', endpoint: PATH,
    });
    assert(/-4120/.test(v.message), `원문이 사라졌다: ${v.message}`);
    assert(/수량/.test(v.message), `못 한 이유가 없다: ${v.message}`);
    eq(v.envUnsupported, false, '한 모양만 보고 환경 탓으로 단정했다');
  });

  test('★★ 두 모양 다 막혔을 때만 환경 탓이라고 적는다', () => {
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: true,
      firstError: E4120, secondError: E4120, retrySkippedReason: null, endpoint: PATH,
    });
    eq(v.envUnsupported, true);
    assert(/받지 않습니다/.test(v.message), v.message);
    assert(/키·권한·수량 문제는 아닙니다/.test(v.message), v.message);
  });

  test('★★ 같은 경로로 두 번 거절된 것을 "이 환경은 못 한다"로 넓히지 않는다', () => {
    // #631 검수 지적(2026-11-14). 두 모양 모두 **같은 엔드포인트**로 나갔다.
    // 거래소는 "Algo 주문 API를 쓰라"고 답했을 뿐, 보호가 불가능하다고
    // 하지 않았다. 경로 하나의 거절을 환경 전체로 읽으면 사용자는
    // 가능한 길을 두고 포기하거나 실전으로 옮긴다.
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: true,
      firstError: E4120, secondError: E4120, retrySkippedReason: null, endpoint: PATH,
    });
    assert(v.message.includes(PATH), `어느 경로가 거절했는지 없다: ${v.message}`);
    assert(/Algo/.test(v.message), `거래소가 안내한 길이 없다: ${v.message}`);
    assert(/뜻은 아닙니다/.test(v.message), `한 경로의 거절을 환경 전체로 넓혔다: ${v.message}`);
    assert(!/실전|LIVE/.test(v.message), `실전으로 가라고 암시했다: ${v.message}`);
  });

  test('★ 한 모양만 거절된 문장도 실전을 권하지 않는다', () => {
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: true,
      firstError: E4120, secondError: null, retrySkippedReason: '수량을 몰라', endpoint: PATH,
    });
    assert(v.message.includes(PATH), v.message);
    assert(!/실전|LIVE/.test(v.message), v.message);
  });

  test('★ 둘 다 시도했는데 다른 이유로 막히면 환경 탓을 하지 않는다', () => {
    const v = tpslFailureVerdict({
      label: '익절', type: 'TAKE_PROFIT_MARKET', testnet: true,
      firstError: E4120, secondError: '[-2019] Margin is insufficient.',
      retrySkippedReason: null, endpoint: PATH,
    });
    eq(v.envUnsupported, false);
    assert(/-2019/.test(v.message), v.message);
  });

  test('★ -4120이 아닌 실패는 원문 그대로 — 없는 설명을 붙이지 않는다', () => {
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: true,
      firstError: '[-2019] Margin is insufficient.', secondError: null,
      retrySkippedReason: '수량을 몰라', endpoint: PATH,
    });
    eq(v.envUnsupported, false);
    assert(/-2019/.test(v.message), v.message);
    assert(!/대체/.test(v.message), `관계없는 설명을 붙였다: ${v.message}`);
  });

  test('★ 왜 못 했는지도 모르면 지어내지 않는다 — 원문만 남긴다', () => {
    // -4120이지만 '대체를 못 한 이유'가 없는 경우. 이유 칸을 빈 채로
    // 문장을 만들면 "대체 방식은 null 시도하지 못했습니다"가 된다.
    // 모르는 것은 적지 않는다.
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: true,
      firstError: E4120, secondError: null, retrySkippedReason: null, endpoint: PATH,
    });
    eq(v.envUnsupported, false);
    assert(/-4120/.test(v.message), v.message);
    assert(!/시도하지 못했습니다/.test(v.message), `없는 이유를 지어냈다: ${v.message}`);
  });

  test('실계좌면 환경 이름을 데모라고 적지 않는다', () => {
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: false,
      firstError: E4120, secondError: E4120, retrySkippedReason: null, endpoint: PATH,
    });
    assert(!/데모/.test(v.message), v.message);
  });

  // ── Algo Order 엔드포인트도 시도했을 때의 판정 ──
  //
  // 2025-12-09 cutover 뒤 바이낸스가 STOP_MARKET을 받는 새 경로. 두 경로 모두
  // -4120이면 환경 전체가 그 조합을 안 받는다고 단정해도 된다 — 그 전까지는
  // "일반 경로만 안 받는다"였다. 이 구분이 흐려지면 사용자가 Algo로 돌면
  // 될 자리를 포기한다.
  test('★ Algo 경로까지 -4120이면 envUnsupported=true · 두 경로를 모두 언급한다', () => {
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: true,
      firstError: E4120, secondError: E4120, retrySkippedReason: null, endpoint: PATH,
      algoEndpoint: '/fapi/v1/algoOrder', algoError: E4120,
    });
    eq(v.envUnsupported, true);
    assert(/일반 주문 경로/.test(v.message), v.message);
    assert(/Algo Order 경로/.test(v.message), v.message);
    assert(/2025-12-09/.test(v.message), `cutover 날짜 근거가 없다: ${v.message}`);
  });

  test('★ 일반 경로는 -4120인데 Algo가 다른 이유로 실패 → envUnsupported=false · 원문 셋을 다 남긴다', () => {
    const v = tpslFailureVerdict({
      label: '손절', type: 'STOP_MARKET', testnet: true,
      firstError: E4120, secondError: E4120, retrySkippedReason: null, endpoint: PATH,
      algoEndpoint: '/fapi/v1/algoOrder',
      algoError: '[-2019] Margin is insufficient.',
    });
    eq(v.envUnsupported, false);
    assert(/-2019/.test(v.message), `Algo 원문이 사라졌다: ${v.message}`);
    assert(/Algo Order 경로는 다른 이유로/.test(v.message), v.message);
  });

  // ── 판정기만 맞고 배선이 틀린 경우 ──
  //
  // 위 시험들은 `tpslFailureVerdict`가 옳은 문장을 만드는지 본다. 그런데
  // `placeFuturesTPSL`이 그 함수를 **안 부르거나**, 부르면서 '못 한 이유'를
  // 빼고 넘기면 위 시험들은 전부 초록인 채로 사용자는 다시 영어 원문을
  // 본다. 이 저장소에서 반복된 고장이 정확히 그것이다 —
  // 만들어 놓고 배선을 안 함.
  //
  // 그래서 여기서는 **실제로 함수를 부른다.** 거래소로는 나가지 않는다.
  const DEMO = 'demo-fapi.binance.com';
  const M4120 = 'Order type not supported for this endpoint. '
    + 'Please use the Algo Order API endpoints instead.';

  /**
   * demo-fapi로 가는 것만 답한다. 모르는 주소는 원래 fetch로 넘어간다.
   *
   * **주의: 분기 순서가 중요하다.** `/fapi/v1/algoOrder`가 `/fapi/v1/order`
   * 보다 **먼저** 와야 한다 — URL.includes는 알고 경로가 "order"를 포함해도
   * 매칭되게 보일 수 있지만 실제로는 매칭되지 않는다(두 경로의 공통 접두사가
   * `/fapi/v1/`로만 끝남). 그래도 명시적으로 알고를 먼저 받아 두면 분기
   * 순서가 바뀌어도 사고를 막는다.
   */
  const demo = (url: string) => {
    if (!url.includes(DEMO)) return null;
    if (url.includes('/fapi/v1/time')) return { body: { serverTime: Date.now() } };
    if (url.includes('/fapi/v1/algoOrder')) return { status: 400, body: { code: -4120, msg: M4120 } };
    if (url.includes('/fapi/v1/order')) return { status: 400, body: { code: -4120, msg: M4120 } };
    return { body: {} };
  };

  netTest('★★ 배선 — 수량을 모르면 일반 경로 한 번만 시도하고, 그 사실이 사유에 남는다', async () => {
    let r: any = null;
    const urls = await withFetch(demo, async () => {
      r = await placeFuturesTPSL('k', 's', {
        symbol: 'BTCUSDT', side: 'SELL', stopPrice: 100, type: 'STOP_MARKET',
      }, true);
    });
    const orders = urls.filter(u => u.includes('/fapi/v1/order'));
    const algos = urls.filter(u => u.includes('/fapi/v1/algoOrder'));
    eq(orders.length, 1, `대체를 못 하는데 일반 경로가 두 번 나갔다: ${orders.length}`);
    // 수량을 모르면 Algo 경로도 못 간다 (같은 shape에서 수량 필요)
    eq(algos.length, 0, `수량을 모르는데 Algo가 나갔다: ${algos.length}`);
    eq(r.success, false);
    assert(/-4120/.test(r.message), `원문이 사라졌다: ${r.message}`);
    assert(/수량/.test(r.message), `못 한 이유가 사유에 없다: ${r.message}`);
    // 문장에 적힌 경로가 **실제로 나간 URL**과 같아야 한다.
    assert(r.message.includes('/fapi/v1/order') && orders[0].includes('/fapi/v1/order'),
      `적힌 경로와 나간 경로가 다르다: ${r.message} / ${orders[0]}`);
    eq(r.envUnsupported, false, '한 모양만 보고 환경 탓으로 단정했다');
    assert(!/두 가지 방식을 다 시도/.test(r.message),
      `하지 않은 일을 했다고 적었다: ${r.message}`);
  });

  netTest('★★ 배선 — 수량을 알면 일반 두 모양 + Algo 한 번까지 전부 시도하고, 전부 -4120이면 환경 탓이라고 적는다', async () => {
    let r: any = null;
    const urls = await withFetch(demo, async () => {
      r = await placeFuturesTPSL('k', 's', {
        symbol: 'BTCUSDT', side: 'SELL', stopPrice: 100, type: 'STOP_MARKET',
        fallbackQuantity: 0.5,
      }, true);
    });
    const orders = urls.filter(u => u.includes('/fapi/v1/order') && !u.includes('algoOrder'));
    const algos = urls.filter(u => u.includes('/fapi/v1/algoOrder'));
    eq(orders.length, 2, `일반 경로 두 모양을 다 시도하지 않았다: ${orders.length}`);
    eq(algos.length, 1, `Algo 경로를 시도하지 않았다: ${algos.length}`);
    eq(r.success, false);
    eq(r.envUnsupported, true);
    assert(/일반 주문 경로.*Algo Order 경로/.test(r.message)
        || /Algo Order 경로.*일반 주문 경로/.test(r.message),
      `두 경로 모두를 언급하지 않았다: ${r.message}`);
    assert(/받지 않았습니다/.test(r.message), r.message);
  });

  // ★ 2025-12-09 cutover 뒤 바이낸스가 지정하는 경로로 가면 성공해야 한다.
  // 이 시험이 지키는 것: 일반 경로 두 모양이 -4120이어도 Algo로 받으면 성공.
  netTest('★ Algo Order 경로가 받으면 성공으로 적는다 (2025-12-09 cutover 대응)', async () => {
    const algoOk = (url: string) => {
      if (!url.includes(DEMO)) return null;
      if (url.includes('/fapi/v1/time')) return { body: { serverTime: Date.now() } };
      // Algo는 성공
      if (url.includes('/fapi/v1/algoOrder')) {
        return { body: { algoId: 99, clientAlgoId: 'x', algoType: 'CONDITIONAL',
          orderType: 'STOP_MARKET', symbol: 'BTCUSDT', side: 'SELL',
          triggerPrice: '100', algoStatus: 'NEW' } };
      }
      // 일반 경로는 -4120으로 거절
      if (url.includes('/fapi/v1/order')) return { status: 400, body: { code: -4120, msg: M4120 } };
      return { body: {} };
    };
    let r: any = null;
    const urls = await withFetch(algoOk, async () => {
      r = await placeFuturesTPSL('k', 's', {
        symbol: 'BTCUSDT', side: 'SELL', stopPrice: 100, type: 'STOP_MARKET',
        fallbackQuantity: 0.5,
      }, true);
    });
    const orders = urls.filter(u => u.includes('/fapi/v1/order') && !u.includes('algoOrder'));
    const algos = urls.filter(u => u.includes('/fapi/v1/algoOrder'));
    eq(orders.length, 2, `일반 경로 두 모양 모두 거쳐 Algo로 넘어가야 한다: ${orders.length}`);
    eq(algos.length, 1, `Algo 경로가 한 번 나가야 한다: ${algos.length}`);
    eq(r.success, true, `Algo가 받았는데 실패로 적었다: ${r.message}`);
    assert(/Algo 엔드포인트/.test(r.message), `Algo 경로를 썼다는 사실이 메시지에 없다: ${r.message}`);
    // ── namespace를 섞지 않는다 (사용자 지적 #884 리뷰) ──
    //
    // algoId는 전용 칸(`algoId`)에, 일반 `orderId`는 그대로 비워 둔다.
    // 섞으면 downstream cancel이 일반 경로로 가서 활성 보호주문을 못 지운다.
    eq(r.algoId, 99, `algoId를 전용 칸에 안 넣었다: algoId=${r.algoId}`);
    eq(r.orderId, undefined, `algoId를 orderId에 섞어 넣었다: orderId=${r.orderId}`);
  });

  // ★★ 사용자 리뷰 #884: namespace 분리가 중요한 이유
  //
  // Algo 응답에 `algoId`가 오고 레거시 `orderId`도 함께 오면(향후 거래소가
  // 둘 다 주는 응답 모양을 쓸 경우) 섞지 않는다 — 각자의 칸으로 보낸다.
  netTest('★★ Algo 응답에 algoId·orderId가 둘 다 있으면 각자의 칸으로 보낸다', async () => {
    const algoWithBoth = (url: string) => {
      if (!url.includes(DEMO)) return null;
      if (url.includes('/fapi/v1/time')) return { body: { serverTime: Date.now() } };
      if (url.includes('/fapi/v1/algoOrder')) {
        return { body: { algoId: 77, orderId: 88, clientAlgoId: 'z',
          algoType: 'CONDITIONAL', orderType: 'STOP_MARKET',
          symbol: 'BTCUSDT', algoStatus: 'NEW' } };
      }
      if (url.includes('/fapi/v1/order')) return { status: 400, body: { code: -4120, msg: M4120 } };
      return { body: {} };
    };
    let r: any = null;
    await withFetch(algoWithBoth, async () => {
      r = await placeFuturesTPSL('k', 's', {
        symbol: 'BTCUSDT', side: 'SELL', stopPrice: 100, type: 'STOP_MARKET',
        fallbackQuantity: 0.5,
      }, true);
    });
    eq(r.success, true);
    eq(r.algoId, 77);
    eq(r.orderId, 88);
  });

  // ★★ 사용자 리뷰 #884: clientOrderId를 멱등 키로 두 경로에 맞는 이름으로 보낸다
  netTest('★★ clientOrderId → 일반은 newClientOrderId, Algo는 clientAlgoId (같은 값, 다른 이름)', async () => {
    let regularBody: string | null = null;
    let algoBody: string | null = null;
    const captured = (url: string, init?: any) => {
      if (!url.includes(DEMO)) return null;
      if (url.includes('/fapi/v1/time')) return { body: { serverTime: Date.now() } };
      // init이 없는 스텁이면 바디를 못 캡처하지만, 요청 URL이 전부 query이므로
      // URL 자체에서 파라미터를 꺼낸다 (fapiSigned가 GET-style query로 서명).
      if (url.includes('/fapi/v1/algoOrder')) {
        algoBody = url;
        return { body: { algoId: 42, algoStatus: 'NEW', symbol: 'BTCUSDT' } };
      }
      if (url.includes('/fapi/v1/order')) {
        regularBody = url;
        return { status: 400, body: { code: -4120, msg: M4120 } };
      }
      return { body: {} };
    };
    let r: any = null;
    await withFetch(captured, async () => {
      r = await placeFuturesTPSL('k', 's', {
        symbol: 'BTCUSDT', side: 'SELL', stopPrice: 100, type: 'STOP_MARKET',
        fallbackQuantity: 0.5,
        clientOrderId: 'my-tpsl-42',
      }, true);
    });
    eq(r.success, true);
    // 일반 경로: newClientOrderId=my-tpsl-42
    assert(regularBody != null && String(regularBody).includes('newClientOrderId=my-tpsl-42'),
      `일반 경로 요청에 newClientOrderId가 없다: ${regularBody}`);
    // Algo 경로: clientAlgoId=my-tpsl-42
    assert(algoBody != null && String(algoBody).includes('clientAlgoId=my-tpsl-42'),
      `Algo 경로 요청에 clientAlgoId가 없다: ${algoBody}`);
    // 역으로, Algo 쪽에는 newClientOrderId가 없어야 하고, 일반 쪽에는 clientAlgoId가 없어야 한다
    assert(!String(algoBody).includes('newClientOrderId='),
      `Algo 경로에 newClientOrderId가 섞여 나갔다: ${algoBody}`);
    assert(!String(regularBody).includes('clientAlgoId='),
      `일반 경로에 clientAlgoId가 섞여 나갔다: ${regularBody}`);
  });
}
