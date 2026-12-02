// 못 읽은 시각 한 건이 "이 구간을 다 읽었다"를 만들던 자리
// (src/lib/ledger/incomePaging.ts)
//
// 그 파일 머리말이 막으려던 고장이 바로 이것이다:
//
//   실제 1,200건 → 첫 페이지 1,000건 → covered_to = NOW
//   → **나머지 200건은 영원히 안 읽힌다** → "빠진 수수료는 전부 수익으로 보인다"
//
// 기준 SHA 5c29f5d2 에서 상한 5 · 5건 페이지로, 한 건의 시각만 바꿔 실측:
//
//   전부 읽힘    -> order ASCENDING · code ADVANCE  · complete false   (정상)
//   NaN          -> order ASCENDING · code COMPLETE · complete **true**
//   문자열 'x'   -> order ASCENDING · code COMPLETE · complete **true**
//   undefined    -> order ASCENDING · code COMPLETE · complete **true**
//   null         -> Number(null)===0 이라 1970년 시각으로 읽혀 UNORDERED (우연히 안전)
//
// 원인은 `.filter(Number.isFinite)` 다. 구멍을 빼면 길이가 limit - 1 이
// 되어 "포화가 아니다 = 다 읽었다"가 되고, `api/ledger/sync/route.ts` 가
// 그 `complete: true` 로 `covered_to` 를 전진시킨다.
//
// 왜 scripts/ 인가 — 이 모듈의 시험은 `src/lib/ledger/ingestPipeline.test.ts`
// 에 있는데 그 파일을 열린 PR #840 이 잡고 있다. `run-tests.mjs` 등록표도
// 열린 PR 92개가 함께 잡고 있다. `node --test scripts/test-*.mjs` 는
// 글롭으로 찾으므로(ci.yml 이 돌린다) 재배치 충돌을 만들지 않는다.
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

const { pageOrderOf, pageVerdictOf } = load('src/lib/ledger/incomePaging.ts');
const L = 5;
const verdict = times => pageVerdictOf({ times, limit: L, windowFromMs: 0 });

test('상한만큼 꽉 찬 페이지에서 한 건의 시각을 못 읽으면 "다 읽었다"가 아니다', () => {
  for (const [label, bad] of [['NaN', Number.NaN], ["문자열", 'x'],
                              ['undefined', undefined], ['null', null]]) {
    const v = verdict([100, 200, bad, 400, 500]);
    assert.equal(v.complete, false, `${label}: 다 읽었다고 적었다`);
    assert.equal(v.code, 'UNPROVEN', `${label}: ${v.code}`);
    assert.equal(v.order, 'UNKNOWN', `${label}: ${v.order}`);
    assert.equal(v.nextFromMs, null);
    assert.equal(v.provenThroughMs, null);
    assert.match(v.reason, /읽지 못/);
  }
});

test('못 읽은 건 수를 사유에 적는다', () => {
  const v = verdict([100, Number.NaN, 'x', 400, 500]);
  assert.match(v.reason, /5건 중 2건/);
});

test('전부 읽힌 포화 페이지는 예전과 같이 전진한다 (기존 동작 유지)', () => {
  const v = verdict([100, 200, 300, 400, 500]);
  assert.equal(v.order, 'ASCENDING');
  assert.equal(v.code, 'ADVANCE');
  assert.equal(v.complete, false);
  assert.equal(v.nextFromMs, 500);
  assert.equal(v.provenThroughMs, 499);
});

test('포화가 아닌 페이지는 예전과 같이 완전하다', () => {
  const v = verdict([100, 200, 300]);
  assert.equal(v.code, 'COMPLETE');
  assert.equal(v.complete, true);
});

test('pageOrderOf 는 구멍을 빼고 방향을 증명하지 않는다', () => {
  assert.equal(pageOrderOf([100, Number.NaN, 300]), 'UNKNOWN');
  assert.equal(pageOrderOf([500, 'x', 300]), 'UNKNOWN');
  assert.equal(pageOrderOf([100, null, 300]), 'UNKNOWN');
  assert.equal(pageOrderOf([100, undefined, 300]), 'UNKNOWN');
});

test('pageOrderOf 의 기존 판정은 그대로다', () => {
  assert.equal(pageOrderOf([]), 'EMPTY');
  assert.equal(pageOrderOf([5]), 'SINGLE');
  assert.equal(pageOrderOf([1, 2, 3]), 'ASCENDING');
  assert.equal(pageOrderOf([3, 2, 1]), 'DESCENDING');
  assert.equal(pageOrderOf([1, 3, 2]), 'UNORDERED');
  assert.equal(pageOrderOf([7, 7, 7]), 'SINGLE');
  assert.equal(pageOrderOf(null), 'EMPTY');
});

test('UNKNOWN 과 UNORDERED 를 구분한다', () => {
  // UNORDERED 는 "오르내리는 것을 봤다"는 증명이고,
  // UNKNOWN 은 "아무것도 증명하지 못했다"다. 화면·진단이 둘을 같게
  // 적으면 시세 경로를 봐야 하는지 거래소 정렬을 봐야 하는지 모른다.
  assert.equal(pageOrderOf([100, 300, 200]), 'UNORDERED');
  assert.equal(pageOrderOf([100, Number.NaN, 200]), 'UNKNOWN');
  assert.notEqual(verdict([100, 300, 200, 500, 400]).order, 'UNKNOWN');
});

test('상한을 못 읽으면 시각 판정보다 그것이 먼저다 (기존 동작 유지)', () => {
  const v = pageVerdictOf({ times: [1, 2], limit: 0, windowFromMs: 0 });
  assert.equal(v.code, 'UNPROVEN');
  assert.equal(pageVerdictOf({ times: [1, 2], limit: Number.NaN, windowFromMs: 0 }).complete, false);
});
