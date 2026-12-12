// scripts/test-kis-holdings-unknown.mjs
//
// **증권사 보유 종목에서 못 읽은 칸은 null 이다. 0 이 아니다.**
//
// `holdingsFrom` 은 예전에 `const num = v => { const n = Number(v);
// return Number.isFinite(n) ? n : 0; }` 로 읽었다. 그 한 줄이 두 가지를
// 만들었다 (main ee08802a 에서 실제 함수를 컴파일해 돌려 잼):
//
//   hldg_qty 가 null · 키 없음 · '' · 'abc' → 수량 0 → 바로 아래
//     `.filter(h => h.quantity > 0)` 가 **그 줄을 통째로 버렸다.**
//     응답에 있는 종목이 "보유 없음" 이 됐고, `testKisConnection` 의
//     "보유 N종목" 이 실제보다 작게 적혔다.
//   evlu_pfls_amt 가 null → 손익 0 → 화면에 **"본전"** 으로 적힌다.
//   evlu_amt · pchs_avg_pric 이 비면 평가금액·평단이 **0원** 이 된다.
//
// 같은 파일의 `cashFrom` 은 이미 "없으면 null 이다. 0 으로 두면 '돈이 없다'가
// 되는데 그건 확인한 사실이 아니라 못 읽은 것이다" 라고 적고 그대로 하고
// 있었다 — 판단이 **한 파일 안에서** 갈려 있었다.
//
// 확인된 0주는 여전히 뺀다: KIS 는 당일 전량 매도한 종목도 한동안 0주로
// 남긴다. "확인된 0" 과 "못 읽음" 은 다르다.
//
// 이 시험은 사본을 만들지 않는다 — 실제 소스를 컴파일해 돌린다.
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

const CORE_TS = resolve(ROOT, 'src/lib/exchanges/kisCore.ts');
const KIS_TS = resolve(ROOT, 'src/lib/exchanges/kis.ts');
const { holdingsFrom, cashFrom, parseKisBody } = load(CORE_TS);

const SAMSUNG = {
  pdno: '005930', prdt_name: '삼성전자', hldg_qty: '10',
  pchs_avg_pric: '68000', prpr: '70000', evlu_amt: '700000', evlu_pfls_amt: '20000',
};
const hold = (output1) => holdingsFrom(parseKisBody({ rt_cd: '0', output1 }));

// ─────────── ① 수량을 못 읽은 줄이 사라지지 않는다 ───────────

test('★ 수량을 못 읽은 보유 줄을 버리지 않는다', () => {
  for (const [label, qty] of [
    ['null', null], ['키 없음', undefined], ["''", ''], ["'abc'", 'abc'],
    ['[5]', [5]], ['true', true], ["'10주'", '10주'], ['{}', {}],
  ]) {
    const row = { pdno: '069500', prdt_name: 'KODEX200', prpr: '38000' };
    if (qty !== undefined) row.hldg_qty = qty;
    const r = hold([SAMSUNG, row]);
    assert.equal(r.length, 2,
      `hldg_qty=${label} 인 줄이 사라졌습니다 — "보유 없음" 이 됩니다`);
    const kodex = r.find(h => h.symbol === '069500');
    assert.equal(kodex.quantity, null, `hldg_qty=${label} 는 null 이어야 합니다 (0 아님)`);
  }
});

test('★ 확인된 0주는 여전히 뺀다 — "확인된 0" 과 "못 읽음" 은 다르다', () => {
  const r = hold([{ pdno: '005930', hldg_qty: '0' }, { pdno: '069500', hldg_qty: '5' }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].symbol, '069500');
  assert.equal(r[0].quantity, 5);
  // 음수 0 표기와 소수 0 도 확인된 0이다
  assert.equal(hold([{ pdno: '005930', hldg_qty: '0.0' }]).length, 0);
  assert.equal(hold([{ pdno: '005930', hldg_qty: 0 }]).length, 0);
});

// ─────────── ② 평단·평가금액·손익이 0원이 되지 않는다 ───────────

test('★ 손익을 못 읽은 줄이 "본전"(0)으로 적히지 않는다', () => {
  for (const raw of [null, '', 'abc', undefined, [0], true]) {
    const row = { ...SAMSUNG };
    if (raw === undefined) delete row.evlu_pfls_amt; else row.evlu_pfls_amt = raw;
    const r = hold([row]);
    assert.equal(r.length, 1);
    assert.equal(r[0].pnl, null, `evlu_pfls_amt=${JSON.stringify(raw)} 는 null 이어야 합니다`);
  }
});

