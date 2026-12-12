// scripts/test-paper-sell-number-canon.mjs
//
// **모의 매도에서 "얼마를 팔라는 것인지" 읽는 일은 정본 하나로 한다.**
//
// `sellAmountOf` 는 서버(`/api/paper/sell`)와 화면(`sellPlan`→`useSellForm`)이
// **같이 쓰는 한 곳**이다. 예전에는 그 안에서 `Number(body.percent)` ·
// `Number(body.quantity)` 로 읽었다. `Number()` 는 수가 아닌 것도 수로 만들어서
// 사용자가 적은 적 없는 양이 팔렸다 (main ee08802a 에서 실제로 돌려 잼):
//
//   { percent: '0b1100100' } → 비율 100 → 전량 매도
//   { percent: '0o144' }     → 비율 100 → 전량 매도
//   { percent: [100] }       → 비율 100 → 전량 매도
//   { percent: '0x32' }      → 비율 50
//   { quantity: '0x10' }     → 16개
//   { quantity: [50] }       → 50개
//
// 화면 수량 칸은 `inputMode="decimal"` 이지만 그것은 자판 힌트라서 붙여넣기를
// 막지 않는다. 그래서 `0x10` 을 넣으면 `sellGate` 가 `ready: true` 를 줬다.
//
// 이 시험은 **사본을 만들지 않는다** — 실제 소스를 컴파일해 돌리고, 능력 판정도
// 화면이 부르는 `orderCapability` 를 그대로 쓴다.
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

const REQUEST_TS = resolve(ROOT, 'src/lib/engine/paperSellRequest.ts');
const { sellAmountOf, sellAmountFailed } = load(REQUEST_TS);
const { sellRequestOf, sellGate } = load(resolve(ROOT, 'src/lib/trading/sellPlan.ts'));
const { orderCapability } = load(resolve(ROOT, 'src/lib/trading/capability.ts'));

/** 보유 100개. 진법 글자가 통과하면 여기서 몇 개가 팔리는지 보인다. */
const HOLDING = { market: 'SPOT', symbol: 'BTCUSDT', quantity: 100, avgPrice: 50000 };
/** 능력 판정은 화면이 부르는 그 함수로 받는다 — 상수로 적으면 사본이 된다. */
const SUPPORTED = orderCapability('SPOT', 'PARTIAL_CLOSE');

// ───────────────────────────── ① 비율 ─────────────────────────────

test('★ 진법 글자 비율이 전량 매도가 되지 않는다', () => {
  for (const [raw, wasBefore] of [
    ['0b1100100', 100], ['0o144', 100], ['0x64', 100], ['0x32', 50],
  ]) {
    const a = sellAmountOf({ percent: raw });
    assert.ok(sellAmountFailed(a), `percent='${raw}' 는 거부돼야 합니다 (예전엔 ${wasBefore})`);
    assert.equal(a.code, 'BAD_PERCENT');
  }
});

test('★ 배열·객체 비율이 전량 매도가 되지 않는다', () => {
  for (const raw of [[100], ['100'], [25], { v: 25 }]) {
    const a = sellAmountOf({ percent: raw });
    assert.ok(sellAmountFailed(a), `percent=${JSON.stringify(raw)} 는 거부돼야 합니다`);
    assert.equal(a.code, 'BAD_PERCENT');
  }
});

test('못 읽은 비율과 범위를 벗어난 비율의 사유가 다르다', () => {
  const unreadable = sellAmountOf({ percent: '0x32' });
  const outOfRange = sellAmountOf({ percent: 101 });
  assert.ok(sellAmountFailed(unreadable) && sellAmountFailed(outOfRange));
  assert.match(unreadable.reason, /수로 읽지 못했습니다/);
  assert.match(outOfRange.reason, /0보다 크고 100 이하/);
  assert.notEqual(unreadable.reason, outOfRange.reason);
});

test('정상 비율은 그대로 통과한다 (대조군)', () => {
  for (const [raw, want] of [[25, 25], ['25', 25], [' 25 ', 25], [100, 100], ['1e2', 100], [0.5, 0.5]]) {
    const a = sellAmountOf({ percent: raw });
    assert.ok(!sellAmountFailed(a), `percent=${JSON.stringify(raw)} 는 통과해야 합니다`);
    assert.equal(a.percent, want);
    assert.equal(a.quantity, null);
  }
});

test('0%·음수·101%·글자는 여전히 거부한다 (대조군)', () => {
  for (const raw of [0, -1, 101, 1000, 'abc', '25원', '', '  ']) {
    const body = { percent: raw };
    const a = sellAmountOf(body);
    assert.ok(sellAmountFailed(a), `percent=${JSON.stringify(raw)} 는 거부돼야 합니다`);
  }
});

// ───────────────────────────── ② 수량 ─────────────────────────────

test('★ 진법 글자 수량이 주문이 되지 않는다', () => {
  for (const [raw, wasBefore] of [['0x10', 16], ['0b1010', 10], ['0o12', 10], ['0x64', 100]]) {
    const a = sellAmountOf({ quantity: raw });
    assert.ok(sellAmountFailed(a), `quantity='${raw}' 는 거부돼야 합니다 (예전엔 ${wasBefore}개)`);
    assert.equal(a.code, 'BAD_QUANTITY');
  }
});

test('★ 배열·객체 수량이 주문이 되지 않는다', () => {
  for (const raw of [[50], ['0.5'], [1, 2], { v: 1 }]) {
    const a = sellAmountOf({ quantity: raw });
    assert.ok(sellAmountFailed(a), `quantity=${JSON.stringify(raw)} 는 거부돼야 합니다`);
    assert.equal(a.code, 'BAD_QUANTITY');
  }
});

