// src/lib/journal/journalEntry.test.ts
//
// 이 시험이 막는 것: **계산할 수 없는 일지 거래가 「본전 0원」으로
// 저장되고 승률 분모에 들어가는 것.**
import { readFileSync } from 'fs';
import { join } from 'path';
import { test, eq, assert } from '../../test/harness';
import { journalPnl, journalEntryPnl, journalStats } from './journalEntry';

export function runJournalEntryTests() {
  console.log('[매매일지 손익 — 계산할 수 없으면 0이 아니다]');

  test('가격·수량이 다 있으면 손익을 계산한다 (매수·매도)', () => {
    eq(journalPnl({ side: '매수', entryPrice: '100', exitPrice: '110', size: '5' }).pnl, 50);
    eq(journalPnl({ side: '매수', entryPrice: '100', exitPrice: '110', size: '5' }).pnlPct, 10);
    eq(journalPnl({ side: '매도', entryPrice: '100', exitPrice: '110', size: '5' }).pnl, -50);
    eq(journalPnl({ side: '매도', entryPrice: '100', exitPrice: '110', size: '5' }).pnlPct, -10);
  });

  test('진짜 본전(진입가 = 청산가)은 0이다', () => {
    const r = journalPnl({ side: '매수', entryPrice: '100', exitPrice: '100', size: '1' });
    eq(r.pnl, 0); eq(r.pnlPct, 0);
  });

  test('비었거나 수가 아니거나 0 이하인 칸이 있으면 손익은 null이다', () => {
    const cases: any[] = [
      { side: '매수', entryPrice: '', exitPrice: '110', size: '5' },
      { side: '매수', entryPrice: '100', exitPrice: '', size: '5' },
      { side: '매수', entryPrice: '100', exitPrice: '110', size: '' },
      { side: '매수', entryPrice: '0', exitPrice: '110', size: '5' },
      { side: '매수', entryPrice: '100', exitPrice: '110', size: '-1' },
      { side: '매수', entryPrice: 'abc', exitPrice: '110', size: '5' },
      { side: '매수', entryPrice: true, exitPrice: '110', size: '5' },
      { side: '', entryPrice: '100', exitPrice: '110', size: '5' },
    ];
    for (const c of cases) {
      const r = journalPnl(c);
      eq(r.pnl, null, `${JSON.stringify(c)} 의 손익을 수로 적었다`);
      eq(r.pnlPct, null, `${JSON.stringify(c)} 의 손익률을 수로 적었다`);
    }
  });

  test('예전에 저장된 「가격 없는 0」은 못 읽은 것으로 본다', () => {
    eq(journalEntryPnl({ pnl: 0, entryPrice: 0, exitPrice: 0, size: 0 }), null);
    eq(journalEntryPnl({ pnl: 0, entryPrice: 100, exitPrice: 100, size: 1 }), 0);
    eq(journalEntryPnl({ pnl: 1200, entryPrice: 0, exitPrice: 0, size: 0 }), 1200);
    eq(journalEntryPnl({ pnl: null }), null);
    eq(journalEntryPnl({ pnl: 'x' }), null);
  });

  test('못 읽은 거래는 승률 분모에 들어가지 않고 합계를 지어내지 않는다', () => {
    const s = journalStats([
      { pnl: 500, entryPrice: 100, exitPrice: 110, size: 50 },
      { pnl: -200, entryPrice: 100, exitPrice: 90, size: 20 },
      { pnl: 0, entryPrice: 0, exitPrice: 0, size: 0 },
      { pnl: null },
    ]);
    eq(s.total, 4); eq(s.known, 2); eq(s.unknown, 2); eq(s.wins, 1);
    eq(s.winRate, 50, '못 읽은 거래가 승률을 끌어내렸다');
    eq(s.totalPnl, null, '못 읽은 줄이 있는데 합계를 적었다');
  });

  test('다 읽으면 합계를 적고, 아무것도 못 읽으면 승률은 null이다', () => {
    eq(journalStats([{ pnl: 300, entryPrice: 1, exitPrice: 2, size: 300 }]).totalPnl, 300);
    eq(journalStats([]).totalPnl, 0);
    eq(journalStats([{ pnl: null }]).winRate, null);
    eq(journalStats(null).total, 0);
  });

  test('일지 화면은 이 정본을 쓴다 — 못 읽은 손익을 0으로 세는 식이 없다', () => {
    const src = readFileSync(join(process.cwd(), 'src/components/pages/HistoryPage.tsx'), 'utf8');
    assert(/from '@\/lib\/journal\/journalEntry'/.test(src), 'HistoryPage가 journalEntry 정본을 가져오지 않는다');
    assert(!/return\s*\{\s*pnl:\s*0,\s*pnlPct:\s*0\s*\}/.test(src), '계산할 수 없는 거래를 { pnl: 0 } 으로 돌려준다');
    assert(!/e\.pnl\s*\|\|\s*0/.test(src), '저장된 손익을 `e.pnl || 0` 으로 읽는다');
    assert(!/parseFloat\(form\.(entryPrice|exitPrice|size)\)\s*\|\|\s*0/.test(src), '못 읽은 가격·수량을 0으로 저장한다');
  });
}
