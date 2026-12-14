// scripts/test-journal-pnl-unknown.mjs
//
// **매매일지가 계산하지 못한 손익을 「본전 0」으로 저장·집계하지 않는가.**
//
// 예전 `HistoryPage`의 `computePnl`은 진입가·청산가·수량 중 하나라도
// 비면 `{ pnl: 0, pnlPct: 0 }`을 돌려주고 그것을 장부에 저장했다.
// 가격 없이 적은 일지 한 건이 카드에 「+₩0 · +0%」로 적히고, 승률의
// 분모에 들어가 승률을 깎고(수익 1건 + 가격 미기재 1건 → 50%), 총 PnL
// 에 0 으로 더해졌다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import Module from 'node:module';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const cache = new Map();
const pick = (b) => (existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts');
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  cache.set(file, exports);
  const req = (n) =>
    n.startsWith('@/') ? load(pick(resolve(ROOT, 'src', n.slice(2))))
    : n.startsWith('.') ? load(pick(resolve(dirname(file), n)))
    : Module.createRequire(file)(n);
  new Function('require', 'module', 'exports', '__dirname', js)(req, { exports }, exports, dirname(file));
  return exports;
}
const J = resolve(ROOT, 'src/lib/journal/journalPnl.ts');
const lib = existsSync(J) ? load(J) : {};

test('정본 파일이 있다', () => {
  assert.ok(existsSync(J), 'src/lib/journal/journalPnl.ts 가 없다');
});

// ── 1. 계산하지 못한 손익은 null ──
for (const [label, f] of [
  ['청산가 없음', { side: '매수', entryPrice: '100', exitPrice: '', size: '1' }],
  ['수량 없음', { side: '매수', entryPrice: '100', exitPrice: '110', size: '' }],
  ['진입가 없음', { side: '매도', entryPrice: '', exitPrice: '110', size: '1' }],
  ['진법 글자', { side: '매수', entryPrice: '0x64', exitPrice: '110', size: '1' }],
  ['꼬리 글자', { side: '매수', entryPrice: '100abc', exitPrice: '110', size: '1' }],
  ['음수 수량', { side: '매수', entryPrice: '100', exitPrice: '110', size: '-1' }],
  ['null', null],
]) {
  test(`${label} → 손익 null (0 이 아니다)`, () => {
    const r = lib.journalPnl(f);
    assert.equal(r.pnl, null);
    assert.equal(r.pnlPct, null);
  });
}

// ── 2. 정상 입력은 예전과 같은 값 ──
test('매수 100→110 × 5 = +50 · +10%', () => {
  assert.deepEqual(lib.journalPnl({ side: '매수', entryPrice: '100', exitPrice: '110', size: '5' }),
    { pnl: 50, pnlPct: 10 });
});
test('매도 100→110 × 5 = -50 · -10%', () => {
  assert.deepEqual(lib.journalPnl({ side: '매도', entryPrice: 100, exitPrice: 110, size: 5 }),
    { pnl: -50, pnlPct: -10 });
});
test('같은 가격이면 진짜 본전 0', () => {
  assert.deepEqual(lib.journalPnl({ side: '매수', entryPrice: 100, exitPrice: 100, size: 5 }),
    { pnl: 0, pnlPct: 0 });
});

