// 보호주문 번호가 "있다"는 판정은 한 곳이다 — `stopLedger.hasStopOrderId`.
//
// `String(undefined)`는 `"undefined"`라는 **글자**가 되고 그 글자는 truthy다.
// `live_orders.sl_order_id`는 TEXT라 그대로 저장된다. 같은 질문을 두 곳이
// 답하고 있었고 이미 갈려 있었다:
//
//   orphanSweep.sweepTargets        "undefined" → 번호 없음 (옳다)
//   stopLedger.pickStopLedgerRow    "undefined" → 번호 있음 (틀렸다)
//
// 느슨한 쪽이 고른 줄에 트레일링이 새 손절 번호를 적으면, 진짜 손절을 들고
// 있던 줄은 취소된 옛 번호를 그대로 들고 남는다 — 고아 정리가 번호를
// 1순위 소유 증거로 쓰므로 소유가 어긋난다.
//
// 앵커가 아니라 **두 판정기를 실제로 돌려** 같은 답을 내는지 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const ts = require_('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function load(rel) {
  const abs = path.join(ROOT, rel);
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => {
    if (id.startsWith('.')) {
      const p = path.resolve(path.dirname(abs), id) + '.ts';
      if (fs.existsSync(p)) return load(path.relative(ROOT, p));
      return {};
    }
    return {};
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    req, mod, mod.exports, abs, path.dirname(abs),
  );
  return mod.exports;
}

const ledger = load('src/lib/engine/stopLedger.ts');
const sweep = load('src/lib/engine/orphanSweep.ts');

const ROW = (over) => ({
  id: 'R', client_order_id: 'cid', created_at: '2026-12-17T00:00:00Z',
  symbol: 'BTCUSDT', connection_id: 'c1', user_id: 'u1',
  sl_order_id: null, tp_order_id: null, ...over,
});

// ── 정본 그 자체 ────────────────────────────────────────────────────────
const NOT_AN_ID = [
  [undefined, 'undefined 값'],
  [null, 'null 값'],
  ['undefined', 'String(undefined) 이 만든 글자'],
  ['null', 'String(null) 이 만든 글자'],
  ['0', '0 — 거래소 주문 번호는 양의 정수다'],
  [0, '숫자 0'],
  ['', '빈 글자'],
  ['   ', '공백만'],
];
for (const [v, label] of NOT_AN_ID) {
  test(`번호가 아니다: ${label}`, () => {
    assert.equal(ledger.hasStopOrderId(v), false);
  });
}

const IS_AN_ID = [['880001', '거래소가 준 번호'], [880001, '숫자 번호'], ['11259000672644516', '긴 int64 번호']];
for (const [v, label] of IS_AN_ID) {
  test(`번호다: ${label}`, () => {
    assert.equal(ledger.hasStopOrderId(v), true);
  });
}

// ── 갈리지 않는다 — 두 판정기를 같은 값으로 실제로 돌린다 ────────────────
test('같은 질문에 두 경로가 같은 답을 낸다 (판정 사본 금지)', () => {
  const values = ['880001', 'undefined', 'null', '0', '', '   ', 880001];
  for (const v of values) {
    const sweepSaysHas = sweep.sweepTargets([ROW({ sl_order_id: v })]).targets.length === 1;
    const canonSaysHas = ledger.hasStopOrderId(v);
    const pickSaysHas = ledger.pickStopLedgerRow([ROW({ sl_order_id: v })], null) != null;
    assert.equal(sweepSaysHas, canonSaysHas, `orphanSweep 이 정본과 갈렸다: ${JSON.stringify(v)}`);
    assert.equal(pickSaysHas, canonSaysHas, `pickStopLedgerRow 가 정본과 갈렸다: ${JSON.stringify(v)}`);
  }
});

// ── 줄 고르기 ───────────────────────────────────────────────────────────
test('진짜 번호가 있는 줄을 고른다 — 더 최근이어도 "undefined" 줄로 떨어지지 않는다', () => {
  const got = ledger.pickStopLedgerRow([
    ROW({ id: 'A', client_order_id: 'cid-A', sl_order_id: 'undefined', created_at: '2026-12-17T01:00:00Z' }),
    ROW({ id: 'B', client_order_id: 'cid-B', sl_order_id: '880001', created_at: '2026-12-17T00:00:00Z' }),
  ], null);
  assert.equal(got?.id, 'B');
  assert.equal(got?.sl_order_id, '880001');
});

test('번호가 하나도 없으면 null 이다 — 적을 줄이 없으면 옛 손절을 취소하지 않는다', () => {
  const got = ledger.pickStopLedgerRow([
    ROW({ id: 'A', sl_order_id: 'undefined' }),
    ROW({ id: 'B', sl_order_id: 'null' }),
    ROW({ id: 'C', sl_order_id: '0' }),
  ], null);
  assert.equal(got, null);
  // 호출부(exit-monitor)는 targetFound=false 로 읽고, 정본 판정이 취소를 막는다.
  const v = ledger.stopLedgerVerdict({ newOrderId: '990002', targetFound: false, writeOk: null });
  assert.equal(v.code, 'NO_TARGET_ROW');
  assert.equal(v.cancelOld, false, '적지 못했으면 옛 손절을 취소하지 않는다');
  assert.equal(v.recorded, false);
});

test('진입 주문번호가 정확히 맞으면 그 줄이 먼저다 (바뀌지 않은 동작)', () => {
  const got = ledger.pickStopLedgerRow([
    ROW({ id: 'A', client_order_id: 'cid-A', sl_order_id: 'undefined' }),
    ROW({ id: 'B', client_order_id: 'cid-B', sl_order_id: '880001' }),
  ], 'cid-A');
  assert.equal(got?.id, 'A', 'client_order_id 정확 일치가 1순위다');
});

test('빈 목록·목록 아님은 null 이다', () => {
  assert.equal(ledger.pickStopLedgerRow([], null), null);
  assert.equal(ledger.pickStopLedgerRow(null, null), null);
  assert.equal(ledger.pickStopLedgerRow(undefined, null), null);
});

// ── orphanSweep 쪽이 느슨해지지 않았다 ──────────────────────────────────
test('orphanSweep 은 여전히 "undefined" 를 번호로 세지 않는다', () => {
  const sel = sweep.sweepTargets([ROW({ sl_order_id: 'undefined', tp_order_id: 'undefined' })]);
  assert.equal(sel.targets.length, 0);
  assert.equal(sel.skipped.find(s => s.code === 'NO_PROTECTION_ID')?.count, 1);
});

test('orphanSweep 은 익절 번호만 있어도 대상으로 센다 (바뀌지 않은 동작)', () => {
  const sel = sweep.sweepTargets([ROW({ sl_order_id: 'undefined', tp_order_id: '771000' })]);
  assert.equal(sel.targets.length, 1);
  assert.equal(sel.targets[0].symbol, 'BTCUSDT');
});

// ── 사본이 남아 있지 않다 (주석은 빼고 본다) ────────────────────────────
test('orphanSweep 에 판정 사본이 남아 있지 않다', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/engine/orphanSweep.ts'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.ok(!/function\s+hasId\s*\(/.test(code), '지역 사본 hasId 가 되살아났다');
  assert.ok(/from '\.\/stopLedger'/.test(code), '정본을 import 해야 한다');
  assert.equal((code.match(/hasStopOrderId\(/g) || []).length, 2, 'sl·tp 두 칸 모두 정본으로 본다');
});

test('정본은 한 곳에서만 선언된다', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/engine/stopLedger.ts'), 'utf8');
  assert.equal((src.match(/export function hasStopOrderId/g) || []).length, 1);
});
