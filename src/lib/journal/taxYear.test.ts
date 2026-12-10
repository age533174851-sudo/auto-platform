// src/lib/journal/taxYear.test.ts
//
// 이 시험이 막는 것: **손익·세금 화면에 지어낸 숫자가 다시 들어오는 것.**
//
// 예전 `TaxPage`는 2023~2025년마다 고정된 가짜 장부(2025년 실현손익
// 2,870,000원 · 거래 47건 · NVDA/SPY 거래내역 …)를 갖고 있었고, 사용자의
// 매매일지를 그 위에 **더해서** 「순 실현손익」·「예상세금」으로 보여 줬다.
// 일지가 비어 있어도 화면에는 수백만 원의 손익과 세금이 떴고, CSV
// 내보내기에도 그 가짜 거래가 「TRAIGO_2025_손익.csv」로 들어갔다.
import { test, eq, assert } from '../../test/harness';
import { taxYearSummary, taxYearsOf, TAX_RATE_PCT } from './taxYear';

export function runTaxYearTests() {
  console.log('[손익·세금 — 매매일지에서 따라 나온 것만]');

  test('★ 일지가 비어 있으면 손익도 세금도 거래도 없다 — 지어낸 장부를 섞지 않는다', () => {
    for (const y of ['2023', '2024', '2025', '2026']) {
      const s = taxYearSummary([], y);
      eq(s.trades, 0, `${y}년 일지가 비었는데 거래 ${s.trades}건이 나왔다`);
      eq(s.realized, 0, `${y}년 일지가 비었는데 실현손익 ${s.realized}`);
      eq(s.taxEst, 0, `${y}년 일지가 비었는데 예상세금 ${s.taxEst}`);
      eq(s.history.length, 0, `${y}년 일지가 비었는데 거래내역 ${s.history.length}줄`);
      assert(s.monthly.every(m => m.pnl === 0 && m.trades === 0), `${y}년 월별 막대에 지어낸 값이 있다`);
      eq(s.hasData, false, `${y}년 일지가 비었는데 '기록 있음'으로 판정했다`);
    }
  });

  test('★ 실현손익·거래 수·월별 막대는 그 해 일지 합계와 정확히 같다', () => {
    const entries = [
      { sym: 'BTC', side: '매수', date: '2026-03-02', pnl: 120000, entryPrice: 100, size: 2 },
      { sym: 'ETH', side: '매도', date: '2026-03-20', pnl: -30000 },
      { sym: 'SOL', side: '매수', date: '2026-11-05', pnl: 50000 },
      { sym: 'XRP', side: '매수', date: '2025-12-31', pnl: 999999 },   // 다른 해
    ];
    const s = taxYearSummary(entries, '2026');
    eq(s.trades, 3, '다른 해 거래가 섞였다');
    eq(s.realized, 140000, '실현손익이 일지 합계와 다르다');
    eq(s.winTrades, 2, '수익 거래 수');
    eq(s.lossTrades, 1, '손실 거래 수');
    eq(s.monthly[2].pnl, 90000, '3월 막대');
    eq(s.monthly[2].trades, 2, '3월 거래 수');
    eq(s.monthly[10].pnl, 50000, '11월 막대');
    eq(s.monthly.reduce((t, m) => t + m.pnl, 0), s.realized, '월별 합계가 실현손익과 다르다');
    eq(s.taxEst, Math.round(140000 * TAX_RATE_PCT / 100), '예상세금');
  });

  test('★ 일지에 없는 수수료·거래금액을 지어내지 않는다', () => {
    const s = taxYearSummary([
      { sym: 'BTC', side: '매수', date: '2026-01-10', pnl: 10000, entryPrice: 50, size: 3 },
      { sym: 'ETH', side: '매도', date: '2026-01-11', pnl: 5000 },
    ], '2026');
    // 일지에는 수수료 칸이 없다 — 0도 아니고 손익의 0.1%도 아니다.
    eq(s.fee, null, '일지에 없는 수수료를 숫자로 적었다');
    assert(s.history.every(h => h.fee === null), '거래내역 줄에 지어낸 수수료가 있다');
    // 거래금액은 진입가×수량으로만 — 예전에는 |손익|×10을 금액으로 적었다.
    const btc = s.history.find(h => h.asset === 'BTC')!;
    eq(btc.amount, 150, '진입가×수량이 아니다');
    const eth = s.history.find(h => h.asset === 'ETH')!;
    eq(eth.amount, null, '진입가·수량이 없는데 거래금액을 지어냈다');
  });

  test('손실인 해는 세금이 0이다 — 음수 세금(환급)으로 적지 않는다', () => {
    const s = taxYearSummary([{ sym: 'BTC', side: '매수', date: '2026-02-01', pnl: -500000 }], '2026');
    eq(s.realized, -500000, '실현손익');
    eq(s.taxEst, 0, `손실인 해에 예상세금 ${s.taxEst}`);
  });

  test('손익을 읽지 못한 줄은 0원 거래로 세지 않고 뺐다는 사실을 남긴다', () => {
    const s = taxYearSummary([
      { sym: 'BTC', side: '매수', date: '2026-04-01', pnl: 'abc' },
      { sym: 'ETH', side: '매수', date: '2026-04-02', pnl: null },
      { sym: 'SOL', side: '매수', date: '2026-04-03', pnl: 7000 },
    ], '2026');
    eq(s.trades, 1, '손익 없는 줄을 거래로 셌다');
    eq(s.realized, 7000, '실현손익');
    eq(s.skipped, 2, '뺀 줄 수를 남기지 않았다');
  });

  test('연도 목록은 올해와 일지에 있는 해다 — 올해 기록이 고를 수 없는 해에 갇히지 않는다', () => {
    const years = taxYearsOf([{ date: '2024-05-01', pnl: 1 }, { date: 'garbage' }, {}], 2026);
    assert(years.includes('2026'), `올해(2026)가 연도 목록에 없다: ${years.join(',')}`);
    assert(years.includes('2024'), `일지에 있는 해(2024)가 없다: ${years.join(',')}`);
    assert(!years.includes('2023') && !years.includes('2025'), `기록 없는 해가 들어갔다: ${years.join(',')}`);
    eq(years.join(','), [...years].sort().join(','), '연도 목록이 정렬되지 않았다');
  });
}