// ── 3. 통계 — 모르는 건은 분모·합계에서 빠진다 ──
test('수익 1건 + 가격 미기재 1건 → 승률 100%, 50% 가 아니다', () => {
  const s = lib.journalStats([
    { side: '매수', entryPrice: 100, exitPrice: 110, size: 5, pnl: 50 },
    // 예전 장부: 가격 없이 pnl 0 이 저장된 건
    { side: '매수', entryPrice: 0, exitPrice: 0, size: 0, pnl: 0, pnlPct: 0 },
  ]);
  assert.equal(s.total, 2);
  assert.equal(s.known, 1);
  assert.equal(s.unknown, 1);
  assert.equal(s.wins, 1);
  assert.equal(s.winRate, 100);
  assert.equal(s.totalPnl, 50);
});
test('손익을 아는 건이 없으면 승률·총 PnL 은 null (0% · ₩0 이 아니다)', () => {
  const s = lib.journalStats([{ side: '매수', entryPrice: 100, pnl: 0 }]);
  assert.equal(s.winRate, null);
  assert.equal(s.totalPnl, null);
});
test('배열이 아닌 장부 → 0건, 숫자를 지어내지 않는다', () => {
  const s = lib.journalStats({ bad: true });
  assert.equal(s.total, 0);
  assert.equal(s.winRate, null);
  assert.equal(s.totalPnl, null);
});
test('진짜 본전 거래는 분모에 들어간다', () => {
  const s = lib.journalStats([
    { side: '매수', entryPrice: 100, exitPrice: 110, size: 1, pnl: 10 },
    { side: '매수', entryPrice: 100, exitPrice: 100, size: 1, pnl: 0 },
  ]);
  assert.equal(s.known, 2);
  assert.equal(s.winRate, 50);
});

// ── 4. 배선 — 화면이 정본을 쓴다 ──
test('HistoryPage 가 정본을 쓰고 「|| 0」 손익 계산 사본을 두지 않는다', () => {
  const src = readFileSync(resolve(ROOT, 'src/components/pages/HistoryPage.tsx'), 'utf8');
  const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.match(code, /from '@\/lib\/journal\/journalPnl'/, '정본을 import 하지 않는다');
  assert.match(code, /journalStats\(/, '통계를 정본으로 내지 않는다');
  assert.doesNotMatch(code, /parseFloat\([^)]*\)\s*\|\|\s*0/, '못 읽은 수를 0 으로 바꾸는 줄이 남아 있다');
  assert.doesNotMatch(code, /\(e\.pnl\s*\|\|\s*0\)/, '못 읽은 손익을 0 으로 세는 줄이 남아 있다');
});


// 입력은 유한해도 계산·반올림·합산 결과는 넘칠 수 있다.
for (const [label, check] of [
  ['유한한 입력의 손익 곱셈이 넘치면 미상', () => assert.deepEqual(
    lib.journalPnl({ side: '매수', entryPrice: 1, exitPrice: 1e308, size: 1e308 }),
    { pnl: null, pnlPct: null })],
  ['유한한 입력의 수익률 나눗셈이 넘치면 미상', () => assert.deepEqual(
    lib.journalPnl({ side: '매수', entryPrice: 1e-300, exitPrice: 1e308, size: 1e-308 }),
    { pnl: null, pnlPct: null })],
  ['반올림 중간값만 넘치는 큰 유한 수익률은 유지', () => assert.deepEqual(
    lib.journalPnl({ side: '매수', entryPrice: 1, exitPrice: 1e306, size: 1e-306 }),
    { pnl: 1, pnlPct: 1e308 })],
  ['개별 손익은 유한해도 합계가 넘치면 총손익만 미상', () => {
    const e = { side: '매수', entryPrice: 1, exitPrice: 2, size: 1e308, pnl: 1e308 };
    const s = lib.journalStats([e, e]);
    assert.equal(s.known, 2); assert.equal(s.wins, 2); assert.equal(s.winRate, 100);
    assert.equal(s.totalPnl, null);
  }],
  ['진짜 본전은 연산 검사 뒤에도 0', () => assert.deepEqual(
    lib.journalPnl({ side: '매수', entryPrice: 100, exitPrice: 100, size: 1 }),
    { pnl: 0, pnlPct: 0 })],
  ['기존 반올림과 매도 방향은 유지', () => assert.deepEqual(
    lib.journalPnl({ side: '매도', entryPrice: 100, exitPrice: 101.235, size: 2 }),
    { pnl: -2, pnlPct: -1.23 })],
]) test(label, check);
