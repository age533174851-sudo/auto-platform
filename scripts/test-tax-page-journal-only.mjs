// scripts/test-tax-page-journal-only.mjs
//
// **세금 화면이 지어낸 수를 사용자의 손익·세금으로 적지 않는다.**
//
// main 9ba32c72 의 `TaxPage.tsx` 는 `YEAR_DATA` 고정 표(2025년 실현손익
// 2,870,000원 · 세율 22% · 거래 47건 · BTC/NVDA/SPY 견본 거래 다섯 줄)에
// 사용자의 일지 손익을 더해 "2025년 순 실현손익 (모의)"와 "예상세금"으로
// 적었다. 일지가 비어 있어도 같은 수가 떴고, CSV 내보내기에도 실렸다.
// 못 읽은 일지 손익은 `Number(e.pnl) || 0` 으로 본전 0원이 됐다.
//
// 이 시험은 사본을 만들지 않는다 — 실제 소스를 컴파일해 돌리고, 화면이
// 그 정본을 부르는지와 고정 표가 사라졌는지를 소스에서 확인한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import Module from 'node:module';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const pick = (base) => existsSync(base + '.ts') ? base + '.ts'
  : existsSync(base + '.tsx') ? base + '.tsx' : base + '/index.ts';
const cache = new Map();
function load(file) {
  if (cache.has(file)) return cache.get(file).exports;
  const src = readFileSync(file, 'utf8');
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
    },
    fileName: file,
  }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod);
  const req = (spec) => {
    if (spec.startsWith('@/')) return load(pick(resolve(ROOT, 'src', spec.slice(2))));
    if (spec.startsWith('.')) return load(pick(resolve(dirname(file), spec)));
    return Module.createRequire(file)(spec);
  };
  new Function('exports', 'require', 'module', '__filename', '__dirname', out)
    (mod.exports, req, mod, file, dirname(file));
  return mod.exports;
}

const TAX_TS = resolve(ROOT, 'src/lib/journal/taxYear.ts');
const PAGE = resolve(ROOT, 'src/components/pages/TaxPage.tsx');
const { journalTaxYear, journalYears } = existsSync(TAX_TS) ? load(TAX_TS) : {};
const pageSrc = readFileSync(PAGE, 'utf8');

test('★ 화면에 고정 손익표·견본 거래가 남아 있지 않다', () => {
  assert.ok(!/const\s+YEAR_DATA\b/.test(pageSrc), 'YEAR_DATA 고정 표가 남아 있다');
  for (const fake of ['1240000', '5480000', '2870000', '2746000']) {
    assert.ok(!pageSrc.includes(fake), `지어낸 실현손익 ${fake} 이 화면 소스에 남아 있다`);
  }
  assert.ok(!/abs\(e\.pnl\|\|0\)\*10/.test(pageSrc.replace(/\s/g, '')),
    '거래 금액을 |손익|×10 으로 지어내던 식이 남아 있다');
});

test('★ 화면이 일지 요약 정본을 부른다 — 따로 세지 않는다', () => {
  assert.match(pageSrc, /from '@\/lib\/journal\/taxYear'/);
  assert.match(pageSrc, /journalTaxYear\(/);
  assert.ok(!/Number\(e\.pnl\)\s*\|\|\s*0/.test(pageSrc), '못 읽은 손익을 0으로 세는 식이 남아 있다');
});

test('★ 계산기 탭이 실제로 열린다 — 만들어 놓고 배선 안 한 상태가 아니다', () => {
  assert.match(pageSrc, /\['calculator',\s*'[^']+'\]/, '탭 목록에 calculator 가 없다');
});

test('일지가 비면 그 해는 거래 0건·합계 0 이고 견본 거래가 없다', () => {
  const s = journalTaxYear([], '2025');
  assert.equal(s.trades, 0);
  assert.equal(s.realized, 0);
  assert.equal(s.rows.length, 0);
  assert.equal(s.winRatePct, null);
});

test('일지 손익만 더한다', () => {
  const s = journalTaxYear([
    { date: '2025-03-02', sym: 'BTC', side: '매수', pnl: 1000 },
    { date: '2025-03-09', sym: 'ETH', side: '매도', pnl: -400 },
    { date: '2025-07-01', sym: 'SOL', side: '매수', pnl: 0 },
    { date: '2024-12-31', sym: 'XRP', side: '매수', pnl: 99999 },
  ], '2025');
  assert.equal(s.trades, 3);
  assert.equal(s.realized, 600);
  assert.equal(s.wins, 1);
  assert.equal(s.losses, 1);
  assert.equal(s.winRatePct, 33);
  assert.equal(s.monthly[2].pnl, 600);
  assert.equal(s.monthly[2].trades, 2);
  assert.equal(s.monthly[6].pnl, 0);
  assert.deepEqual(s.rows.map(r => r.asset), ['BTC', 'ETH', 'SOL']);
  assert.deepEqual(s.rows.map(r => r.side), ['buy', 'sell', 'buy']);
});

test('★ 못 읽은 손익은 본전 0원이 아니다 — 합계를 적지 않는다', () => {
  for (const bad of [null, undefined, '', ' ', 'abc', '0x10', [5], true, NaN, Infinity]) {
    const s = journalTaxYear([
      { date: '2025-05-01', sym: 'BTC', side: '매수', pnl: 500 },
      { date: '2025-05-02', sym: 'ETH', side: '매수', pnl: bad },
    ], '2025');
    assert.equal(s.realized, null, `pnl=${String(bad)} 인데 합계를 적었다`);
    assert.equal(s.unknownPnl, 1);
    assert.equal(s.known, 1);
    assert.equal(s.rows[1].pnl, null, `pnl=${String(bad)} 를 수로 읽었다`);
    assert.equal(s.monthly[4].pnl, null, '못 읽은 줄이 있는 달의 합계를 적었다');
    assert.equal(s.wins, 1);
    assert.equal(s.losses, 0);
    assert.equal(s.winRatePct, 100, '승률은 읽힌 줄로만 센다');
  }
});

test('숫자 글자 손익은 10진 정본대로 읽는다', () => {
  const s = journalTaxYear([{ date: '2025-01-01', sym: 'BTC', side: '매수', pnl: '1200' }], '2025');
  assert.equal(s.realized, 1200);
});

test('깨진 일지(배열 아님·빈 줄)는 던지지 않는다', () => {
  for (const bad of [null, undefined, 'x', {}, [null, 1, 'a']]) {
    const s = journalTaxYear(bad, '2025');
    assert.equal(s.trades, 0);
  }
});

test('해 목록은 일지에 나오는 해와 올해다 — 고정 2023~2025 가 아니다', () => {
  assert.deepEqual(journalYears([], '2026'), ['2026']);
  assert.deepEqual(journalYears([
    { date: '2024-02-01' }, { date: '2025-02-01' }, { date: 'abc' }, { createdAt: '2023-01-01T00:00:00Z' },
  ], '2026'), ['2023', '2024', '2025', '2026']);
});
