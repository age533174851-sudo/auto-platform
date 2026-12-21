// scripts/test-spot-tools-number-canon.mjs
//
// **현물 분할·브래킷·트레일링 도구가 적은 글자를 수로 바꿔 보내지 않는다.**
//
// `Number('0x3e8')` 은 1000이다. `SpotOrderTools` 의 칸들은 사용자가 적은
// 글자를 그대로 들고 있고, 그것을 `/api/strategies/spot/plan` 본문에 실어
// 보낸다. 서버는 #1020 의 `bodyNumber` 로 `'0x3e8'` 을 거부하지만 —
// 그 주석이 자기가 닫은 결함으로 `{fromPrice:'0x64'}` → 100 을 적고 있다 —
// **화면이 먼저 1000으로 바꿔 버리므로 그 거부가 이 입력에 닿지 않는다.**
//
// 수정 전 main(ee08802a)에서 실제로 돌려 본 값:
//   총액 '0x3e8' · 조각 '0x5'  → 본문 {total:1000, tranches:5}
//                                 → 서버 unreadable 0건 → planSplit 주문 **5건**
//   조각 '0b1010'              → 주문 **10건**
//   시작가 '0x64' ~ 끝가 '0x6e' → 가격 100 ~ 110 으로 3건
//   익절 '0x7d0' · 손절 '0x3e8' · 비율 '0x32' → 2000 / 1000 / 50%
//
// 못 읽은 칸을 그냥 null 로 보내는 것으로는 부족하다: 본문이
// `|| mid` · `|| 100` 을 들고 있어 **사용자가 적은 값이 조용히 현재가나
// 100% 가 된다.** 그래서 화면이 보내기 전에 막아야 한다.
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
const { bodyNumber } = load(resolve(ROOT, 'src/lib/markets/bodyNumber.ts'));
const { planSplit, planBracket } = load(resolve(ROOT, 'src/lib/strategies/spotOrderPlan.ts'));

/** 주석 줄을 떼고 읽는다 — 주석의 글자가 앵커를 대신하지 않도록 */
function codeOf(rel) {
  return readFileSync(resolve(ROOT, rel), 'utf8')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
}
const TOOLS = 'src/components/terminal/SpotOrderTools.tsx';

// ── ① 서버가 이미 막는 것을 화면이 통과시키지 않는다 ──
test('서버 정본(bodyNumber)은 진법 글자를 읽지 못한 것으로 둔다', () => {
  for (const v of ['0x3e8', '0x64', '0b1010', '0o144'])
    assert.equal(bodyNumber(v), null, v);
  assert.equal(bodyNumber('100'), 100);
  assert.equal(bodyNumber(' 100 '), 100);
});
test('화면 정본(positionAmountOrNull)도 같은 진법 글자를 거부한다', () => {
  for (const v of ['0x3e8', '0x64', '0b1010', '0o144', '0X64', '0B11'])
    assert.equal(positionAmountOrNull(v), null, v);
});
test('화면 정본은 사람이 적는 십진수를 그대로 읽는다', () => {
  assert.equal(positionAmountOrNull('300'), 300);
  assert.equal(positionAmountOrNull('3'), 3);
  assert.equal(positionAmountOrNull('0.5'), 0.5);
  assert.equal(positionAmountOrNull(' 100 '), 100);
  assert.equal(positionAmountOrNull('+50'), 50);
});

// ── ② 화면이 그 글자를 수로 바꾸지 않는다 (소스 앵커) ──
test('도구에 Number(총액·조각·가격·익절·손절·비율) 이 남아 있지 않다', () => {
  const c = codeOf(TOOLS);
  for (const pat of [/Number\(total\)/, /Number\(tranches\)/, /Number\(fromPrice\)/,
                     /Number\(toPrice\)/, /Number\(tp\)/, /Number\(sl\)/,
                     /Number\(coverPct\)/, /Number\(trailPct\)/])
    assert.equal(pat.test(c), false, `${pat} 가 남아 있다`);
});
test('도구가 정본 하나로 읽는다', () => {
  const c = codeOf(TOOLS);
  assert.match(c, /import \{ positionAmountOrNull \} from '@\/lib\/engine\/closeEvidence'/);
  assert.match(c, /const num = \(raw: string\): number \| null => positionAmountOrNull\(raw\)/);
});
test('세 가지 본문이 모두 그 읽기를 쓴다', () => {
  const c = codeOf(TOOLS);
  assert.match(c, /total: num\(total\), tranches: num\(tranches\)/);
  assert.match(c, /fromPrice: num\(fromPrice\) \|\| mid, toPrice: num\(toPrice\) \|\| mid/);
  assert.match(c, /takeProfit: tp \? num\(tp\) : null/);
  assert.match(c, /stopLoss: sl \? num\(sl\) : null/);
  assert.match(c, /coverPct: num\(coverPct\) \|\| 100/);
  assert.match(c, /trailPct: num\(trailPct\)/);
});

