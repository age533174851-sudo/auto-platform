// 못 읽은 값이 종목 필터를 통과하고, 못 쟀는데 이격도 100% 를 적던 자리
// (src/lib/autobot/index.ts — `AutoBotLabPage` 가 쓰는 모듈, 라우터에 붙어 있다)
//
// 기준 SHA 5c29f5d2 에서 실제로 돌려서 잰 값:
//
//   filterCandidates(가격 NaN 종목, { minPrice, maxPrice, minMarketCap, minVolume })
//     -> 1개 통과   NaN 과의 비교는 전부 false 라 "조건을 어기지 않았다"가 된다
//   filterCandidates(시총 없는 종목, 같은 기준)
//     -> 1개 통과
//   같은 함수의 재무 필터는 `(a.roe ?? -999)` 로 못 읽은 것을 **제외**한다
//     -> 같은 함수 안에서 방향이 달랐다
//
//   detectPullback({ closes: [100, 101, 102] })
//     -> {"hit":false,"currentPrice":0,"ma":0,"deviation":1,"reason":"데이터 부족"}
//        `deviation: 1` 은 "MA 에 정확히 붙어 있다" 는 판정이고, 화면은
//        그것을 **이격도 100.00%** 로 그린다 (종가 칸을 비우면 그 화면이 된다)
//
//   detectPullback(최근 20봉에 NaN 섞임)
//     -> 역시 deviation 1 · "이격도 100.00% — 진입 조건 외"
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

/** 이 모듈은 import 가 없는 leaf 다 */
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

const { filterCandidates, detectPullback } = load('src/lib/autobot/index.ts');

const ok = {
  symbol: '005930', name: '삼성전자', market: 'KOSPI', price: 78500,
  marketCap: 4.7e14, volume: 1.2e12, roe: 11.2, opMargin: 18.5, debtRatio: 35,
  ma5: 77800, ma20: 75200, ma60: 72100, rsi: 58,
};
const CRIT = { minPrice: 10000, maxPrice: 100000, minMarketCap: 1e12, minVolume: 1e11 };

test('기준을 건 항목을 못 읽으면 통과시키지 않는다', () => {
  assert.equal(filterCandidates([ok], CRIT).length, 1, '정상 종목이 걸러졌다');
  for (const [label, patch] of [
    ['가격 NaN',      { price: Number.NaN }],
    ['가격 없음',      { price: undefined }],
    ['가격 문자열',    { price: '비공개' }],
    ['시총 없음',      { marketCap: undefined }],
    ['시총 NaN',      { marketCap: Number.NaN }],
    ['거래대금 없음',  { volume: undefined }],
  ]) {
    assert.equal(filterCandidates([{ ...ok, ...patch }], CRIT).length, 0, `${label} 이 통과했다`);
  }
});

test('기준을 안 건 항목은 못 읽어도 제외하지 않는다', () => {
  // 사용자가 묻지 않은 것으로 걸러 내면 목록이 조용히 비어 버린다
  const noVolCrit = { minPrice: 10000, maxPrice: 100000 };
  assert.equal(filterCandidates([{ ...ok, volume: undefined, marketCap: undefined }], noVolCrit).length, 1);
});

test('재무 필터의 fail-closed 방향은 그대로다', () => {
  assert.equal(filterCandidates([{ ...ok, roe: undefined }], { minRoe: 10 }).length, 0);
  assert.equal(filterCandidates([{ ...ok, opMargin: undefined }], { minOpMargin: 10 }).length, 0);
  assert.equal(filterCandidates([{ ...ok, debtRatio: undefined }], { maxDebtRatio: 50 }).length, 0);
  assert.equal(filterCandidates([{ ...ok, rsi: undefined }], { rsiMax: 70 }).length, 0);
});

test('정상 기준은 예전과 같이 걸러 낸다', () => {
  assert.equal(filterCandidates([ok], { minPrice: 100000 }).length, 0);       // 너무 싸다
  assert.equal(filterCandidates([ok], { maxPrice: 1000 }).length, 0);         // 너무 비싸다
  assert.equal(filterCandidates([ok], { market: 'KOSDAQ' }).length, 0);
  assert.equal(filterCandidates([ok], { market: 'ALL' }).length, 1);
  assert.equal(filterCandidates([ok], { ma5OverMa20: true }).length, 1);
  assert.equal(filterCandidates([{ ...ok, ma5: 1, ma20: 2 }], { ma5OverMa20: true }).length, 0);
  assert.equal(filterCandidates([ok], {}).length, 1);
  assert.equal(filterCandidates(null, CRIT).length, 0);
});

test('봉이 모자라면 0 · 0 · 1 을 적지 않는다', () => {
  const r = detectPullback({ closes: [100, 101, 102] });
  assert.equal(r.hit, false);
  assert.equal(r.currentPrice, null);
  assert.equal(r.ma, null);
  assert.equal(r.deviation, null, 'deviation 1 은 "MA 에 붙어 있다"는 판정이다');
  assert.match(r.reason, /20/);
});

test('종가를 아예 안 넘겨도 숫자를 내지 않는다', () => {
  for (const input of [{ closes: [] }, { closes: null }, {}]) {
    const r = detectPullback(input);
    assert.equal(r.deviation, null);
    assert.equal(r.hit, false);
  }
});

test('최근 구간에 못 읽은 종가가 섞이면 이격도를 내지 않는다', () => {
  const closes = Array.from({ length: 25 }, (_, i) => (i === 24 ? Number.NaN : 100 + i));
  const r = detectPullback({ closes });
  assert.equal(r.deviation, null);
  assert.equal(r.ma, null);
  assert.match(r.reason, /못 읽은/);
  // 구간 밖(앞쪽)의 결손은 판정을 막지 않는다
  const front = Array.from({ length: 40 }, (_, i) => (i === 0 ? Number.NaN : 100));
  assert.notEqual(detectPullback({ closes: front }).ma, null);
});

test('MA 가 0 이하면 이격도를 1 로 적지 않는다', () => {
  const r = detectPullback({ closes: Array(20).fill(0) });
  assert.equal(r.deviation, null);
  assert.match(r.reason, /0 이하/);
});

test('MA 기간·이격 구간이 수가 아니면 판정하지 않는다', () => {
  assert.equal(detectPullback({ closes: Array(20).fill(100), maPeriod: Number.NaN }).deviation, null);
  assert.equal(detectPullback({ closes: Array(20).fill(100), maPeriod: 0 }).deviation, null);
  assert.equal(detectPullback({ closes: Array(20).fill(100), minDeviation: Number.NaN }).deviation, null);
});

test('값이 다 있으면 예전과 같은 수를 낸다 (기존 동작 유지)', () => {
  // 20봉 전부 100 · 마지막만 96 -> MA 99.8 · 이격 0.9619
  const closes = [...Array(19).fill(100), 96];
  const r = detectPullback({ closes });
  assert.equal(r.hit, true);
  assert.equal(r.ma, 99.8);
  assert.equal(Number(r.deviation.toFixed(4)), 0.9619);
  assert.equal(r.currentPrice, 96);
  // 구간 밖이면 hit 가 아니다
  const flat = Array(20).fill(100);
  const f = detectPullback({ closes: flat });
  assert.equal(f.hit, false);
  assert.equal(f.deviation, 1);          // 진짜로 MA 에 붙어 있는 경우다
  assert.match(f.reason, /진입 조건 외/);
});