test('★ 평가금액·평단을 못 읽은 줄이 0원으로 적히지 않는다', () => {
  const r = hold([{ pdno: '005930', hldg_qty: '10', evlu_amt: '', pchs_avg_pric: null }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].evalAmount, null);
  assert.equal(r[0].avgPrice, null);
  assert.equal(r[0].currentPrice, null);
});

test('진짜 0 손익은 0으로 남는다 — 관측이다 (대조군)', () => {
  const r = hold([{ ...SAMSUNG, evlu_pfls_amt: '0' }]);
  assert.equal(r[0].pnl, 0);
});

// ─────────── ③ 나머지 관문이 그대로다 (대조군) ───────────

test('정상 줄을 그대로 읽는다 (대조군)', () => {
  const r = hold([SAMSUNG]);
  assert.equal(r.length, 1);
  assert.equal(r[0].symbol, '005930');
  assert.equal(r[0].name, '삼성전자');
  assert.equal(r[0].quantity, 10);
  assert.equal(r[0].avgPrice, 68000);
  assert.equal(r[0].currentPrice, 70000);
  assert.equal(r[0].evalAmount, 700000);
  assert.equal(r[0].pnl, 20000);
});

test('모양이 바뀌면 빈 배열이 아니라 null 이다 (대조군)', () => {
  assert.equal(holdingsFrom(parseKisBody({ rt_cd: '0' })), null);
  assert.equal(holdingsFrom(parseKisBody({ rt_cd: '1', msg1: '오류' })), null);
  assert.equal(holdingsFrom(parseKisBody({ rt_cd: '0', output1: '아님' })), null);
});

test('진짜로 아무것도 없으면 빈 배열이다 (대조군)', () => {
  assert.equal(hold([]).length, 0);
});

test('종목코드가 없는 줄은 뺀다 (대조군)', () => {
  assert.equal(hold([{ hldg_qty: '10' }]).length, 0);
});

test('cashFrom 은 이미 못 읽으면 null 이었다 — 그대로다 (대조군)', () => {
  const cash = (output2) => cashFrom(parseKisBody({ rt_cd: '0', output2 }));
  assert.equal(cash([{ ord_psbl_cash: '5000000' }]), 5_000_000);
  assert.equal(cash([{ ord_psbl_cash: 'abc' }]), null);
  assert.equal(cash([{ ord_psbl_cash: '' }]), null);
  assert.equal(cash([{}]), null);
  assert.equal(cash([]), null);
});

// ─────────── ④ 소스 앵커 — 주석을 먼저 지운다 ───────────

const codeOf = (file) => readFileSync(file, 'utf8')
  .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('★ kisCore 가 정본 positionAmountOrNull 을 쓴다', () => {
  const code = codeOf(CORE_TS);
  assert.match(code, /import \{ positionAmountOrNull \} from '\.\.\/engine\/closeEvidence'/);
  assert.match(code, /const num = \(v: unknown\): number \| null => positionAmountOrNull\(v\)/);
  assert.doesNotMatch(code, /Number\.isFinite\(n\) \? n : 0/);
});

test('★ 못 읽은 수량을 버리지 않는 필터 조건이 살아 있다', () => {
  const code = codeOf(CORE_TS);
  assert.match(code, /\.filter\(h => h\.symbol && \(h\.quantity == null \|\| h\.quantity > 0\)\)/);
  assert.doesNotMatch(code, /\.filter\(h => h\.symbol && h\.quantity > 0\)/);
});

test('★ KisHolding 의 수 칸이 null 을 받는다', () => {
  const code = codeOf(CORE_TS);
  assert.match(code, /quantity: number \| null;/);
  assert.match(code, /pnl: number \| null;/);
});

test('★ 연결 확인 문장이 "수량 확인 불가" 를 적는다', () => {
  const code = codeOf(KIS_TS);
  assert.match(code, /const unknownQty = \(rows \?\? \[\]\)\.filter\(h => h\.quantity == null\)\.length/);
  assert.match(code, /수량 확인 불가/);
  // 예수금 쪽 문구는 그대로 (대조군)
  assert.match(code, /예수금 확인 불가/);
});
