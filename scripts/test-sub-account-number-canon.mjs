// scripts/test-sub-account-number-canon.mjs
//
// **서브계좌 배정 금액·순서를 수로 읽는 일은 정본 하나로 한다.**
//
// `normalizeSubAccountInput` 은 `/api/portfolio/sub-accounts` 의 POST·PATCH 가
// **원시 본문을 그대로** 넘기는 자리다. 예전에는 그 안에서 `Number(rawAlloc)` ·
// `Number(r.sortOrder)` 로 읽었다. `Number()` 는 수가 아닌 것도 수로 만들어서
// 사용자가 적은 적 없는 한도가 저장됐다 (main ee08802a 에서 실제로 돌려 잼):
//
//   { allocatedUsd: '0x64' }      → 배정 100 USDT
//   { allocatedUsd: '0b1100100' } → 배정 100 USDT
//   { allocatedUsd: [100] }       → 배정 100 USDT
//   { allocatedUsd: true }        → 배정 1 USDT
//   { sortOrder: '0x5' }          → 순서 5
//   { sortOrder: true }           → 순서 1
//   { sortOrder: [3] }            → 순서 3
//
// 배정 금액은 주문 경로의 한도(SUBACCOUNT_LIMIT)가 읽는 값이고, 순서는
// `pickAccount` 의 동점 처리 우선순위다. 소스의 주석이 이미
// "못 읽은 값을 0으로 두면 우선순위가 조용히 바뀐다 — 그래서 거절한다" 라고
// 적고 있었는데, `Number()` 가 그 거절을 통과시켰다.
//
// 화면(`SubAccountPanel`)의 입력칸은 걸러내기가 없고 본문에 **원문 글자**를
// 싣는다. 그래서 이 라우트가 유일한 관문이다.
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

const SUB_TS = resolve(ROOT, 'src/lib/portfolio/subAccount.ts');
const PANEL_TSX = resolve(ROOT, 'src/components/terminal/SubAccountPanel.tsx');
const { normalizeSubAccountInput } = load(SUB_TS);

const norm = (raw) => normalizeSubAccountInput(raw);

// ───────────────────── ① 배정 금액 ─────────────────────

test('★ 진법 글자 배정 금액이 한도로 저장되지 않는다', () => {
  for (const [raw, wasBefore] of [
    ['0x64', 100], ['0b1100100', 100], ['0o144', 100], ['0x3e8', 1000],
  ]) {
    const n = norm({ name: 'a', allocatedUsd: raw });
    assert.equal(n.value, undefined, `allocatedUsd='${raw}' 는 거부돼야 합니다 (예전엔 ${wasBefore})`);
    assert.match(n.error, /수로 읽지 못했습니다/);
  }
});

test('★ 배열·객체·boolean 배정 금액이 한도로 저장되지 않는다', () => {
  for (const raw of [[100], ['100'], true, false, { v: 100 }]) {
    const n = norm({ name: 'a', allocatedUsd: raw });
    assert.equal(n.value, undefined, `allocatedUsd=${JSON.stringify(raw)} 는 거부돼야 합니다`);
    assert.match(n.error, /수로 읽지 못했습니다/);
  }
});

test('못 읽은 배정과 음수 배정의 사유가 다르다', () => {
  const unreadable = norm({ name: 'a', allocatedUsd: '0x64' });
  const negative = norm({ name: 'a', allocatedUsd: -1 });
  assert.match(unreadable.error, /수로 읽지 못했습니다/);
  assert.match(negative.error, /0 이상이어야 합니다/);
  assert.notEqual(unreadable.error, negative.error);
});

test('정상 배정 금액은 그대로 통과한다 (대조군)', () => {
  for (const [raw, want] of [
    [1000, 1000], ['1000', 1000], [' 1000 ', 1000], ['1000.567', 1000.57],
    [0, 0], ['0', 0], ['1e5', 100000], ['.5', 0.5],
  ]) {
    const n = norm({ name: 'a', allocatedUsd: raw });
    assert.ok(n.value, `allocatedUsd=${JSON.stringify(raw)} 는 통과해야 합니다 (${n.error})`);
    assert.equal(n.value.allocatedUsd, want);
  }
});

test('안 보낸 배정은 "미설정"으로 남는다 — 0으로 바꾸지 않는다 (대조군)', () => {
  for (const raw of [undefined, null, '', '   ']) {
    const n = norm(raw === undefined ? { name: 'a' } : { name: 'a', allocatedUsd: raw });
    assert.ok(n.value, `allocatedUsd=${JSON.stringify(raw)} 는 통과해야 합니다 (${n.error})`);
    assert.equal(n.value.allocatedUsd, null, '미설정은 null 입니다 (0이 아닙니다)');
  }
});

// ───────────────────── ② 순서(우선순위) ─────────────────────

