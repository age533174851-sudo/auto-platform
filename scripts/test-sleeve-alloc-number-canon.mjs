// scripts/test-sleeve-alloc-number-canon.mjs
//
// **전략 계좌의 배정액·총자금·한도를 못 읽은 값으로 적지 않는다.**
//
// `/api/strategy-accounts` 의 `num()` 이 `Number(v)` 였다. 세 가지가
// 새어 들어왔다 (수정 전 main `ee08802a` 에서 실제로 돌려 잰 값):
//
//   `'0x2710'` → 10000 · `'0b1010'` → 10 · `'0o144'` → 100
//       진법 글자가 배정액·총자금·최대배율이 됐다.
//   `[10000]`  → 10000
//       배열이 총자금이 되어 `checkAllocation` 이 **ok:true** 로 통과했다.
//   `'  '`     → **0**
//       `v === ''` 는 공백만 적은 칸을 안 잡는다. 그래서 공백 한 칸이
//       기존 배정 30,000 을 **0 으로 덮어썼다** — 이 라우트가 바로 위에
//       "못 읽었으면 쓰지 않는다. 장부를 0으로 덮어쓴다"고 적어 둔 그
//       실패를, 다른 문으로 낸 것이다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import Module from 'node:module';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const cache = new Map();
const pick = b => existsSync(b + '.ts') ? b + '.ts' : (existsSync(b + '.tsx') ? b + '.tsx' : b + '/index.ts');
function load(p) {
  if (cache.has(p)) return cache.get(p);
  const js = ts.transpileModule(readFileSync(p, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
  }).outputText;
  const mod = { exports: {} };
  cache.set(p, mod.exports);
  const req = s => {
    if (s.startsWith('@/')) return load(pick(resolve(ROOT, 'src', s.slice(2))));
    if (s.startsWith('.')) return load(pick(resolve(dirname(p), s).replace(/\.(ts|tsx)$/, '')));
    return Module.createRequire(p)(s);
  };
  new Function('require', 'module', 'exports', '__dirname', js)(req, mod, mod.exports, dirname(p));
  cache.set(p, mod.exports);
  return mod.exports;
}
const { positionAmountOrNull } = load(resolve(ROOT, 'src/lib/engine/closeEvidence.ts'));
const { checkAllocation } = load(resolve(ROOT, 'src/lib/strategies/sleeveLedger.ts'));

/** 주석 줄을 떼고 읽는다 — 주석의 글자가 앵커를 대신하지 않도록 */
function codeOf(rel) {
  return readFileSync(resolve(ROOT, rel), 'utf8')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
}
const ROUTE = 'src/app/api/strategy-accounts/route.ts';
const PANEL = 'src/components/terminal/StrategyAccountPanel.tsx';

// ── ① 세 구멍이 전부 막힌다 ──
test('진법 글자는 읽지 못한 것이다', () => {
  for (const v of ['0x2710', '0b1010', '0o144', '0X2710', '0B11', '0O7'])
    assert.equal(positionAmountOrNull(v), null, v);
});
test('배열은 읽지 못한 것이다 — 배열이 총자금이 되지 않는다', () => {
  assert.equal(positionAmountOrNull([10000]), null);
  assert.equal(positionAmountOrNull([]), null);
  assert.equal(positionAmountOrNull([[5]]), null);
});
test('공백만 적은 칸은 0 이 아니다 — 이것이 배정액을 0 으로 덮어썼다', () => {
  for (const v of ['  ', '\t', '\n', ' \t ']) {
    assert.equal(Number(v), 0, `Number(${JSON.stringify(v)}) 가 0 이라는 전제`);
    assert.equal(positionAmountOrNull(v), null, JSON.stringify(v));
  }
});
test('[대조군] 사람이 적는 수는 전과 같은 값이다', () => {
  assert.equal(positionAmountOrNull('10000'), 10000);
  assert.equal(positionAmountOrNull('1e4'), 10000);
  assert.equal(positionAmountOrNull(' 10000 '), 10000);
  assert.equal(positionAmountOrNull('+50'), 50);
  assert.equal(positionAmountOrNull('0.5'), 0.5);
  assert.equal(positionAmountOrNull(''), null);
  assert.equal(positionAmountOrNull(10000), 10000);
});

