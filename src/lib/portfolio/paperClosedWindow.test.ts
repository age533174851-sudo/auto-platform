// src/lib/portfolio/paperClosedWindow.test.ts
//
// 막으려는 것은 **한 응답이 같은 값을 두 부호로 적는 것**이다.
// 실제 라우트에서 나온 모습(청산 50건 · 최근 20건이 전부 패배):
//
//     account.totalPnl = +2000  ·  stats.totalPnl = −1000
//
// 창을 전체로 적는 순간 손익이 뒤집힌다. 그래서 창이 상한에 닿으면
// 전체는 null이고, 창의 값은 창이라는 이름으로만 남는다.
import { test, eq, assert } from '../../test/harness';
import { paperClosedWindowStats, PAPER_CLOSED_WINDOW } from './paperClosedWindow';

/** 청산 한 줄 — 라우트가 DB에서 받는 모양 그대로 */
const row = (pnl: any) => ({ realized_pnl: pnl });

export function runPaperClosedWindowTests() {
  console.log('[모의 청산 창 — 창을 전체로 적지 않는다]');

  test('창이 상한 미만이면 그 조회가 전체다 — 전체값을 적는다', () => {
    const s = paperClosedWindowStats([row(10), row(-4), row(6)], 20);
    eq(s.windowCount, 3);
    eq(s.closedCount, 3);
    eq(s.totalPnl, 12);
    eq(s.winRate, (2 / 3) * 100);
    eq(s.truncatedReason, null);
  });

  test('창이 상한에 닿으면 전체는 null — 창의 줄 수를 청산 횟수로 적지 않는다', () => {
    const s = paperClosedWindowStats([row(10), row(-4), row(6)], 3);
    eq(s.closedCount, null);
    eq(s.totalPnl, null);
    eq(s.winRate, null);
    assert(typeof s.truncatedReason === 'string' && s.truncatedReason.includes('최근 3건'),
      '전체값을 못 적은 이유를 적어야 한다');
  });

  test('전체가 null이어도 창의 값은 창의 이름으로 남는다 — 정보를 버리지 않는다', () => {
    const s = paperClosedWindowStats([row(10), row(-4), row(6)], 3);
    eq(s.windowCount, 3);
    eq(s.windowPnl, 12);
    eq(s.windowWinRate, (2 / 3) * 100);
  });

  test('이유는 전체 실현손익이 어디 있는지 가리킨다', () => {
    const s = paperClosedWindowStats([row(1)], 1);
    assert(String(s.truncatedReason).includes('account.totalPnl'),
      '전체를 모르면 어디를 읽어야 하는지 같이 적어야 한다');
  });

  test('실측 재현: 50건 중 최근 20건(전부 패배)을 받은 창은 −1000을 전체로 적지 않는다', () => {
    const windowRows = Array.from({ length: 20 }, () => row(-50));
    const s = paperClosedWindowStats(windowRows, PAPER_CLOSED_WINDOW);
    eq(s.windowPnl, -1000);     // 창의 사실
    eq(s.totalPnl, null);       // 전체는 이 조회로 모른다 (실제 장부는 +2000)
    eq(s.closedCount, null);    // 20을 청산 횟수로 적지 않는다
    eq(s.winRate, null);        // 0%는 확인된 사실이 아니다
  });

  test('못 읽은 손익이 섞이면 창 합계·창 승률도 null — 0으로 세거나 패배로 세지 않는다', () => {
    const s = paperClosedWindowStats([row(10), row(null), row(-4)], 20);
    eq(s.unknownPnlCount, 1);
    eq(s.windowPnl, null);
    eq(s.windowWinRate, null);
    // 창이 전체였더라도 못 읽은 줄이 있으면 전체 합계도 null이다.
    eq(s.totalPnl, null);
    eq(s.winRate, null);
    eq(s.closedCount, 3);       // 줄 수는 세어진 사실이다
    eq(s.truncatedReason, null);
  });

  test('청산 0건은 합계 0 · 승률 null — 0건의 승률은 0%가 아니다', () => {
    const s = paperClosedWindowStats([], 20);
    eq(s.windowCount, 0);
    eq(s.closedCount, 0);
    eq(s.totalPnl, 0);
    eq(s.winRate, null);
    eq(s.truncatedReason, null);
  });

  test('목록을 못 받으면(null·배열 아님) 0건으로 적지 않는다', () => {
    for (const bad of [null, undefined, 'rows' as any, {} as any]) {
      const s = paperClosedWindowStats(bad, 20);
      eq(s.windowCount, 0);
      // 줄이 없다는 것과 목록을 못 받았다는 것을 이 함수는 구분하지 않는다 —
      // 라우트가 그 앞에서 503으로 끊는다. 여기서는 상한을 못 읽는 쪽만 본다.
      eq(s.truncatedReason, null);
    }
  });

  test('상한을 못 읽으면 전체라고 단정하지 않는다', () => {
    for (const bad of [0, -1, NaN, Infinity, undefined as any, null as any, '20' as any]) {
      const s = paperClosedWindowStats([row(10)], bad as any);
      if (bad === undefined) {
        // 생략은 기본 상한(20)이다 — 못 읽은 것이 아니다.
        eq(s.closedCount, 1);
        eq(s.truncatedReason, null);
        continue;
      }
      eq(s.closedCount, null);
      eq(s.totalPnl, null);
      assert(String(s.truncatedReason).length > 0, `상한 ${String(bad)}: 이유를 적어야 한다`);
    }
  });

  test('줄 수가 상한을 넘으면 전체는 null', () => {
    const s = paperClosedWindowStats([row(1), row(1), row(1)], 2);
    eq(s.closedCount, null);
    eq(s.windowCount, 3);
  });

  test('상한은 라우트와 같은 상수 하나다', () => {
    eq(PAPER_CLOSED_WINDOW, 20);
    const s = paperClosedWindowStats(Array.from({ length: 20 }, () => row(1)));
    eq(s.closedCount, null);    // 기본 상한에 닿았다
    eq(s.windowCount, 20);
  });
}
