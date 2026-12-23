// scripts/test-tax-year-no-fabricated.mjs
//
// **세금 리포트가 지어낸 거래를 사용자의 실현손익·거래내역·CSV에 더했다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// TaxPage 는 연도마다 하드코딩된 `YEAR_DATA`(2025년 실현손익 2,870,000원 ·
// 47건 · "NVDA 주식CFD +54,000" 같은 거래 다섯 줄)를 두고, 그 위에 사용자의
// 매매일지(`tg_journal_v1`)를 **더해서** 보여 줬다. 그래서
//
//   · 매매일지가 비어 있어도 "2025년 순 실현손익 +2,746,000" 이 떴고
//     「거래 기록이 없습니다」는 한 번도 나오지 않았다(`base.trades > 0`).
//   · 「CSV 다운로드」가 사용자가 한 적 없는 거래를 「TRAIGO_2025_손익.csv」
//     로 내려 줬다 — 세금 자료라는 이름으로.
//   · 일지 줄의 금액은 `|손익| × 10`, 수수료는 `|손익| × 0.001` 로 지어냈다.
//   · 연도 버튼이 2023·2024·2025 로 고정이라 올해(2026) 일지는 볼 수 없었다.
//
// 순수 판정은 `src/lib/ui/taxYearSummary.ts` 를 그 자리에서 컴파일해 돌리고,
// 배선은 화면이 그 정본을 실제로 부르는지 글자로 본다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const CANON = resolve(ROOT, 'src/lib/ui/taxYearSummary.ts');
const PAGE = resolve(ROOT, 'src/components/pages/TaxPage.tsx');

function loadCanon() {
  assert.ok(existsSync(CANON), 'src/lib/ui/taxYearSummary.ts 가 없습니다');
  const js = ts.transpileModule(readFileSync(CANON, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: CANON,
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(require, module, module.exports);
  return module.exports;
}

test('★ 매매일지가 비어 있으면 거래 0건 · 손익 0 · 「기록 없음」이다 — 지어낸 연도 자료가 없다', () => {
  const { taxYearSummary } = loadCanon();
  for (const year of ['2023', '2024', '2025', '2026']) {
    const s = taxYearSummary([], year);
    assert.equal(s.hasData, false, `${year}`);
    assert.equal(s.trades, 0);
    assert.equal(s.realized, 0);
    assert.equal(s.history.length, 0);
    assert.equal(s.monthly.length, 12);
    assert.ok(s.monthly.every((m) => m.pnl === 0 && m.trades === 0));
  }
});

test('★ 합계는 그 해의 일지 줄로만 만든다', () => {
  const { taxYearSummary } = loadCanon();
  const entries = [
    { id: 'a', sym: 'BTC', side: '매수', entryPrice: 100, exitPrice: 110, size: 2, pnl: 20, date: '2026-03-05' },
    { id: 'b', sym: 'ETH', side: '매도', entryPrice: 50, exitPrice: 55, size: 1, pnl: -5, date: '2026-03-20' },
    { id: 'c', sym: 'SOL', side: '매수', entryPrice: 10, exitPrice: 12, size: 1, pnl: 2, date: '2025-12-31' },
  ];
  const s = taxYearSummary(entries, '2026');
  assert.equal(s.hasData, true);
  assert.equal(s.trades, 2);
  assert.equal(s.winTrades, 1);
  assert.equal(s.lossTrades, 1);
  assert.equal(s.realized, 15);
  assert.equal(s.monthly[2].pnl, 15);
  assert.equal(s.monthly[2].trades, 2);
  assert.deepEqual(s.history.map((h) => h.asset), ['BTC', 'ETH']);
  // 금액은 진입가 × 수량. |손익| × 10 이 아니다.
  assert.equal(s.history[0].amount, 200);
  // 일지에는 수수료 칸이 없다 — 지어내지 않는다.
  assert.equal(s.history[0].fee, null);
  assert.equal(s.fee, null);
});

test('★ 손익을 모르는 줄은 0원 본전으로 세지 않는다', () => {
  const { taxYearSummary } = loadCanon();
  const s = taxYearSummary([
    { sym: 'BTC', pnl: null, date: '2026-01-02' },
    { sym: 'ETH', pnl: '', date: '2026-01-03' },
    { sym: 'XRP', pnl: 'abc', date: '2026-01-04' },
    { sym: 'SOL', pnl: 7, date: '2026-01-05' },
  ], '2026');
  assert.equal(s.trades, 4);
  assert.equal(s.unknownPnl, 3);
  assert.equal(s.realized, 7);
  assert.equal(s.winTrades, 1);
  assert.equal(s.lossTrades, 0);
  assert.equal(s.history.filter((h) => h.pnl == null).length, 3);
});

test('예상 세금은 손실에서 음수가 되지 않는다', () => {
  const { taxYearSummary } = loadCanon();
  const s = taxYearSummary([{ sym: 'BTC', pnl: -1000, date: '2026-02-01' }], '2026');
  assert.equal(s.realized, -1000);
  assert.equal(s.taxEst, 0);
  const g = taxYearSummary([{ sym: 'BTC', pnl: 1000, date: '2026-02-01' }], '2026');
  assert.equal(g.taxEst, 220);
});

test('목록이 아닌 저장값·깨진 줄에도 멈추지 않는다', () => {
  const { taxYearSummary } = loadCanon();
  for (const bad of [null, undefined, {}, 'x', 3]) {
    assert.equal(taxYearSummary(bad, '2026').trades, 0);
  }
  assert.equal(taxYearSummary([null, 3, 'x', { pnl: 5 }], '2026').trades, 0);
});

test('★ 연도 버튼에 올해가 있다 — 일지에 있는 해도 들어간다', () => {
  const { taxYearOptions } = loadCanon();
  assert.deepEqual(taxYearOptions([], 2026), ['2024', '2025', '2026']);
  assert.deepEqual(
    taxYearOptions([{ date: '2021-05-01' }, { createdAt: '2026-01-01T00:00:00Z' }, { date: 'junk' }], 2026),
    ['2021', '2024', '2025', '2026']);
});

test('★ 배선: 화면은 정본을 부르고 지어낸 연도 자료를 들고 있지 않다', () => {
  const src = readFileSync(PAGE, 'utf8');
  assert.ok(/from\s+'@\/lib\/ui\/taxYearSummary'/.test(src), 'TaxPage 가 taxYearSummary 를 import 하지 않습니다');
  assert.ok(/taxYearSummary\(/.test(src), 'TaxPage 가 taxYearSummary 를 부르지 않습니다');
  assert.ok(/taxYearOptions\(/.test(src), 'TaxPage 가 taxYearOptions 를 부르지 않습니다');
  assert.ok(!/YEAR_DATA/.test(src), 'TaxPage 에 하드코딩 연도 자료(YEAR_DATA)가 남아 있습니다');
  assert.ok(!/\['2023','2024','2025'\]/.test(src), '연도 버튼이 2023·2024·2025 로 고정돼 있습니다');
  assert.ok(!/Math\.abs\(e\.pnl\|\|0\)\*10/.test(src), '일지 금액을 |손익|×10 으로 지어냅니다');
});
