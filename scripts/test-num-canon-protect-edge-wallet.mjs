// scripts/test-num-canon-protect-edge-wallet.mjs
//
// **못 읽은 값이 「확인된 0」이 되어 보호 주문을 취소하고, 지어낸 표본으로
// 「측정된 승률 60.0%」를 적고, 못 읽은 배정을 「0원 확인」으로 적었다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// main 9568d19a 에서 세 함수를 실제로 돌려 확인한 것 (정적 추론이 아니다):
//
//   repairPlan({ positionQty: ' ', protectionOrderId: 'SL-1', … })
//     → kind=CANCEL · steps=[CANCEL SL-1] · safeToAutomate=true
//       "포지션이 없는데 보호 주문이 살아 있습니다"
//     같은 입력 `'\t'` · `[]` 도 같다. `'0x5'` 는 0.5 를 5 로 읽어
//     kind=RESIZE(CANCEL+PLACE) · "4.5가 보호되지 않은 채 남아 있습니다".
//     → **살아 있는 포지션의 유일한 손절을 사람 확인 없이 지운다.**
//
//   measuredEdgeOf({ trades:'0x1f4', wins:'0x12c', expectancyAfterCost:'0x1',
//                    oosTrades:'0x1e' })
//     → code=MEASURED · edge=0.6 · 화면 "측정된 승률 60.0%"
//     `[500]/[300]/[1.2]/[30]` 도 같다. `' '` 는 "거래 0건",
//     `true` 는 "거래 1건" — 못 읽은 것이 **다른 사실**이 됐다.
//
//   sleeveAccountsOf([{ allocated: ' ', … }])
//     → 배정 0/OK · 자산 0/OK   (`'0x3e8'`·`[1000]` 은 1000/OK)
//     activePositions: `{BTC:'abc'}`·`{BTC:true}` → **0건/OK** = 보유 없음 확인
//
// 세 파일 모두 자기 안에 `Number(v)` 로 읽는 사본을 들고 있었다. 세 파일의
// 주석은 각각 "모르는 위에서 보호 주문을 고치지 않습니다" · "우위를 쟀다고
// 말하지 않습니다" · "못 읽은 것을 0으로 적지 않으려면" 이라고 약속했는데,
// 그 약속을 **가드가 아니라 읽는 함수가** 통과시키고 있었다.
//
// 읽는 일은 `positionAmountOrNull` 정본 하나가 한다. 이 시험은 ①막혀야 할
// 것이 막히는지 ②**정상값이 막히지 않는지**(거짓 차단) ③세 파일이 사본으로
// 되돌아가지 않았는지를 본다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');

const cache = new Map();
const pick = (b) => existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts';
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const r = (s) => s.startsWith('@/') ? load(pick(resolve(ROOT, 'src', s.slice(2))))
    : s.startsWith('.') ? load(pick(resolve(dirname(file), s))) : require(s);
  new Function('require', 'module', 'exports', '__dirname', js)(r, mod, mod.exports, dirname(file));
  cache.set(file, mod.exports);
  return mod.exports;
}
const src = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
/** 내 설명 주석이 앵커를 대신하면 안 된다 — 주석 줄을 먼저 버린다 */
const code = (rel) => src(rel).split('\n')
  .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

const PR_F = 'src/lib/engine/protectionRepair.ts';
const ET_F = 'src/lib/strategies/edgeTypes.ts';
const WD_F = 'src/lib/portfolio/walletDetail.ts';
const PR = load(resolve(ROOT, PR_F));
const ET = load(resolve(ROOT, ET_F));
const WD = load(resolve(ROOT, WD_F));

