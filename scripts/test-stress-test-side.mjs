// scripts/test-stress-test-side.mjs
//
// **리스크 탭 스트레스 테스트가 숏 연습 포지션을 롱으로 그렸다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// TradingPage는 연습 장부 포지션을 `RiskDashboard`에 넘기면서
// `side: 'long'`을 글자로 박았다. 숏 1개(진입 100 × 10)를 들고
// 「크래시 -60%」를 누르면 +600이어야 하는데 **-600**이 적혔다.
// 바로 옆 연습 포지션 카드는 `p.side`를 읽어 숏을 숏으로 그린다 —
// 같은 포지션을 두 곳이 반대로 읽었다(고장 ②).
//
// 순수 판정은 `src/lib/ui/stressTest.ts`를 그 자리에서 컴파일해 돌리고,
// 배선은 화면 두 파일이 그 정본을 실제로 부르는지 글자로 본다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');

function loadCanon() {
  const file = resolve(ROOT, 'src/lib/ui/stressTest.ts');
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(require, module, module.exports);
  return module.exports;
}

test('★ 숏 연습 포지션은 숏으로 넘긴다 — 크래시에서 이익이다', () => {
  const { practiceStressPositions, stressedPnl } = loadCanon();
  const ps = practiceStressPositions([{ asset: 'BTC', qty: 10, avgPrice: 100, side: 'short' }]);
  assert.equal(ps[0].side, 'short');
  assert.equal(stressedPnl(ps, -60), 600);
});

test('롱과 방향 없는(예전) 포지션은 롱 — 장부와 같은 규칙', () => {
  const { practiceStressPositions, stressedPnl } = loadCanon();
  const ps = practiceStressPositions([
    { asset: 'ETH', qty: 2, avgPrice: 50, side: 'long' },
    { asset: 'XRP', qty: 1, avgPrice: 100 },
  ]);
  assert.deepEqual(ps.map((p) => p.side), ['long', 'long']);
  assert.equal(stressedPnl(ps, -20), -40);
});

test('롱·숏이 섞이면 서로 상쇄한다', () => {
  const { practiceStressPositions, stressedPnl } = loadCanon();
  const ps = practiceStressPositions([
    { asset: 'BTC', qty: 1, avgPrice: 100, side: 'long' },
    { asset: 'ETH', qty: 1, avgPrice: 100, side: 'short' },
  ]);
  assert.equal(stressedPnl(ps, -40), 0);
});

test('배선: TradingPage는 방향을 박지 않고 정본으로 넘긴다', () => {
  const src = readFileSync(resolve(ROOT, 'src/components/pages/TradingPage.tsx'), 'utf8');
  const call = src.match(/<RiskDashboard[^>]*\/>/);
  assert.ok(call, 'RiskDashboard 호출을 찾지 못했습니다');
  assert.ok(!/side\s*:\s*['"]long['"]/.test(call[0]), `방향을 롱으로 박았습니다: ${call[0]}`);
  assert.match(call[0], /practiceStressPositions\(/);
});

test('배선: RiskDashboard는 손익을 정본으로 계산한다', () => {
  const src = readFileSync(resolve(ROOT, 'src/components/pages/SharedUI.tsx'), 'utf8');
  const start = src.indexOf('export function RiskDashboard');
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf('\nexport ', start + 1));
  assert.match(body, /stressedPnl\(/);
  assert.match(body, /stressInvested/);
});
