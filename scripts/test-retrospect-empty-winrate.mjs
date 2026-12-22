// 「AI 매매 복기」 카드가 거래 0건에 **승률 0%**를 빨간색으로 적던 것.
//
// 왜 틀렸나
// ─────────
// 거래가 하나도 없으면 승률은 **모르는 것**이다. 0%는 "전부 졌다"는 뜻이고,
// 카드는 50% 미만을 빨간색으로 칠한다. 모의매매를 막 시작한 사용자는
// "분석 매매 0건 · 승률 0%(빨강) · 평균 손익 —"를 본다.
//
// 같은 카드의 '평균 손익' 칸은 #698에서 이미 0건이면 null('—')로 바뀌었다.
// 승률 칸만 남아 있었다 — "경로가 둘인데 한쪽만 고침"이다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('module');
const root = resolve(import.meta.dirname, '..');

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (req.startsWith('@/')) req = join(root, 'src', req.slice(2));
  return origResolve.call(this, req, parent, ...rest);
};
for (const ext of ['.ts', '.tsx']) {
  Module._extensions[ext] = function (mod, filename) {
    mod._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
      fileName: filename,
    }).outputText, filename);
  };
}
const { analyzeTrades, ordersToClosedTrades } = require(resolve(root, 'src/lib/autotrade/retrospect.ts'));

test('★★ 거래 0건의 승률은 0%가 아니라 모름(null)이다', () => {
  const r = analyzeTrades([]);
  assert.equal(r.totalTrades, 0);
  assert.equal(r.winRate, null, `거래 0건의 승률을 ${r.winRate}로 적었다 — "전부 졌다"로 읽힌다`);
});

test('★ 손익이 전부 깨진(NaN) 거래만 있으면 승률도 모름이다', () => {
  const r = analyzeTrades([
    { ts: 1, symbol: 'A', realized: NaN },
    { ts: 2, symbol: 'B', realized: NaN },
  ]);
  assert.equal(r.totalTrades, 0);
  assert.equal(r.winRate, null);
  assert.equal(r.avgPnl, null);
});

test('★ 매도 기록이 없는 모의 장부(매수만)도 승률을 지어내지 않는다', () => {
  const closed = ordersToClosedTrades([{ ts: 1, side: 'buy', symbol: 'BTC', price: 1 }]);
  assert.equal(analyzeTrades(closed).winRate, null);
});

test('대조군: 실제로 전부 진 거래가 있으면 승률은 진짜 0%다', () => {
  const r = analyzeTrades([
    { ts: 1, symbol: 'A', realized: -10 },
    { ts: 2, symbol: 'A', realized: -20 },
  ]);
  assert.equal(r.winRate, 0);
});

test('대조군: 1승 3패면 25%다 (표본 5건 미만 경로)', () => {
  const r = analyzeTrades([
    { ts: 1, symbol: 'A', realized: 10 },
    { ts: 2, symbol: 'A', realized: -1 },
    { ts: 3, symbol: 'A', realized: -1 },
    { ts: 4, symbol: 'A', realized: -1 },
  ]);
  assert.equal(r.winRate, 25);
});

test('대조군: 5건 이상 분석 경로에서도 승률은 숫자다', () => {
  const t0 = Date.UTC(2026, 10, 1);
  const r = analyzeTrades(Array.from({ length: 6 }, (_, i) => ({
    ts: t0 + i * 3_600_000, symbol: 'A', realized: i < 3 ? 10 : -5,
  })));
  assert.equal(r.winRate, 50);
});

// 화면이 null을 숫자로 다시 바꾸지 않는가 — 소스 문자열로 본다.
// (TSX를 그리려면 React 런타임이 필요해 여기서는 배선만 확인한다.)
test('★ 화면은 승률이 null이면 —를 적고 .toFixed를 부르지 않는다', () => {
  const src = readFileSync(resolve(root, 'src/components/TradeRetrospect.tsx'), 'utf8');
  assert.ok(src.includes('result.winRate == null'), '화면이 승률 null을 따로 그리지 않는다');
  assert.ok(!/[^$]\{result\.winRate\.toFixed/.test(src), '화면이 null일 수 있는 승률에 바로 .toFixed를 부른다');
});