/** 읽을 수 없는 값 — 어느 자리에 와도 수가 아니다 */
const UNREADABLE = [
  ["공백 ' '", ' '], ["탭 '\\t'", '\t'], ["줄바꿈 '\\n'", '\n'], ["빈 문자 ''", ''],
  ['빈 배열 []', []], ['배열 [1]', [1]], ['중첩 [[1]]', [[1]]], ['객체 {}', {}],
  ["16진수 '0x5'", '0x5'], ["2진수 '0b101'", '0b101'], ["8진수 '0o17'", '0o17'],
  ["단위 붙음 '5개'", '5개'], ["쉼표 '1,5'", '1,5'], ["공백 섞임 '1 5'", '1 5'],
  ['true', true], ['false', false], ["'abc'", 'abc'], ["'NaN'", 'NaN'],
  ['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity],
  ['null', null], ['undefined', undefined],
];
/** 읽을 수 있는 값 — 막히면 거짓 차단이다 */
const READABLE = [
  ['0.5', 0.5, 0.5], ["'0.5'", '0.5', 0.5], ["'.5'", '.5', 0.5],
  ["' 0.5 '(앞뒤 공백)", ' 0.5 ', 0.5], ["'5e-1'", '5e-1', 0.5],
  ["'+0.5'", '+0.5', 0.5], ['-0.5', -0.5, -0.5], ["'-0.5'", '-0.5', -0.5],
  ['2', 2, 2], ["'2'", '2', 2], ["'2.'", '2.', 2],
];

// ── 1. repairPlan — 못 읽은 포지션 수량으로 손절을 지우지 않는다 ──

const LIVE = {
  symbol: 'BTCUSDT', positionSide: 'LONG',
  protectionOrderId: 'SL-1', protectionQty: 0.5, stopPrice: 95000,
};

test('★ 못 읽은 포지션 수량으로는 보호 주문을 취소하지 않는다', () => {
  for (const [label, qty] of UNREADABLE) {
    const p = PR.repairPlan({ ...LIVE, positionQty: qty });
    assert.equal(p.kind, 'WAIT', `${label}: kind=${p.kind} (WAIT 가 아니다)`);
    assert.equal(p.safeToAutomate, false, `${label}: 사람 확인 없이 실행된다`);
    assert.deepEqual(p.steps ?? [], [], `${label}: 실행할 단계가 붙었다`);
  }
});

test('★ 어떤 못 읽은 수량도 CANCEL 단계를 만들지 않는다 (손절이 유일한 보호여도)', () => {
  for (const [label, qty] of UNREADABLE) {
    for (const extra of [{}, { protectionQty: 0 }, { protectionClosesAll: true },
      { protectionReduceOnly: false }, { stopPrice: null }]) {
      const p = PR.repairPlan({ ...LIVE, ...extra, positionQty: qty });
      const ops = (p.steps ?? []).map(s => s.op);
      assert.ok(!ops.includes('CANCEL'),
        `${label} + ${JSON.stringify(extra)}: CANCEL 이 나왔다 (${ops.join(',')})`);
    }
  }
});

test('읽을 수 있는 수량은 막히지 않는다 (거짓 차단 없음)', () => {
  for (const [label, qty] of READABLE) {
    const p = PR.repairPlan({ ...LIVE, positionQty: qty, protectionQty: Math.abs(qty === 0.5 || qty === '0.5' ? 0.5 : 9) });
    assert.notEqual(p.kind, 'WAIT', `${label}: 읽을 수 있는데 WAIT 로 막혔다`);
  }
});

test('포지션이 실제로 0 이면 (0 · "0" · "0.0") 여전히 보호를 정리한다', () => {
  for (const zero of [0, '0', '0.0', '-0', '0e3']) {
    const p = PR.repairPlan({ ...LIVE, positionQty: zero });
    assert.equal(p.kind, 'CANCEL', `${JSON.stringify(zero)}: 0 인데 정리하지 않는다`);
    assert.deepEqual((p.steps ?? []).map(s => s.op), ['CANCEL']);
  }
});

test('표현 범위 아래의 0 아닌 수량은 "0 포지션"이 아니다', () => {
  // 1e-400 은 double 로 0 이 된다. 정본이 이것을 null 로 거른다 —
  // 아주 작지만 **있는** 포지션을 "없다"로 적고 손절을 지우면 안 된다.
  const p = PR.repairPlan({ ...LIVE, positionQty: '1e-400' });
  assert.equal(p.kind, 'WAIT');
  assert.ok(!(p.steps ?? []).some(s => s.op === 'CANCEL'));
});

test('못 읽은 발동가는 자동 재설치가 아니라 MANUAL 이다', () => {
  for (const [label, sp] of UNREADABLE) {
    const p = PR.repairPlan({ ...LIVE, positionQty: 1, protectionQty: 0.5, stopPrice: sp });
    assert.equal(p.kind, 'MANUAL', `${label}: kind=${p.kind}`);
    assert.equal(p.safeToAutomate, false, `${label}`);
  }
});

test('protectionFactsOf — 못 읽은 거래소 수량·발동가를 수로 만들지 않는다', () => {
  for (const [label, v] of UNREADABLE) {
    const f = PR.protectionFactsOf({ orderId: 'X', origQty: v, stopPrice: v });
    assert.equal(f.protectionQty, null, `${label}: protectionQty=${f.protectionQty}`);
    assert.equal(f.stopPrice, null, `${label}: stopPrice=${f.stopPrice}`);
  }
  const ok = PR.protectionFactsOf({ orderId: 'X', origQty: '0.5', stopPrice: '95000' });
  assert.equal(ok.protectionQty, 0.5);
  assert.equal(ok.stopPrice, 95000);
});

// ── 2. measuredEdgeOf — 지어낸 표본으로 우위를 주장하지 않는다 ──

const GOOD = { trades: 500, wins: 300, expectancyAfterCost: 1.2, oosTrades: 30 };

test('★ 못 읽은 표본으로 "측정된 우위"를 적지 않는다', () => {
  for (const field of ['trades', 'wins', 'expectancyAfterCost']) {
    for (const [label, v] of UNREADABLE) {
      const r = ET.measuredEdgeOf({ ...GOOD, [field]: v });
      assert.notEqual(r.code, 'MEASURED', `${field}=${label}: MEASURED 로 통과했다`);
      assert.equal(r.edge, null, `${field}=${label}: edge=${r.edge}`);
      assert.equal(ET.edgeDisplay(r).isEvidence, false, `${field}=${label}: 증거라고 적었다`);
    }
  }
});

test('★ 못 읽은 거래 수를 "0건"·"1건" 같은 다른 사실로 적지 않는다', () => {
  for (const [label, v] of UNREADABLE) {
    const r = ET.measuredEdgeOf({ ...GOOD, trades: v });
    assert.equal(r.code, 'UNKNOWN', `${label}: code=${r.code}`);
    assert.ok(!/\d+건으로는/.test(r.reason), `${label}: 표본 수를 지어냈다 — "${r.reason}"`);
  }
});

test('진법 글자 전부를 넣어도 우위가 되지 않는다', () => {
  const r = ET.measuredEdgeOf({
    trades: '0x1f4', wins: '0x12c', expectancyAfterCost: '0x1', oosTrades: '0x1e',
  });
  assert.equal(r.code, 'UNKNOWN');
  assert.equal(r.winRate, null);
  assert.equal(ET.edgeDisplay(r).isEvidence, false);
});

test('읽을 수 있는 표본은 막히지 않는다 (거짓 차단 없음)', () => {
  assert.equal(ET.measuredEdgeOf(GOOD).code, 'MEASURED');
  assert.equal(ET.measuredEdgeOf({
    trades: '500', wins: '300', expectancyAfterCost: '1.2', oosTrades: '30',
  }).code, 'MEASURED', '10진 문자 표본이 막혔다');
  assert.equal(ET.measuredEdgeOf({ ...GOOD, expectancyAfterCost: '-0.5' }).code,
    'NEGATIVE_AFTER_COST', '음수 기대값이 UNKNOWN 으로 밀렸다');
  assert.equal(ET.measuredEdgeOf({ ...GOOD, trades: 50 }).code,
    'NOT_ENOUGH_SAMPLE', '읽은 작은 표본은 NOT_ENOUGH_SAMPLE 이어야 한다');
});

test('표본 밖 거래는 안 준 것과 0건이 같은 뜻이다 (기존 계약 유지)', () => {
  assert.equal(ET.measuredEdgeOf({ ...GOOD, oosTrades: undefined }).code, 'NO_OOS');
  assert.equal(ET.measuredEdgeOf({ ...GOOD, oosTrades: 0 }).code, 'NO_OOS');
  for (const [label, v] of UNREADABLE) {
    const r = ET.measuredEdgeOf({ ...GOOD, oosTrades: v });
    assert.notEqual(r.code, 'MEASURED', `oosTrades=${label}: MEASURED 로 통과했다`);
  }
});

// ── 3. sleeveAccountsOf — 못 읽은 배정·보유를 확인된 값으로 적지 않는다 ──

const ROW = {
  sleeve_id: 's1', label: 'A', connection_id: 'c1',
  allocated: 1000, realized_pnl: 10, unrealized_pnl: 5, fees: 2,
  max_drawdown_seen_pct: 3,
};

test('★ 못 읽은 배정·손익·수수료는 0 이 아니라 FAILED 다', () => {
  for (const field of ['allocated', 'realized_pnl', 'unrealized_pnl', 'fees']) {
    for (const [label, v] of UNREADABLE) {
      const a = WD.sleeveAccountsOf([{ ...ROW, [field]: v }], {})[0];
      const cell = { allocated: a.allocatedCapital, realized_pnl: a.realizedPnl,
        unrealized_pnl: a.unrealizedPnl, fees: a.fees }[field];
      assert.equal(cell.value, null, `${field}=${label}: value=${cell.value}`);
      assert.equal(cell.state, 'FAILED', `${field}=${label}: state=${cell.state}`);
      assert.equal(a.currentEquity.value, null, `${field}=${label}: 자산을 만들었다`);
      assert.equal(a.currentEquity.state, 'FAILED', `${field}=${label}`);
    }
  }
});

test('★ 한 칸이라도 못 읽으면 보유 포지션 "수"를 적지 않는다', () => {
  for (const [label, v] of UNREADABLE) {
    const a = WD.sleeveAccountsOf([{ ...ROW, positions: { BTC: 0.5, ETH: v } }], {})[0];
    assert.equal(a.activePositions.value, null, `ETH=${label}: 개수를 적었다`);
    assert.equal(a.activePositions.state, 'FAILED', `ETH=${label}`);
  }
});

test('읽을 수 있는 값은 막히지 않는다 (거짓 차단 없음)', () => {
  const a = WD.sleeveAccountsOf([ROW], {})[0];
  assert.equal(a.allocatedCapital.value, 1000);
  assert.equal(a.allocatedCapital.state, 'OK');
  assert.equal(a.currentEquity.value, 1013);
  assert.equal(a.currentEquity.state, 'OK');
  const s = WD.sleeveAccountsOf([{ ...ROW, allocated: '1000', realized_pnl: '10',
    unrealized_pnl: '5', fees: '2' }], {})[0];
  assert.equal(s.currentEquity.value, 1013, '10진 문자 칸이 막혔다');
});

test('0 은 "없는 것"이고 못 읽은 것이 아니다 — 보유 0건은 OK 로 센다', () => {
  for (const [pos, n] of [[{}, 0], [{ BTC: 0 }, 0], [{ BTC: '0' }, 0],
    [{ BTC: 0.5 }, 1], [{ BTC: '0.5', ETH: 0 }, 1], [{ BTC: 1, ETH: '2' }, 2]]) {
    const a = WD.sleeveAccountsOf([{ ...ROW, positions: pos }], {})[0];
    assert.equal(a.activePositions.state, 'OK', `${JSON.stringify(pos)}: state=${a.activePositions.state}`);
    assert.equal(a.activePositions.value, n, `${JSON.stringify(pos)}`);
  }
});

test('positions 자체가 없거나 배열이면 FAILED 다 (기존 계약 유지)', () => {
  for (const pos of [undefined, null, [], [1, 2], 'x', 5]) {
    const a = WD.sleeveAccountsOf([{ ...ROW, positions: pos }], {})[0];
    assert.equal(a.activePositions.state, 'FAILED', `${JSON.stringify(pos)}`);
  }
});

// ── 4. 사본으로 되돌아가지 않았는지 (주석 줄을 버리고 본다) ──

test('★ 세 파일이 수 읽기 정본을 import 한다', () => {
  assert.match(code(PR_F), /import \{[^}]*positionAmountOrNull[^}]*\} from '\.\/closeEvidence'/,
    `${PR_F}: 정본 import 가 없다`);
  for (const f of [ET_F, WD_F]) {
    assert.match(code(f), /import \{[^}]*positionAmountOrNull[^}]*\} from '\.\.\/engine\/closeEvidence'/,
      `${f}: 정본 import 가 없다`);
  }
});

