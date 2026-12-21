// src/lib/engine/positionGuard.test.ts
//
// 이 테스트의 가장 중요한 목적은 "방향으로 청산하지 않는다"를 고정하는 것이다.
// 전략은 다음 날 09:00까지 보유다. 가격이 반대로 갔다는 이유로 닫으면
// 그건 다른 전략이 된다.
import { test, assert, eq } from '../../test/harness';
import { checkPositionGuard, type PositionSnapshot } from './positionGuard';

const base = (over: Partial<PositionSnapshot> = {}): PositionSnapshot => ({
  symbol: 'BTCUSDT',
  side: 'LONG',
  entryPrice: 100_000,
  markPrice: 100_000,
  liquidationPrice: 99_500,     // 초기 거리 500 (0.5%)
  marginType: 'isolated',
  hasProtectiveStop: true,
  exchangeReachable: true,
  ...over,
});

export function runPositionGuardTests() {
  console.log('[사고 점검 — 모르는 것을 사고로 읽지 않는다]');

  test('지금 가격을 못 읽으면 청산가 도달로 읽지 않는다', () => {
    // **여기가 위험했다.** 예전에는 호출부가 못 읽은 값을 0으로 넘겼고,
    // LONG에서 `0 - 청산가`는 음수라 "청산가를 지났습니다" → CLOSE가 됐다.
    // Gate는 포지션 응답에 mark price가 없어서 이 경로가 실제로 열려 있었다.
    const v = checkPositionGuard(base({ markPrice: null }));
    assert(v.action !== 'CLOSE', `모르는 가격으로 포지션을 닫았다 — ${v.reason}`);
    assert(v.faults.some(f => f.code === 'MARK_PRICE_UNKNOWN'), '못 읽었다는 사실이 안 남았다');
    // 경고이지 청산 사유가 아니다.
    eq(v.faults.find(f => f.code === 'MARK_PRICE_UNKNOWN')!.severity, 'warn');
  });

  test('0·NaN도 "모른다"로 읽는다 — 청산가 도달이 아니다', () => {
    for (const bad of [0, NaN, -1] as any[]) {
      const v = checkPositionGuard(base({ markPrice: bad }));
      assert(v.action !== 'CLOSE', `markPrice=${bad}로 포지션을 닫았다`);
    }
  });

  test('가격을 못 읽어도 다른 사고는 그대로 잡는다', () => {
    // 손절이 사라진 것은 가격과 무관한 사실이다 — 같이 묻히면 안 된다.
    const v = checkPositionGuard(base({ markPrice: null, hasProtectiveStop: false }));
    assert(v.faults.some(f => f.code === 'PROTECTIVE_ORDER_LOST'), v.faults.map(f => f.code).join(','));
  });

  test('가격을 읽었으면 예전과 똑같이 판정한다', () => {
    // 이 변경이 기존 동작을 느슨하게 만들지 않았는지 못 박는다.
    const v = checkPositionGuard(base({ markPrice: 99_400 }));
    eq(v.action, 'CLOSE');
  });

  console.log('[사고 점검 — 못 읽은 진입가를 청산 근접으로 읽지 않는다]');

  // exit-monitor는 `snap.entryPrice ?? 0`을 넘긴다. 진입가 0이면
  // 초기 거리 = |0 - 청산가| = 청산가 전체가 되어, 정상 포지션의
  // 남은 거리 비율이 0.5% 남짓으로 계산된다 → LIQUIDATION_PROXIMITY → CLOSE.
  test('진입가를 못 읽으면(0·null·NaN) 정상 LONG을 닫지 않는다', () => {
    for (const bad of [0, null, undefined, NaN, -1] as any[]) {
      const v = checkPositionGuard(base({ entryPrice: bad }));
      assert(v.action !== 'CLOSE', `entryPrice=${bad}로 정상 LONG을 닫았다 — ${v.reason}`);
      assert(v.faults.some(f => f.code === 'ENTRY_PRICE_UNKNOWN'), `entryPrice=${bad}: 못 읽었다는 사실이 안 남았다`);
      eq(v.faults.find(f => f.code === 'ENTRY_PRICE_UNKNOWN')!.severity, 'warn');
    }
  });

  test('진입가를 못 읽으면 정상 SHORT도 닫지 않는다', () => {
    const v = checkPositionGuard(base({ side: 'SHORT', entryPrice: 0, liquidationPrice: 100_500 }));
    assert(v.action !== 'CLOSE', `진입가 0으로 정상 SHORT을 닫았다 — ${v.reason}`);
  });

  test('진입가를 못 읽어도 청산가를 이미 지난 것은 그대로 닫는다', () => {
    // 지났는지는 진입가 없이도 안다 — 지금 가격과 청산가만으로.
    const long = checkPositionGuard(base({ entryPrice: 0, markPrice: 99_400 }));
    eq(long.action, 'CLOSE', 'LONG 청산가 통과를 놓쳤다');
    const short = checkPositionGuard(base({ side: 'SHORT', entryPrice: null as any,
      liquidationPrice: 100_500, markPrice: 100_600 }));
    eq(short.action, 'CLOSE', 'SHORT 청산가 통과를 놓쳤다');
  });

  test('진입가를 못 읽어도 다른 사고는 그대로 잡는다', () => {
    const v = checkPositionGuard(base({ entryPrice: 0, marginType: 'cross' }));
    eq(v.action, 'CLOSE');
    assert(v.faults.some(f => f.code === 'MARGIN_MODE_CHANGED'), v.faults.map(f => f.code).join(','));
  });

  // 청산가 도달 여부는 초기 거리로 나누지 않아도 판정할 수 있다.
  // 진입가와 청산가가 같으면 initialDist=0이지만 현재가 증거는 그대로다.
  for (const side of ['LONG', 'SHORT'] as const) {
    for (const crossed of [false, true]) {
      test(`${side}: 초기 거리가 0이어도 청산가 ${crossed ? '통과' : '도달'}를 놓치지 않는다`, () => {
        const markPrice = 100_000 + (crossed ? (side === 'LONG' ? -1 : 1) : 0);
        const v = checkPositionGuard(base({ side, entryPrice: 100_000,
          liquidationPrice: 100_000, markPrice }));
        eq(v.action, 'CLOSE', `${side} mark=${markPrice}: ${v.reason}`);
        eq(v.faults.filter(f => f.code === 'LIQUIDATION_PROXIMITY').length, 1,
          '같은 청산가 도달을 중복으로 적었다');
      });
    }
  }

  test('초기 거리가 0이어도 청산가를 지나지 않았다면 기존 판정을 유지한다', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const v = checkPositionGuard(base({ side, entryPrice: 100_000,
        liquidationPrice: 100_000, markPrice: side === 'LONG' ? 100_001 : 99_999 }));
      eq(v.action, 'NONE');
      eq(v.faults.length, 0);
    }
  });

  test('초기 거리가 0이어도 현재가를 모르면 청산가 도달을 단정하지 않는다', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      for (const markPrice of [null, NaN, 0]) {
        const v = checkPositionGuard(base({ side, entryPrice: 100_000,
          liquidationPrice: 100_000, markPrice }));
        eq(v.action, 'ALERT');
        assert(v.faults.some(f => f.code === 'MARK_PRICE_UNKNOWN'));
        assert(!v.faults.some(f => f.code === 'LIQUIDATION_PROXIMITY'));
      }
    }
  });

  console.log('[포지션 보호 — 방향으로는 닫지 않는다]');

  test('이상 없으면 아무것도 하지 않는다', () => {
    const v = checkPositionGuard(base());
    eq(v.action, 'NONE');
    eq(v.faults.length, 0);
  });

  test('불리하게 움직였어도 청산가에서 멀면 닫지 않는다', () => {
    // 초기 거리 500 중 150 소진(30%) — 남은 70%
    const v = checkPositionGuard(base({ markPrice: 99_850 }));
    eq(v.action, 'NONE', '방향이 흔들렸다는 이유로 닫으려 한다: ' + v.reason);
  });

  test('유리하게 움직여도 아무 조치를 하지 않는다', () => {
    const v = checkPositionGuard(base({ markPrice: 103_000 }));
    eq(v.action, 'NONE');
  });

  console.log('[기술적 사고에는 반응한다]');

  test('청산가에 근접하면 닫는다', () => {
    // 초기 거리 500 중 350 소진 — 남은 30% (기본 임계 35% 이하)
    const v = checkPositionGuard(base({ markPrice: 99_650 }));
    eq(v.action, 'CLOSE');
    assert(v.faults.some(f => f.code === 'LIQUIDATION_PROXIMITY'), '청산 근접이 잡히지 않았다');
  });

  test('Mark Price가 청산가를 지났으면 닫는다', () => {
    const v = checkPositionGuard(base({ markPrice: 99_400 }));
    eq(v.action, 'CLOSE');
  });

  test('마진 모드가 Cross면 닫는다', () => {
    const v = checkPositionGuard(base({ marginType: 'cross' }));
    eq(v.action, 'CLOSE');
    assert(v.faults.some(f => f.code === 'MARGIN_MODE_CHANGED'), 'Cross 감지 실패');
  });

  test('보호주문이 사라지면 닫는다', () => {
    const v = checkPositionGuard(base({ hasProtectiveStop: false }));
    eq(v.action, 'CLOSE');
    assert(v.faults.some(f => f.code === 'PROTECTIVE_ORDER_LOST'), '보호주문 소실 감지 실패');
  });

  test('보호주문 소실을 알림만으로 낮출 수 있다', () => {
    const v = checkPositionGuard(base({ hasProtectiveStop: false }), { closeOnMissingStop: false });
    eq(v.action, 'ALERT', '설정을 무시하고 청산하려 한다');
  });

  test('거래소 연결이 끊기면 알림만 — 주문이 나가지 않으므로', () => {
    const v = checkPositionGuard(base({ exchangeReachable: false }));
    eq(v.action, 'ALERT', '연결이 끊겼는데 청산을 시도하려 한다');
    assert(v.reason.includes('수동'), '수동 확인 안내가 없다');
  });

  test('Mark Price 급변은 경고로만 잡는다', () => {
    const v = checkPositionGuard(base({ recentMarks: [100_000, 100_200, 102_000] }));
    assert(v.faults.some(f => f.code === 'MARK_PRICE_SHOCK'), '급변이 감지되지 않았다');
    eq(v.action, 'ALERT', '급변만으로 청산하려 한다 — 방향 판단과 구분되지 않는다');
  });

  console.log('[SHORT 방향]');

  test('SHORT은 위로 갈 때 청산에 가까워진다', () => {
    const short = base({ side: 'SHORT', liquidationPrice: 100_500, markPrice: 100_350 });
    const v = checkPositionGuard(short);
    eq(v.action, 'CLOSE', 'SHORT 청산 근접이 잡히지 않았다');
  });

  test('SHORT이 유리하게(아래로) 가면 조치하지 않는다', () => {
    const short = base({ side: 'SHORT', liquidationPrice: 100_500, markPrice: 97_000 });
    eq(checkPositionGuard(short).action, 'NONE');
  });
}
