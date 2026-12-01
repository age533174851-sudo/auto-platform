// scripts/test-legacy-paper-unpriced.mjs
//
// `node --test scripts/test-*.mjs` (ci.yml의 글롭)에 자동으로 걸린다.
//
// **시세를 못 받은 보유는 "손익 0"이 아니다.**
//
// 옛 모의 탭(`LOCAL_KRW_PAPER`, 읽기 전용)은 현재가를 못 찾으면 평단을
// 현재가로 대신 썼다. 그러면 보유 행은 `+₩0 (+0.00%)` 초록으로, 상단
// 평가액은 아무 표시 없이 "평단 기준" 값으로 그려졌다 — 확인하지 못한
// 손익을 0으로 적은 것이다(CLAUDE.md: UNKNOWN을 0으로 적지 않는다).
//
// 판단은 `src/lib/paper/engine.ts` 한 곳에 두고, 화면은 그 결과만 그린다.
// 이 시험은 그 파일을 **그대로 컴파일해서** 부른다(복제하지 않는다).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

function load(rel) {
  const file = resolve(root, rel);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(require, module, module.exports);
  return module.exports;
}

const engine = load('src/lib/paper/engine.ts');

const account = {
  cash: 1_000_000,
  initialCash: 2_000_000,
  createdAt: 0,
  orders: [],
  positions: [
    { symbol: 'AAA', name: 'A', qty: 10, avgPrice: 50_000, openedAt: 0 },
    { symbol: 'ZZZ', name: 'Z', qty: 2,  avgPrice: 100_000, openedAt: 0 },
  ],
};
const prices = { AAA: 60_000 };            // ZZZ는 시세가 없다
const lookup = (s) => prices[s] ?? null;

test('시세 없는 보유 행은 손익을 null로 — 0이 아니다', () => {
  const z = engine.holdingMark(account.positions[1], lookup);
  assert.equal(z.priced, false);
  assert.equal(z.pnl, null);
  assert.equal(z.pnlPct, null);
  assert.equal(z.markPrice, null);
  // 평가액은 평단 기준으로만 알 수 있고, 그것이 평단 기준이라는 사실을 함께 든다
  assert.equal(z.value, 200_000);
});

test('시세 있는 보유 행은 그대로 계산한다', () => {
  const a = engine.holdingMark(account.positions[0], lookup);
  assert.equal(a.priced, true);
  assert.equal(a.markPrice, 60_000);
  assert.equal(a.value, 600_000);
  assert.equal(a.pnl, 100_000);
  assert.equal(a.pnlPct, 20);
});

test('0·음수·NaN 시세는 시세로 보지 않는다', () => {
  for (const bad of [0, -1, NaN, Infinity]) {
    const m = engine.holdingMark(account.positions[0], () => bad);
    assert.equal(m.priced, false, `시세 ${bad}`);
    assert.equal(m.pnl, null, `시세 ${bad}`);
  }
});

test('계좌 지표는 시세 못 받은 종목을 이름으로 내보낸다', () => {
  const m = engine.calcMetrics(account, lookup);
  assert.deepEqual(m.unpricedSymbols, ['ZZZ']);
  // 평가액 자체는 평단 기준으로 계속 계산한다 — 대신 위 목록으로 그 사실을 말한다
  assert.equal(m.positionValue, 800_000);
  assert.equal(m.unrealized, 100_000);
});

test('전부 시세가 있으면 목록은 비어 있다', () => {
  const m = engine.calcMetrics(account, (s) => (s === 'ZZZ' ? 90_000 : prices[s]));
  assert.deepEqual(m.unpricedSymbols, []);
});

// ══ 배선 ══
//
// 판단을 만들어 놓고 화면이 안 쓰면 그대로 `+₩0`이 그려진다.
test('옛 모의 탭이 보유 행과 상단 지표에 이 판단을 쓴다', () => {
  const page = readFileSync(resolve(root, 'src/components/pages/PaperTradingPage.tsx'), 'utf8');
  assert.match(page, /\bholdingMark\(/, '보유 행이 holdingMark를 부르지 않는다');
  assert.match(page, /unpricedSymbols/, '상단 지표가 시세 미확인 종목을 말하지 않는다');
  // 보유 행에서 평단을 현재가로 대신 쓰던 폴백이 다시 생기면 안 된다
  assert.doesNotMatch(page, /priceLookup\(p\.symbol\)\s*\?\?\s*p\.avgPrice;\s*\n\s*const value/,
    '보유 행이 다시 평단을 현재가로 대신 쓴다');
});
