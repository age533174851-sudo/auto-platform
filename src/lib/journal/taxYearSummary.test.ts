// src/lib/journal/taxYearSummary.test.ts
//
// 손익·세금 탭(`TaxPage`)은 연도별로 **하드코딩한 예시 숫자**
// (2025년 실현손익 2,870,000 · 47건 · 예상세금 …)에 사용자의 매매일지를
// **더해서** "{year}년 순 실현손익"으로 그렸다. 일지가 비어 있어도 화면은
// 수백만 원의 손익과 세금을 보여 줬고, 거래내역에는 하지 않은 거래가
// 섞였으며, CSV 내보내기에도 그대로 실렸다. 일지 행의 금액은 `pnl × 10`,
// 수수료는 `pnl × 0.001`로 **지어냈다.**
import { test, assert, eq } from '../../test/harness';
import { readFileSync, existsSync } from 'node:fs';
import { summarizeJournalYear } from './taxYearSummary';

export function runTaxYearSummaryTests() {
  console.log('[손익·세금 탭 — 일지에 없는 손익을 더하지 않는다]');

  test('★ 일지가 비면 0건이고 손익을 지어내지 않는다', () => {
    const s = summarizeJournalYear([], '2025');
    eq(s.trades, 0);
    eq(s.realized, 0);
    eq(s.history.length, 0);
    eq(s.hasData, false);
  });

  test('★ 실현손익·건수는 그 해 일지 합계 그대로다', () => {
    const s = summarizeJournalYear([
      { date: '2025-03-02', sym: 'BTC', side: '매수', entryPrice: 100, exitPrice: 110, size: 2, pnl: 20 },
      { date: '2025-03-20', sym: 'ETH', side: '매도', entryPrice: 50, exitPrice: 55, size: 1, pnl: -5 },
      { date: '2024-12-31', sym: 'SOL', side: '매수', pnl: 999 },
    ], '2025');
    eq(s.trades, 2);
    eq(s.realized, 15);
    eq(s.winTrades, 1);
    eq(s.lossTrades, 1);
    eq(s.monthly[2].pnl, 15);
    eq(s.monthly[2].trades, 2);
    eq(s.monthly[0].trades, 0);
    eq(s.hasData, true);
  });

  test('★ 금액·수수료는 기록이 없으면 null이다 — pnl에서 지어내지 않는다', () => {
    const s = summarizeJournalYear([
      { date: '2025-01-05', sym: 'BTC', side: '매수', entryPrice: 100, exitPrice: 110, size: 2, pnl: 20 },
      { date: '2025-01-06', sym: 'ETH', side: '매도', pnl: 30 },
    ], '2025');
    eq(s.history[0].amount, 200);          // 진입가 × 수량
    eq(s.history[0].fee, null);            // 일지에 수수료 칸이 없다
    eq(s.history[1].amount, null);         // 진입가·수량이 없으면 모른다
    eq(s.history[1].side, 'sell');
    eq(s.fee, null);
  });

  test('★ 읽지 못한 일지·손익을 0이나 이익으로 세지 않는다', () => {
    for (const bad of [null, undefined, 'x', {}, 42]) {
      eq(summarizeJournalYear(bad, '2025').trades, 0);
    }
    const s = summarizeJournalYear([
      { date: '2025-02-01', sym: 'BTC', pnl: 'abc' },
      { date: '2025-02-02', sym: 'BTC' },
    ], '2025');
    eq(s.trades, 2);
    eq(s.realized, 0);
    eq(s.winTrades, 0);
    eq(s.lossTrades, 0);
    eq(s.unknownPnl, 2);
    eq(s.history[0].pnl, null);
  });

  test('★ 손익·세금 화면이 하드코딩한 연도 예시 숫자를 쓰지 않는다', () => {
    const p = 'src/components/pages/TaxPage.tsx';
    const src = existsSync(p) ? readFileSync(p, 'utf8') : null;
    assert(src != null, `${p}를 읽지 못했습니다 (통과로 적지 않습니다)`);
    assert(!/YEAR_DATA/.test(src!), 'TaxPage에 연도별 예시 숫자(YEAR_DATA)가 남아 있습니다');
    assert(!/2870000|5480000|1240000/.test(src!), 'TaxPage에 지어낸 실현손익 숫자가 남아 있습니다');
    assert(src!.includes('summarizeJournalYear('), 'TaxPage가 일지 집계를 부르지 않습니다');
  });
}