// ── ② 라우트가 정본을 쓰고, 못 읽은 칸을 막는다 ──
test('라우트의 num 이 정본에 위임한다', () => {
  const c = codeOf(ROUTE);
  assert.match(c, /import \{ positionAmountOrNull \} from '@\/lib\/engine\/closeEvidence'/);
  assert.match(c, /const num = \(v: any\): number \| null => positionAmountOrNull\(v\)/);
  assert.equal(/const n = Number\(v\)/.test(c), false, 'Number(v) 사본이 남아 있다');
});
test('POST 가 못 읽은 칸을 400 으로 막는다 — 기존값·0 으로 대신 쓰지 않는다', () => {
  const c = codeOf(ROUTE);
  assert.match(c, /const NUMERIC_FIELDS = \[/);
  for (const k of ['allocated', 'totalUsd', 'riskPerTradePct', 'maxDrawdownPct', 'maxLeverage'])
    assert.ok(c.includes(`'${k}'`), `${k} 를 세지 않는다`);
  // **조건까지 앵커로 잡는다.** 본문만 보면 `if (false) {` 로 바꿔
  // 관문을 죽여도 시험이 통과한다 — 변이 자기점검에서 실제로 놓쳤다.
  assert.match(c, /if \(unreadable\.length > 0\) \{/);
  assert.match(c, /error: 'unreadable_number', fields: unreadable/);
  // 관문이 `allocated` 를 읽는 줄보다 **앞에** 있어야 한다
  assert.ok(c.indexOf("error: 'unreadable_number'") < c.indexOf('const allocated = num(body?.allocated)'),
    '관문이 배정액 읽기보다 뒤에 있다');
});
test('안 보낸 칸·비운 칸은 막지 않는다 — 기존값을 그대로 둔다', () => {
  const c = codeOf(ROUTE);
  assert.match(c, /if \(raw == null\) return false;/);
  assert.match(c, /if \(typeof raw === 'string' && raw\.trim\(\) === ''\) return false;/);
});
test('GET 이 못 읽은 질의로 상한을 지어내지 않고 그 사실을 적는다', () => {
  const c = codeOf(ROUTE);
  assert.match(c, /const totalUnreadable = totalRaw != null && totalRaw\.trim\(\) !== '' && total == null/);
  assert.match(c, /allocationSkipped: alloc == null/);
  assert.match(c, /'total_unreadable'/);
  assert.match(c, /'total_not_given'/);
});

// ── ③ 화면도 같은 규칙으로 읽고, 누르기 전에 막는다 ──
test('화면에 Number(allocated)·Number(totalUsd) 가 남아 있지 않다', () => {
  const c = codeOf(PANEL);
  assert.equal(/Number\(allocated\)/.test(c), false, 'Number(allocated) 가 남아 있다');
  assert.equal(/Number\(totalUsd\)/.test(c), false, 'Number(totalUsd) 가 남아 있다');
});
test('화면이 정본 하나로 읽는다', () => {
  const c = codeOf(PANEL);
  assert.match(c, /import \{ positionAmountOrNull \} from '@\/lib\/engine\/closeEvidence'/);
  assert.match(c, /const num = \(raw: string\): number \| null => positionAmountOrNull\(raw\)/);
  assert.match(c, /allocated: num\(allocated\) \?\? 0/);
});
test('화면이 보내기 전에 멈추고, 누르기 전에 적고, 버튼도 막는다', () => {
  const c = codeOf(PANEL);
  assert.match(c, /const unreadableFields: string\[\]/);
  assert.ok(c.includes("chk('배정액', allocated)"), '배정액을 세지 않는다');
  assert.ok(c.includes("chk('총 자금', totalUsd)"), '총 자금을 세지 않는다');
  assert.match(c, /if \(unreadableFields\.length > 0\) \{/);
  assert.match(c, /\{unreadableFields\.length > 0 && \(/);
  assert.match(c, /disabled=\{busy \|\| unreadableFields\.length > 0\}/);
  assert.ok(c.indexOf('if (unreadableFields.length > 0)') < c.indexOf("fetch('/api/strategy-accounts'"),
    '관문이 fetch 뒤에 있다');
});
test('화면의 빈 칸은 읽기 실패가 아니다', () => {
  const c = codeOf(PANEL);
  assert.match(c, /if \(raw\.trim\(\) !== '' && num\(raw\) == null\) out\.push\(label\)/);
});

// ── ④ 막지 않으면 실제로 상한 검사가 통과한다 (실행으로 남기는 근거) ──
test('수정 전 읽기로는 배열 총자금이 상한 검사를 통과했다', () => {
  const legacy = (v) => { if (v == null || v === '' || typeof v === 'boolean') return null;
    const n = Number(v); return Number.isFinite(n) ? n : null; };
  assert.equal(legacy([50000]), 50000);
  const chk = checkAllocation(legacy([50000]), [
    { id: 'A', label: 'A', allocated: 30000 },
    { id: 'B', label: 'B', allocated: 15000 },
    { id: 'C', label: 'C', allocated: 3000 },
  ]);
  assert.equal(chk.ok, true);          // 아무도 수로 보내지 않은 상한으로 통과했다
  // 정본은 그 값을 읽지 않으므로 상한 검사가 돌지 않고 400 으로 막힌다
  assert.equal(positionAmountOrNull([50000]), null);
});
test('[대조군] 읽을 수 있는 총자금은 전과 같이 판정한다', () => {
  const specs = [
    { id: 'A', label: 'A', allocated: 30000 },
    { id: 'B', label: 'B', allocated: 15000 },
    { id: 'C', label: 'C', allocated: 3000 },
  ];
  assert.equal(checkAllocation(positionAmountOrNull('50000'), specs).ok, true);
  assert.equal(checkAllocation(positionAmountOrNull('40000'), specs).ok, false);
});