// ── ③ 못 읽은 칸은 보내기 전에 막는다 ──
test('못 읽은 칸 목록이 세 종류 전부를 센다', () => {
  const c = codeOf(TOOLS);
  assert.match(c, /const unreadableFields: string\[\]/);
  for (const label of ['총액', '조각 수', '시작가', '끝가', '익절가', '손절가', '보호 비율', '트레일링 비율'])
    assert.ok(c.includes(`chk('${label}'`), `${label} 를 세지 않는다`);
});
test('makePlan 이 fetch 전에 멈춘다', () => {
  const c = codeOf(TOOLS);
  assert.match(c, /if \(unreadableFields\.length > 0\) \{/);
  assert.match(c, /를 수로 읽지 못했습니다/);
  // 관문이 fetch 보다 **앞에** 있어야 한다
  assert.ok(c.indexOf('if (unreadableFields.length > 0)') < c.indexOf("fetch('/api/strategies/spot/plan'"),
    '관문이 fetch 뒤에 있다');
});
test('누르기 전에 화면에 적히고 버튼도 막힌다', () => {
  const c = codeOf(TOOLS);
  assert.match(c, /\{unreadableFields\.length > 0 && \(/);
  assert.match(c, /disabled=\{busy \|\| unreadableFields\.length > 0\}/);
});
test('빈 칸은 읽기 실패가 아니다 — 지우는 중에 막히지 않는다', () => {
  const c = codeOf(TOOLS);
  assert.match(c, /if \(raw\.trim\(\) !== '' && num\(raw\) == null\) out\.push\(label\)/);
});

// ── ④ 막지 않으면 실제로 주문이 계획된다 (실행으로 남기는 근거) ──
test('수정 전 읽기로 만든 본문은 서버를 통과해 주문을 만든다', () => {
  // 화면이 Number() 로 읽었을 때의 본문
  const total = Number('0x3e8'), tranches = Number('0x5');
  assert.equal(total, 1000);
  assert.equal(tranches, 5);
  // 라우트는 이미 수가 된 값을 다시 읽는다 — 막히지 않는다
  assert.equal(bodyNumber(total), 1000);
  assert.equal(bodyNumber(tranches), 5);
  const p = planSplit({ side: 'BUY', total, tranches, fromPrice: 90, toPrice: 110, minNotionalUsd: 5 });
  assert.equal(p.ok, true);
  assert.equal(p.orders.length, 5);
});
test('화면 정본으로 읽으면 그 값이 본문에 들어가지 않는다', () => {
  assert.equal(positionAmountOrNull('0x3e8'), null);
  assert.equal(positionAmountOrNull('0x5'), null);
  // 그대로 보내면 서버가 '안 온 칸' 으로 보고 계획 함수가 거부한다
  const p = planSplit({ side: 'BUY', total: NaN, tranches: NaN, fromPrice: 90, toPrice: 110, minNotionalUsd: 5 });
  assert.equal(p.ok, false);
  assert.equal(p.orders.length, 0);
});
test('[대조군] 읽을 수 있는 값은 전과 같은 계획을 만든다', () => {
  const p = planSplit({ side: 'BUY', total: 300, tranches: 3, fromPrice: 90, toPrice: 110, minNotionalUsd: 5 });
  assert.equal(p.ok, true);
  assert.equal(p.orders.length, 3);
  const b = planBracket({ heldQty: 1, avgPrice: 100, takeProfit: 200, stopLoss: 50, coverPct: 50 });
  assert.equal(b.ok, true);
});
