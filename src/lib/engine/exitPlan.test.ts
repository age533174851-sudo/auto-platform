// src/lib/engine/exitPlan.test.ts
// 분할 익절 수량이 틀리면 거래소가 주문을 거부하거나(단위 불일치),
// 보유량보다 많이 청산하려 든다. 그 경계를 고정한다.
import { test, assert, eq, close } from '../../test/harness';
import { buildExitPlan, DEFAULT_PARTIAL_LADDER } from './exitPlan';

export function runExitPlanTests() {
  console.log('[비대칭 청산 계획]');

  const base = {
    side: 'LONG' as const,
    entryPrice: 100_000,
    stopPrice: 99_000,      // 1R = 1,000
    quantity: 1,
  };

  test('손절은 항상 전량이다 (수량 미지정 = closePosition)', () => {
    const p = buildExitPlan(base);
    const stops = p.orders.filter(o => o.kind === 'STOP');
    eq(stops.length, 1, '손절 주문이 1건이 아니다');
    eq(stops[0].quantity, undefined, '손절에 수량이 지정됐다 — 분할 체결 후 잔량과 어긋난다');
    eq(stops[0].price, base.stopPrice);
  });

  test('분할 익절 가격이 R 배수와 일치한다', () => {
    const p = buildExitPlan(base);
    const partials = p.orders.filter(o => o.kind === 'PARTIAL_TP');
    eq(partials.length, DEFAULT_PARTIAL_LADDER.length);
    // 1R = 1,000이므로 1.5R = 101,500 / 3R = 103,000
    close(partials[0].price, 101_500, 1e-6, `1.5R 가격이 ${partials[0].price}`);
    close(partials[1].price, 103_000, 1e-6, `3R 가격이 ${partials[1].price}`);
  });

  test('SHORT은 반대 방향으로 계산된다', () => {
    const p = buildExitPlan({ ...base, side: 'SHORT', stopPrice: 101_000 });
    const partials = p.orders.filter(o => o.kind === 'PARTIAL_TP');
    // 1R = 1,000, SHORT이므로 아래로
    close(partials[0].price, 98_500, 1e-6, `SHORT 1.5R 가격이 ${partials[0].price}`);
  });

  test('분할 수량 합계가 보유량을 넘지 않는다', () => {
    const p = buildExitPlan(base);
    const sum = p.orders
      .filter(o => o.kind === 'PARTIAL_TP')
      .reduce((a, o) => a + (o.quantity ?? 0), 0);
    assert(sum < base.quantity, `분할 합계 ${sum}이 보유량 ${base.quantity} 이상이다`);
    close(sum + p.trailingQty, base.quantity, 1e-9, '분할 + 트레일링 잔량이 보유량과 다르다');
  });

  test('수량 단위(stepSize)에 맞춰 내림한다', () => {
    // 0.37 * 30% = 0.111 → step 0.01이면 0.11
    const p = buildExitPlan({ ...base, quantity: 0.37, qtyStep: 0.01 });
    const partials = p.orders.filter(o => o.kind === 'PARTIAL_TP');
    for (const o of partials) {
      const q = o.quantity ?? 0;
      const remainder = Math.abs(q / 0.01 - Math.round(q / 0.01));
      assert(remainder < 1e-6, `수량 ${q}가 단위 0.01의 배수가 아니다`);
    }
  });

  // ★ 부동소수 경계에서 **한 칸 덜** 내리지 않는다.
  //
  //   1 × 30% = 0.3, 0.3 / 0.1 = 2.9999999999999996 → floor 2 → 0.2
  //   0.29 × 30% = 0.087, 0.087 / 0.001 = 86.99999999999999 → 0.086
  //
  //   단위에 딱 맞는 분할이 한 단위 작게 나가 익절이 계획보다 덜 닫히고,
  //   그만큼 트레일링 잔량이 늘어난다. 같은 고장을 현물 매도(#966)·
  //   선물 청산(#963)에서 이미 밟았다. 내림 규칙은 `kernel/quantize`의
  //   `floorToStep` 한 벌을 쓴다.
  test('★ 단위에 딱 맞는 분할을 부동소수 경계에서 한 칸 덜 내리지 않는다', () => {
    const cases: Array<[number, number, number]> = [
      // [보유량, 단위, 30% 분할의 기대 수량]
      [1, 0.1, 0.3],
      [0.29, 0.001, 0.087],
      [0.19, 0.001, 0.057],
      [0.58, 0.001, 0.174],
    ];
    for (const [quantity, qtyStep, want] of cases) {
      const p = buildExitPlan({ ...base, quantity, qtyStep });
      const partials = p.orders.filter(o => o.kind === 'PARTIAL_TP');
      eq(partials.length, 2, `보유 ${quantity}·단위 ${qtyStep}에서 분할이 2건이 아니다`);
      for (const o of partials) {
        eq(o.quantity, want,
          `보유 ${quantity}의 30%를 단위 ${qtyStep}로 내리면 ${want}인데 ${o.quantity}가 나갔다`);
      }
    }
  });

  test('★ 단위보다 작은 꼬리는 여전히 내린다 — 올리지 않는다', () => {
    // 0.37 × 30% = 0.111 → 단위 0.01이면 0.11 (0.12로 올리면 계획보다 많이 닫는다)
    const p = buildExitPlan({ ...base, quantity: 0.37, qtyStep: 0.01 });
    for (const o of p.orders.filter(x => x.kind === 'PARTIAL_TP')) eq(o.quantity, 0.11);
  });

  test('분수 단위 0.005의 분할 수량은 0.105다 (#323 회귀)', () => {
    const p = buildExitPlan({ ...base, quantity: 0.355, qtyStep: 0.005 });
    const partials = p.orders.filter(o => o.kind === 'PARTIAL_TP');
    eq(partials.length, 2);
    for (const o of partials) eq(o.quantity, 0.105);
  });

  test('분수 및 지수 단위에서도 분할은 격자에 맞고 요청량을 넘지 않는다 (#323 회귀)', () => {
    for (const qtyStep of [0.0025, 5e-7]) {
      const p = buildExitPlan({ ...base, quantity: 0.37, qtyStep });
      for (const o of p.orders.filter(o => o.kind === 'PARTIAL_TP')) {
        const q = o.quantity!;
        assert(q <= 0.37 * 0.3 + 1e-12, '분할 요청량을 올렸다');
        close(q / qtyStep, Math.round(q / qtyStep), 1e-6);
      }
    }
  });

  test('과학 표기 단위가 30% 분할을 40%로 바꾸지 않는다', () => {
    for (const [quantity, qtyStep, expected] of [[2.5e-6, 2.5e-7, 7.5e-7], [5e-6, 5e-7, 1.5e-6]]) {
      const p = buildExitPlan({ ...base, quantity, qtyStep });
      const qs = p.orders.filter(o => o.kind === 'PARTIAL_TP').map(o => o.quantity!);
      eq(qs.length, 2);
      for (const q of qs) {
        eq(q, expected);
        close(q / qtyStep, Math.round(q / qtyStep), 1e-6);
      }
      assert(qs.reduce((a, q) => a + q, 0) < quantity);
      close(qs.reduce((a, q) => a + q, 0) + p.trailingQty, quantity, 1e-15);
    }
  });

  test('최소 주문 수량 미만인 분할은 건너뛰고 이유를 남긴다', () => {
    // 0.003 * 30% = 0.0009 < minQty 0.001
    const p = buildExitPlan({ ...base, quantity: 0.003, qtyStep: 0.001, minQty: 0.001 });
    const partials = p.orders.filter(o => o.kind === 'PARTIAL_TP');
    eq(partials.length, 0, '최소 수량 미만인데 분할 주문이 생성됐다');
    assert(p.notes.length > 0, '건너뛴 이유가 기록되지 않았다');
    close(p.trailingQty, 0.003, 1e-9, '분할이 없으면 전량이 트레일링 잔량이어야 한다');
    // 손절은 그래도 걸린다 — 손실은 고정된다
    eq(p.orders.filter(o => o.kind === 'STOP').length, 1, '분할이 없어도 손절은 있어야 한다');
  });

  test('트레일링 잔량이 남으면 감시가 필요하다고 남긴다', () => {
    const p = buildExitPlan(base);
    assert(p.trailingQty > 0, '기본 사다리(30+30)면 40%가 남아야 한다');
    assert(p.notes.some(n => n.includes('트레일링')), '트레일링 안내가 없다');
    assert(p.trailStartR > 0 && p.trailDistanceR > 0, '트레일링 파라미터가 비어 있다');
  });
}