test('★ 못 읽은 순서가 우선순위로 저장되지 않는다', () => {
  for (const [raw, wasBefore] of [['0x5', 5], [true, 1], [[3], 3], ['0b11', 3]]) {
    const n = norm({ name: 'a', sortOrder: raw });
    assert.equal(n.value, undefined,
      `sortOrder=${JSON.stringify(raw)} 는 거부돼야 합니다 (예전엔 ${wasBefore})`);
    assert.match(n.error, /순서를 수로 읽지 못했습니다/);
  }
});

test('정상 순서는 그대로 통과한다 (대조군)', () => {
  for (const [raw, want] of [[0, 0], [2, 2], ['2', 2], ['2.7', 2], [-3, -3], [' 5 ', 5]]) {
    const n = norm({ name: 'a', sortOrder: raw });
    assert.ok(n.value, `sortOrder=${JSON.stringify(raw)} 는 통과해야 합니다 (${n.error})`);
    assert.equal(n.value.sortOrder, want);
  }
});

test('순서를 안 보내면 0이다 (대조군)', () => {
  for (const raw of [undefined, null, '', '  ']) {
    const n = norm(raw === undefined ? { name: 'a' } : { name: 'a', sortOrder: raw });
    assert.ok(n.value, `sortOrder=${JSON.stringify(raw)} 는 통과해야 합니다 (${n.error})`);
    assert.equal(n.value.sortOrder, 0);
  }
});

test(`순서 'x' 는 여전히 거부한다 (대조군)`, () => {
  assert.equal(norm({ name: 'a', sortOrder: 'x' }).value, undefined);
});

// ───────────── ③ 나머지 관문이 그대로다 (대조군) ─────────────

test('이름·시장·접두사·메모 관문이 그대로다 (대조군)', () => {
  assert.equal(norm({ name: '   ' }).value, undefined);
  assert.equal(norm({ name: 'x'.repeat(41) }).value, undefined);
  assert.equal(norm({ name: 'a', markets: ['USDT'] }).value, undefined);
  assert.equal(norm({ name: 'a', markets: ['usdm', 'USDM'] }).value.markets.length, 1);
  assert.equal(norm({ name: 'a', symbolPrefixes: ['BTC-USD'] }).value, undefined);
  assert.equal(
    norm({ name: 'a', symbolPrefixes: ['btc', ' eth '] }).value.symbolPrefixes.join(','),
    'BTC,ETH');
  assert.equal(norm({ name: 'a', note: 'x'.repeat(201) }).value, undefined);
});

// ───────────── ④ 소스 앵커 — 주석을 먼저 지운다 ─────────────
//
// 주석에 적힌 글자가 앵커를 대신하면, 코드가 되돌아가도 시험이 통과한다.

const codeOf = (file) => readFileSync(file, 'utf8')
  .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('★ subAccount 가 정본 positionAmountOrNull 을 쓴다', () => {
  const code = codeOf(SUB_TS);
  assert.match(code, /import \{ positionAmountOrNull \} from '\.\.\/engine\/closeEvidence'/);
  assert.match(code, /positionAmountOrNull\(rawAlloc\)/);
  assert.match(code, /positionAmountOrNull\(r\.sortOrder\)/);
  assert.doesNotMatch(code, /Number\(rawAlloc\)/);
  assert.doesNotMatch(code, /Number\(r\.sortOrder\)/);
});

test('★ 두 "못 읽음" 관문의 조건이 살아 있다', () => {
  const code = codeOf(SUB_TS);
  assert.match(code, /if \(n == null\) return \{ error: '배정 금액을 수로 읽지 못했습니다' \}/);
  assert.match(code, /if \(soGiven && so == null\) return \{ error: '순서를 수로 읽지 못했습니다' \}/);
  // 범위 관문도 그대로 (본문만 앵커로 잡으면 if(false) 로 죽여도 통과한다)
  assert.match(code, /if \(n < 0\) return \{ error: '배정 금액은 0 이상이어야 합니다' \}/);
  assert.match(code, /const soGiven = r\.sortOrder != null && String\(r\.sortOrder\)\.trim\(\) !== ''/);
});

test('★ 화면 미리보기도 같은 정본으로 읽는다', () => {
  const code = codeOf(PANEL_TSX);
  assert.match(code, /import \{ positionAmountOrNull \} from '@\/lib\/engine\/closeEvidence'/);
  assert.match(code, /allocatedUsd: draft\.allocatedUsd === '' \? null : positionAmountOrNull\(draft\.allocatedUsd\)/);
  assert.doesNotMatch(code, /Number\(draft\.allocatedUsd\)/);
});

test('화면이 본문에 원문 글자를 싣는다 — 그래서 서버가 유일한 관문이다', () => {
  const code = codeOf(PANEL_TSX);
  assert.match(code, /allocatedUsd: draft\.allocatedUsd,/);
  assert.match(code, /sortOrder: draft\.sortOrder,/);
});
