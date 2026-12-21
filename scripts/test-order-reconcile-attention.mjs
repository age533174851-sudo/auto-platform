// scripts/test-order-reconcile-attention.mjs
//
// **주문 대조 결과에서 「사람 확인 필요」와 「못 읽은 건수」를 지우지 않는다.**
//
// 무엇이 있었나 (main 9ba32c72)
// ─────────────────────────────
// `/api/orders/reconcile`은 `ReconcileResult`를 그대로 싣는다 —
// `resolved · stillOpen · stillUnknown · needsAttention`. 그런데 자동매매
// 화면(`AutotradeControl.tsx`)의 두 대조 버튼은
//
//   ① `needsAttention`을 **한 번도 읽지 않았다.** 대조기는 거래소 상태와
//      체결 수량이 모순인 주문을 「열린 주문」으로 두면서 `needs_attention`
//      을 찍고 `needsAttention`을 센다. 화면은 그 건을 「거래소에 아직 열려
//      있음」으로만 적었고, [모두 자동 대조]는 미확정 대조 단계를 OK로
//      적은 뒤 포지션 비교까지 넘어갔다.
//   ② 나머지 건수를 `Number(x) || 0`으로 읽었다. 건수 칸이 비거나 깨지면
//      「남은 미확정 0건」이 되어 「앱에만 있는 주문 확정」 단계가 OK였다.
//      못 읽은 것은 0이 아니다.
//
// 판정은 `src/lib/autotrade/orderReconcileView.ts` 한 곳에 두고, 두 버튼이
// 같은 판정을 쓰는지(배선)도 여기서 본다.
//
// 이 시험은 사본을 만들지 않는다 — 실제 소스를 컴파일해 돌린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import Module from 'node:module';
import ts from 'typescript';
import { stripJsComments } from './lib/strip-comments.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const pick = (base) => existsSync(base + '.ts') ? base + '.ts'
  : existsSync(base + '.tsx') ? base + '.tsx' : base + '/index.ts';
const cache = new Map();
function load(file) {
  if (cache.has(file)) return cache.get(file).exports;
  const out = ts.transpileModule(readFileSync(file, 'utf8'), {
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

const VIEW_TS = resolve(ROOT, 'src/lib/autotrade/orderReconcileView.ts');
const UI_TSX = resolve(ROOT, 'src/components/AutotradeControl.tsx');
const view = () => load(VIEW_TS).orderReconcileView;

const body = (o = {}) => ({
  ok: true, checked: 3, resolved: 2, stillUnknown: 0, stillOpen: 0, needsAttention: 0, details: [], ...o,
});

test('★ 정본 모듈이 있다', () => {
  assert.ok(existsSync(VIEW_TS), `${VIEW_TS} 가 없습니다`);
});

test('★★ 사람 확인 필요 건은 미확정 대조 단계를 통과로 적지 않는다', () => {
  // 대조기 실제 경로: 거래소가 「열려 있음」이라 답했지만 수량이 모순 →
  // stillOpen++ 와 needsAttention++ 가 함께 오른다.
  const v = view()(true, body({ resolved: 0, stillOpen: 1, needsAttention: 1 }));
  assert.equal(v.requestOk, true);
  assert.equal(v.counts.needsAttention, 1);
  assert.equal(v.matchState, 'FAILED');
  assert.equal(v.blocked, true, '사람이 봐야 할 주문이 있는데 뒤 단계로 넘어갑니다');
  assert.match(v.text, /1건은 사람 확인 필요/);
});

test('★★ 못 읽은 건수는 0이 아니다 — 「남은 미확정 없음」으로 적지 않는다', () => {
  for (const bad of [undefined, null, '', 'abc', true, -1, 1.5, '0x1', []]) {
    const v = view()(true, body({ stillUnknown: bad }));
    assert.equal(v.counts.stillUnknown, null, `stillUnknown=${JSON.stringify(bad)}`);
    assert.notEqual(v.settleState, 'OK', `stillUnknown=${JSON.stringify(bad)} 를 0건으로 읽었습니다`);
    assert.notEqual(v.matchState, 'OK', `stillUnknown=${JSON.stringify(bad)}`);
    assert.equal(v.blocked, true);
    assert.match(v.text, /읽지 못했습니다/);
    assert.doesNotMatch(v.text, /0건 확정/);
  }
});

test('★ needsAttention 칸이 없는 응답도 「확인 필요 없음」으로 읽지 않는다', () => {
  const b = body(); delete b.needsAttention;
  const v = view()(true, b);
  assert.equal(v.counts.needsAttention, null);
  assert.equal(v.blocked, true);
});

test('대조군: 깨끗한 대조는 그대로 통과다', () => {
  const v = view()(true, body({ resolved: 2 }));
  assert.equal(v.matchState, 'OK');
  assert.equal(v.settleState, 'OK');
  assert.equal(v.blocked, false);
  assert.equal(v.text, '대조 완료 — 2건 확정');
});

test('대조군: 문자열 건수도 읽는다', () => {
  const v = view()(true, body({ resolved: '3', stillOpen: '1' }));
  assert.equal(v.counts.resolved, 3);
  assert.equal(v.counts.stillOpen, 1);
  assert.equal(v.blocked, false);
  assert.match(v.text, /1건은 거래소에 아직 열려 있음/);
});

test('대조군: 거래소에도 없는 주문은 예전처럼 확정 단계에서 막힌다', () => {
  const v = view()(true, body({ resolved: 0, stillUnknown: 2 }));
  assert.equal(v.matchState, 'OK');
  assert.equal(v.settleState, 'FAILED');
  assert.equal(v.blocked, true);
  assert.match(v.text, /2건은 거래소에도 없어 아직 모름/);
});

test('대조군: 요청이 실패하면 두 단계 모두 실패다', () => {
  for (const [httpOk, b] of [[false, body()], [true, { ok: false, error: 'x' }], [true, null]]) {
    const v = view()(httpOk, b);
    assert.equal(v.requestOk, false);
    assert.equal(v.matchState, 'FAILED');
    assert.equal(v.settleState, 'FAILED');
    assert.equal(v.blocked, true);
  }
});

test('★ 배선: 두 대조 버튼이 같은 판정을 쓰고 건수를 다시 세지 않는다', () => {
  const src = stripJsComments(readFileSync(UI_TSX, 'utf8'));
  assert.match(src, /from '@\/lib\/autotrade\/orderReconcileView'/);
  const calls = src.match(/orderReconcileView\(/g) ?? [];
  assert.ok(calls.length >= 2, `orderReconcileView 호출이 ${calls.length}건입니다 — 두 버튼 모두 써야 합니다`);
  for (const k of ['resolved', 'stillUnknown', 'stillOpen', 'needsAttention']) {
    assert.doesNotMatch(src, new RegExp(`Number\\(j\\?\\.${k}\\)`), `${k} 를 화면에서 따로 읽습니다`);
    assert.doesNotMatch(src, new RegExp(`j\\?\\.${k} \\?\\? 0`), `${k} 를 화면에서 따로 읽습니다`);
  }
});
