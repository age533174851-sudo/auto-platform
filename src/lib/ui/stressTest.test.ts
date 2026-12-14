// src/lib/ui/stressTest.test.ts
//
// 막으려는 것: **스트레스 테스트가 숏을 롱으로 계산하는 것.**
//
// 거래 화면 「위험」 탭은 연습 포지션을 `RiskDashboard`로 넘기면서
// 방향을 `side:'long'`으로 박아 넣었다. 연습 장부에는 숏이 있다
// (`reversePaperPosition` · 숏 추가 진입). 그래서 −40% 폭락 시나리오에서
// 숏 100만원이 **−40만원 손실**로 적혔다 — 실제로는 +40만원이다.
//
// 같은 계산이 투자금을 못 읽은 포지션을 **0원으로** 셌다. 일부를 못 읽으면
// 예상 손실이 조용히 작아지고, 전부 못 읽으면 「보유 포지션이 없습니다」가
// 떴다. 못 읽은 것은 0원이 아니다.

import { test, eq, assert } from '../../test/harness';
import { stressView, practiceStressRows } from './stressTest';

export function runStressTestViewTests() {
  console.log('[스트레스 테스트 — 숏을 롱으로, 못 읽은 것을 0원으로 세지 않는다]');

  test('★★ 연습 장부의 숏은 숏으로 넘어간다 — 폭락에서 이익이다', () => {
    const rows = practiceStressRows([
      { asset: 'BTC', qty: 0.01, avgPrice: 100_000_000, side: 'short' },
    ]);
    eq(rows[0].side, 'short', '연습 숏을 롱으로 바꾸면 손익 부호가 뒤집힌다');
    const v = stressView(rows, -40);
    eq(v.pnl, 400_000, '숏 100만원 · −40% → +40만원');
  });

  test('방향이 적히지 않은 예전 포지션은 롱이다 (장부의 기존 규칙과 같다)', () => {
    const rows = practiceStressRows([{ asset: 'ETH', qty: 2, avgPrice: 500_000 }]);
    eq(rows[0].side, 'long');
    eq(stressView(rows, -20).pnl, -200_000);
  });

  test('롱·숏이 섞이면 서로 상쇄한다', () => {
    const rows = practiceStressRows([
      { asset: 'BTC', qty: 1, avgPrice: 1_000_000, side: 'long' },
      { asset: 'ETH', qty: 1, avgPrice: 1_000_000, side: 'short' },
    ]);
    const v = stressView(rows, -10);
    eq(v.pnl, 0);
    eq(v.invested, 2_000_000);
  });

  test('★ 투자금을 못 읽은 포지션은 0원이 아니라 「못 읽음」으로 센다', () => {
    const v = stressView([
      { entryPrice: 1_000_000, qty: 1, side: 'long' },
      { entryPrice: null, qty: 1, side: 'long' },
      { entryPrice: 'abc', qty: 1, side: 'long' },
      { entryPrice: 1_000_000, qty: undefined, side: 'long' },
    ], -20);
    eq(v.count, 4);
    eq(v.unreadable, 3, '못 읽은 세 건이 0원으로 사라지면 안 된다');
    eq(v.invested, 1_000_000);
    eq(v.pnl, -200_000);
  });

  test('★ 전부 못 읽었으면 「보유 없음」이 아니다', () => {
    const v = stressView([{ entryPrice: null, qty: null }], -20);
    eq(v.count, 1);
    eq(v.unreadable, 1);
    assert(v.count > 0, '포지션이 있는데 없다고 적지 않는다');
  });

  test('invested가 수로 적혀 있으면 그것을 쓴다', () => {
    const v = stressView([{ invested: 500_000, side: 'short' }], -10);
    eq(v.invested, 500_000);
    eq(v.pnl, 50_000);
    eq(v.unreadable, 0);
  });

  test('진법 글자를 가격으로 읽지 않는다 (정본 numOrNull)', () => {
    const v = stressView([{ entryPrice: '0x64', qty: 1 }], -10);
    eq(v.unreadable, 1);
    eq(v.invested, 0);
  });

  test('빈 목록 · 목록이 아닌 것', () => {
    eq(stressView([], -20).count, 0);
    eq(stressView(null as any, -20).count, 0);
    eq(practiceStressRows(null as any).length, 0);
  });
}