test('못 읽은 수량과 0 이하 수량의 사유가 다르다', () => {
  const unreadable = sellAmountOf({ quantity: '0x10' });
  const notPositive = sellAmountOf({ quantity: -0.1 });
  assert.ok(sellAmountFailed(unreadable) && sellAmountFailed(notPositive));
  assert.match(unreadable.reason, /수로 읽지 못했습니다/);
  assert.match(notPositive.reason, /0보다 커야 합니다/);
  assert.notEqual(unreadable.reason, notPositive.reason);
});

test('정상 수량은 그대로 통과한다 (대조군)', () => {
  for (const [raw, want] of [[0.5, 0.5], ['0.5', 0.5], [' 0.5 ', 0.5], ['1e2', 100], ['.5', 0.5]]) {
    const a = sellAmountOf({ quantity: raw });
    assert.ok(!sellAmountFailed(a), `quantity=${JSON.stringify(raw)} 는 통과해야 합니다`);
    assert.equal(a.quantity, want);
    assert.equal(a.percent, null);
  }
});

// ─────────────────── ③ 안 보낸 칸 / 둘 다 (대조군) ───────────────────

test('빈 문자열은 "안 보낸 것"이다 — 0으로 읽지 않는다 (대조군)', () => {
  const a = sellAmountOf({ percent: 25, quantity: '' });
  assert.ok(!sellAmountFailed(a), '빈 문자열은 안 보낸 것입니다');
  assert.equal(a.percent, 25);
});

test('boolean 은 값이 아니다 (대조군)', () => {
  const a = sellAmountOf({ quantity: true, percent: 50 });
  assert.ok(!sellAmountFailed(a), 'boolean 은 값이 아닙니다');
  assert.equal(a.percent, 50);
});

test('둘 다 / 둘 다 아님은 AMBIGUOUS (대조군)', () => {
  for (const body of [{}, { percent: 25, quantity: 0.5 }, { percent: null, quantity: null }]) {
    const a = sellAmountOf(body);
    assert.ok(sellAmountFailed(a), `${JSON.stringify(body)} 는 거부돼야 합니다`);
    assert.equal(a.code, 'AMBIGUOUS');
  }
});

// ───────────── ④ 화면 경로 — 수량 칸에 적은 그대로 ─────────────

const screen = (quantityText) => {
  const request = sellRequestOf({ mode: 'QUANTITY', percent: null, quantityText });
  const gate = sellGate({
    supported: SUPPORTED, holdingRead: true, holding: HOLDING, request,
  });
  return { gate, sold: request.ok ? request.quantity : null };
};

test('★ 수량 칸의 진법 글자는 매도 준비 완료가 되지 않는다', () => {
  for (const [typed, wasBefore] of [['0x10', 16], ['0b1010', 10], ['0o12', 10]]) {
    const { gate, sold } = screen(typed);
    assert.equal(gate.ready, false, `수량칸 "${typed}" 는 열려선 안 됩니다 (예전엔 ${wasBefore}개)`);
    assert.equal(sold, null);
    assert.equal(gate.block, 'NO_AMOUNT');
    assert.match(gate.reason, /수로 읽지 못했습니다/);
  }
});

test('수량 칸의 정상 입력은 그대로 열린다 (대조군)', () => {
  for (const [typed, want] of [['0.5', 0.5], ['100', 100], ['1e2', 100], [' 2 ', 2]]) {
    const { gate, sold } = screen(typed);
    assert.equal(gate.ready, true, `수량칸 "${typed}" 는 열려야 합니다`);
    assert.equal(sold, want);
    assert.equal(gate.block, 'NONE');
  }
});

test('수량 칸이 비어 있으면 "아직 안 골랐다"로 남는다 (대조군)', () => {
  const { gate } = screen('');
  assert.equal(gate.ready, false);
  assert.equal(gate.block, 'NO_AMOUNT');
  assert.match(gate.reason, /얼마나 팔지 정하세요/);
});

test('보유보다 많은 수량은 여전히 OVERSELL 로 막는다 (대조군)', () => {
  const { gate } = screen('101');
  assert.equal(gate.ready, false);
  assert.equal(gate.block, 'OVERSELL');
});

// ───────────────── ⑤ 소스 앵커 — 정본을 쓰는지 ─────────────────
//
// 주석은 먼저 지운다. 주석에 적힌 글자가 앵커를 대신하면, 코드가 되돌아가도
// 시험이 통과한다.

const codeOf = (file) => readFileSync(file, 'utf8')
  .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('★ paperSellRequest 가 정본 positionAmountOrNull 을 쓴다', () => {
  const code = codeOf(REQUEST_TS);
  assert.match(code, /import \{ positionAmountOrNull \} from '\.\/closeEvidence'/);
  assert.match(code, /positionAmountOrNull\(body\.percent\)/);
  assert.match(code, /positionAmountOrNull\(body\.quantity\)/);
});

test('★ 수를 읽는 자리에 Number\\(\\) 가 다시 생기지 않는다', () => {
  const code = codeOf(REQUEST_TS);
  assert.doesNotMatch(code, /Number\(body\.percent\)/);
  assert.doesNotMatch(code, /Number\(body\.quantity\)/);
});

test('★ "못 읽음" 관문의 조건이 살아 있다 (본문만 보면 if(false) 로 죽여도 통과한다)', () => {
  const code = codeOf(REQUEST_TS);
  // 비율·수량 각각 `== null` 관문이 하나씩
  const nullGates = code.match(/if \((?:p|q) == null\) \{/g) ?? [];
  assert.equal(nullGates.length, 2, '비율·수량의 못 읽음 관문이 각각 하나씩 있어야 합니다');
  assert.match(code, /if \(p <= 0 \|\| p > 100\) \{/);
  assert.match(code, /if \(q <= 0\) \{/);
});