test('★ 세 파일에 Number() 로 읽는 사본이 없다', () => {
  for (const f of [PR_F, ET_F, WD_F]) {
    const c = code(f);
    assert.ok(!/Number\.isFinite\(n\)\s*\?\s*n\s*:\s*null/.test(c),
      `${f}: 느슨한 사본이 돌아왔다`);
    assert.ok(!/const numOrNull\s*=\s*\(/.test(c),
      `${f}: 지역 numOrNull 함수가 돌아왔다`);
    assert.match(c, /const numOrNull = positionAmountOrNull;/,
      `${f}: 정본 별칭이 없다`);
  }
});

test('별칭은 정본과 같은 함수다 (복제가 아니다)', () => {
  const CE = load(resolve(ROOT, 'src/lib/engine/closeEvidence.ts'));
  for (const [, v] of [...UNREADABLE, ...READABLE.map(r => [r[0], r[1]])]) {
    // 세 파일의 판정이 정본과 한 글자도 다르면 안 된다
    const want = CE.positionAmountOrNull(v);
    assert.equal(PR.protectionFactsOf({ orderId: 'X', stopPrice: v }).stopPrice, want,
      `protectionRepair 가 정본과 갈렸다: ${JSON.stringify(v)}`);
  }
});

test('상대 경로로 import 한다 — worker tsconfig 는 @/ 별칭을 모른다', () => {
  for (const f of [PR_F, ET_F, WD_F]) {
    assert.ok(!/from '@\/lib\/engine\/closeEvidence'/.test(code(f)),
      `${f}: @/ 별칭이면 npm run worker:build 가 TS2307 로 멈춘다`);
  }
});
