// 못 쟀는데 "익절 도달"이라고 적던 자리 (src/lib/autobot/index.ts)
//
// 왜 `scripts/`에 있는가 — 이 모듈은 시험이 **하나도** 없었고,
// `scripts/run-tests.mjs`의 등록표는 열린 PR 92개가 함께 잡고 있다.
// `node --test scripts/test-*.mjs`는 글롭으로 찾으므로 등록 줄이 없다
// (`ci.yml`이 그 글롭을 돌린다). 재배치 충돌을 만들지 않는 쪽을 골랐다.
//
// 기준 SHA 163c3f33 에서 직접 재서 찾은 고장 (화면 기본값 그대로):
//
//   ATR 칸 비움   -> 익절가 100000 · 손절가 100000 (둘 다 진입가)
//                    shouldTakeProfit = true
//                    화면이 "익절 시그널 발동" 을 그린다
//   진입가 칸 비움 -> 손절가 -2500 (음수 가격) · 역시 "익절 도달"
//   calcATR(5봉)  -> 0            (못 쟀는데 0)
//   고가에 NaN 섞인 40봉 -> 1     (못 읽은 봉을 빼고 평균을 냈다)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

/** 이 모듈은 import 가 없는 leaf 다 — 로더가 한 겹으로 끝난다 */
function load(rel) {
  const file = resolve(root, rel);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(require, module, module.exports);
  return module.exports;
}

const { calcATR, calcATRExit } = load('src/lib/autobot/index.ts');

/** 화면의 toNum — 숫자가 아니면 0 을 넘긴다 (AutoBotLabPage.tsx) */
const toNum = v => { const n = Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };

const bars = n => ({
  highs:  Array.from({ length: n }, (_, i) => 101 + i),
  lows:   Array.from({ length: n }, (_, i) => 99 + i),
  closes: Array.from({ length: n }, (_, i) => 100 + i),
});

test('ATR 칸을 비우면 "익절 시그널 발동"을 그리지 않는다', () => {
  const r = calcATRExit({ entryPrice: toNum('100000'), currentPrice: toNum('102000'),
    atr: toNum(''), side: 'long', takeMultiple: toNum('1.2'), stopMultiple: toNum('1.0') });
  assert.equal(r.usable, false);
  assert.equal(r.shouldTakeProfit, false);
  assert.equal(r.shouldStopLoss, false);
  assert.equal(r.takeProfitPrice, null);
  assert.equal(r.stopLossPrice, null);
  assert.match(r.reason, /ATR/);
});

test('진입가를 못 읽으면 음수 손절가를 내지 않는다', () => {
  const r = calcATRExit({ entryPrice: toNum('abc'), currentPrice: toNum('102000'), atr: 2500, side: 'long' });
  assert.equal(r.usable, false);
  assert.equal(r.stopLossPrice, null);
  assert.equal(r.shouldTakeProfit, false);
  assert.match(r.reason, /진입가/);
});

test('배수 칸을 비우면 손익절가를 진입가로 만들지 않는다', () => {
  // `takeMultiple ?? 1.2` 는 0 을 기본값으로 바꾸지 않는다 — 0 은 nullish 가 아니다.
  const r = calcATRExit({ entryPrice: 100000, currentPrice: 102000, atr: 2500,
    side: 'long', takeMultiple: toNum(''), stopMultiple: toNum('') });
  assert.equal(r.usable, false);
  assert.equal(r.takeProfitPrice, null);
  assert.match(r.reason, /배수/);
});

test('값이 다 있으면 예전과 같은 수를 낸다 (기존 동작 유지)', () => {
  const r = calcATRExit({ entryPrice: 100000, currentPrice: 102000, atr: 2500,
    side: 'long', takeMultiple: 1.2, stopMultiple: 1.0 });
  assert.equal(r.usable, true);
  assert.equal(r.takeProfitPrice, 103000);
  assert.equal(r.stopLossPrice, 97500);
  assert.equal(r.shouldTakeProfit, false);   // 102000 < 103000
  assert.equal(r.shouldStopLoss, false);     // 102000 > 97500
  assert.equal(Number(r.unrealizedPct.toFixed(4)), 2);
  assert.equal(r.distanceToTP, 1000);
  assert.equal(r.distanceToSL, 4500);
});

test('숏은 방향이 뒤집힌다', () => {
  const r = calcATRExit({ entryPrice: 100000, currentPrice: 98000, atr: 2500,
    side: 'short', takeMultiple: 1.2, stopMultiple: 1.0 });
  assert.equal(r.usable, true);
  assert.equal(r.takeProfitPrice, 97000);
  assert.equal(r.stopLossPrice, 102500);
  assert.equal(r.shouldTakeProfit, false);   // 98000 > 97000
  assert.equal(Number(r.unrealizedPct.toFixed(4)), 2);
});

test('방향을 못 읽으면 롱으로 가정하지 않는다', () => {
  const r = calcATRExit({ entryPrice: 100000, currentPrice: 102000, atr: 2500, side: 'LONG' });
  assert.equal(r.usable, false);
  assert.match(r.reason, /방향/);
});

test('익절·손절이 동시에 참이 되는 입력이 없다 (ATR 양수에서)', () => {
  for (const side of ['long', 'short']) {
    for (const cur of [1, 50000, 97500, 100000, 102000, 103000, 500000]) {
      const r = calcATRExit({ entryPrice: 100000, currentPrice: cur, atr: 2500, side });
      assert.equal(r.usable, true, `usable 이어야 한다: ${side} ${cur}`);
      assert.ok(!(r.shouldTakeProfit && r.shouldStopLoss),
        `익절·손절이 동시에 참이다: ${side} ${cur}`);
    }
  }
});

test('봉이 모자란 ATR 은 0 이 아니라 null 이다', () => {
  assert.equal(calcATR({ highs: [1,2,3,4,5], lows: [1,1,1,1,1], closes: [1,2,3,4,5] }), null);
  assert.equal(calcATR({ highs: [], lows: [], closes: [] }), null);
  assert.equal(calcATR({ highs: null, lows: null, closes: null }), null);
});

test('못 읽은 봉을 빼고 평균을 내지 않는다 — null 이다', () => {
  const b = bars(40);
  b.highs[39] = Number.NaN;                  // 마지막 봉의 고가를 못 읽었다
  assert.equal(calcATR(b), null);
  const b2 = bars(40);
  b2.closes[20] = Number.NaN;                // 창 안의 종가 하나
  assert.equal(calcATR(b2), null);
});

test('창 밖의 못 읽은 봉은 판정을 막지 않는다', () => {
  // period 20 은 마지막 21봉만 본다. 그 앞이 비어도 ATR 은 나온다.
  const b = bars(40);
  b.highs[0] = Number.NaN;
  const v = calcATR(b);
  assert.ok(v != null && v > 0, `창 밖 결손이 판정을 막았다: ${v}`);
});

test('고가·저가·종가 개수가 다르면 맞춰 자르지 않는다', () => {
  const b = bars(40);
  assert.equal(calcATR({ ...b, lows: b.lows.slice(0, 39) }), null);
});

test('정상 봉의 ATR 은 손계산과 같다', () => {
  // highs = 101+i · lows = 99+i · closes = 100+i -> TR 은 매 봉 2 다
  //   h-l = 2 · |h - pc| = |101+i - (100+i-1)| = 2 · |l - pc| = |99+i - (99+i)| = 0
  assert.equal(calcATR(bars(40)), 2);
  assert.equal(calcATR({ ...bars(21) }), 2);   // period + 1 = 최소
  assert.equal(calcATR({ ...bars(20) }), null); // 한 봉 모자라다
});
