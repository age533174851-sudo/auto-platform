// USDT-M 선물 주문 검증이 **진법 글자를 수량·배율·가격으로 만들지 않는가.**
//
// 왜 이 시험이 있는가
// ───────────────────
// `validateOrder` 는 `/api/binance/futures/order` (실주문 경로)가 거래소로
// 나가기 전에 부르는 마지막 방어선이다. 수를 `Number(v)` 로 읽고 있었는데,
// `Number` 는 `'0x5'` 를 5 로, `'0b11'` 을 3 으로, `'0o7'` 을 7 로 읽는다.
// 그 아래 관문(0 이하·상한·정수)은 **바꾼 뒤의 값**만 보므로 그대로 통과했다.
//
// 고치기 전에 실제 함수를 돌려서 본 값:
//
//   quantity: '0x5'           → 5 단위 주문
//   quantity: '0b11'          → 3 단위 주문
//   leverage: '0x64'          → 100배
//   LIMIT price: '0x10'       → 지정가 16
//
// 수 읽기는 정본 하나(`closeEvidence.positionAmountOrNull`)를 쓴다 —
// 현물(#1029)·COIN-M(#1031)과 같은 규칙이다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Module = require('module');
const ts = require('typescript');

Module._extensions['.ts'] = function (mod, filename) {
  const out = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: filename,
  }).outputText;
  mod._compile(out, filename);
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  let r = request;
  if (r.startsWith('@/')) r = path.join(ROOT, 'src', r.slice(2));
  try { return origResolve.call(this, r, parent, ...rest); } catch (e) {
    for (const ext of ['.ts', '/index.ts']) {
      try { return origResolve.call(this, r + ext, parent, ...rest); } catch {}
    }
    throw e;
  }
};

const { validateOrder } = require(path.join(ROOT, 'src/lib/engine/orderValidation.ts'));

const BASE = { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET' };

for (const q of ['0x5', '0X5', '0b11', '0o7', '-0x5', '1e', '5abc']) {
  test(`수량 ${JSON.stringify(q)} 은 수가 아니다 — 주문을 만들지 않는다`, () => {
    const r = validateOrder({ ...BASE, quantity: q });
    assert.equal(r.ok, false, `수량 ${q} 가 ${r.value?.quantity} 단위 주문이 됐다`);
    assert.equal(r.code, 'invalid_quantity');
  });
}

for (const lev of ['0x64', '0b1010', '0o12']) {
  test(`배율 ${JSON.stringify(lev)} 을 배율로 쓰지 않는다`, () => {
    const r = validateOrder({ ...BASE, quantity: 1, leverage: lev });
    assert.equal(r.ok, false, `배율 ${lev} 가 ${r.value?.leverage}배가 됐다`);
    assert.equal(r.code, 'invalid_leverage');
  });
}

test('LIMIT 지정가 "0x10" 을 16 으로 읽지 않는다', () => {
  const r = validateOrder({ ...BASE, type: 'LIMIT', quantity: 1, price: '0x10' });
  assert.equal(r.ok, false, `지정가가 ${r.value?.price} 가 됐다`);
  assert.equal(r.code, 'price_required');
});

test('시장가에 실려 온 "0x10" 을 기준가로 넘기지 않는다', () => {
  // 시장가의 price 는 라우트가 위험 계산의 기준가로 쓴다(`price ?? markPrice`).
  // 못 읽은 값은 원래처럼 버린다 — 'abc' 와 같은 취급이다.
  const r = validateOrder({ ...BASE, quantity: 1, price: '0x10' });
  assert.equal(r.ok, true);
  assert.equal(r.value.price, undefined);
});

// ── 대조군: 읽을 수 있는 수는 그대로 읽는다 ──
for (const [q, want] of [[0.5, 0.5], ['0.5', 0.5], [' 2 ', 2], ['1e2', 100], ['.5', 0.5], ['+3', 3]]) {
  test(`대조군: 수량 ${JSON.stringify(q)} → ${want}`, () => {
    const r = validateOrder({ ...BASE, quantity: q });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.value.quantity, want);
  });
}

test('대조군: 배율 "100" · 100 은 100배', () => {
  assert.equal(validateOrder({ ...BASE, quantity: 1, leverage: '100' }).value.leverage, 100);
  assert.equal(validateOrder({ ...BASE, quantity: 1, leverage: 100 }).value.leverage, 100);
});

test('대조군: LIMIT 지정가 "65000.5" 는 그대로', () => {
  const r = validateOrder({ ...BASE, type: 'LIMIT', quantity: 1, price: '65000.5' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.value.price, 65000.5);
});

test('기존 관문은 그대로다 — boolean·배열·빈 글자·Infinity 는 여전히 거부', () => {
  for (const q of [true, [1], '', '   ', 'Infinity', Infinity, NaN, null, undefined]) {
    const r = validateOrder({ ...BASE, quantity: q });
    assert.equal(r.ok, false, `수량 ${String(q)} 가 통과했다`);
  }
  assert.equal(validateOrder({ ...BASE, quantity: -1 }).code, 'invalid_quantity');
  assert.equal(validateOrder({ ...BASE, quantity: 2_000_000 }).code, 'quantity_too_large');
  assert.equal(validateOrder({ ...BASE, quantity: 1, leverage: 1.5 }).code, 'invalid_leverage');
});
