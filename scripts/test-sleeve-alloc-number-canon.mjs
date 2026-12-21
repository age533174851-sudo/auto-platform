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

// 실제 화면의 save 콜백 → JSON → 실제 POST까지 실행한다.
// 인증·조회·저장은 모형이며 외부 fetch/운영 DB/거래소를 쓰지 않는다.
async function panelSave(raw, { isNew = false, total = '50000', known = true } = {}) {
  const ledger = load(resolve(ROOT, 'src/lib/strategies/sleeveLedger.ts'));
  const before = {
    rowId: 'fixture-row',
    spec: { id: 'A', label: 'A', allocated: 30000, riskPerTradePct: 1,
      maxDrawdownPct: 15, maxLeverage: 3, stage: 'SPECIFICATION' },
    state: { id: 'A', allocated: 30000, reservedMargin: 6000, realizedPnl: 120,
      unrealizedPnl: -30, fees: 7, peakEquity: 31000, maxDrawdownPct: 15,
      positions: { BTCUSDT: 0.01 }, avgPrices: { BTCUSDT: 65000 } },
    connectionId: 'fixture-owned', halted: false, haltReason: '',
  };
  const saved = [], bodies = [], responses = [];
  const compile = (rel, dependencies) => {
    const js = ts.transpileModule(readFileSync(resolve(ROOT, rel), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.React, esModuleInterop: true },
    }).outputText;
    const mod = { exports: {} };
    const req = name => {
      assert.ok(Object.hasOwn(dependencies, name), `모형에 없는 의존성: ${name}`);
      return dependencies[name];
    };
    new Function('require', 'module', 'exports', 'fetch', js)(req, mod, mod.exports,
      async (_url, init) => {
        if (init?.method !== 'POST') return { ok: true, json: async () => ({ ok: true, accounts: [] }) };
        const body = JSON.parse(init.body); bodies.push(body);
        const result = await route.POST({ json: async () => body, headers: { get: () => null } });
        responses.push(result);
        return { ok: result.status < 400, status: result.status, json: async () => result.body };
      });
    return mod.exports;
  };
  const route = compile(ROUTE, {
    'next/server': { NextResponse: { json: (body, opts) => ({ body, status: opts?.status ?? 200 }) } },
    '@/lib/supabase/admin': { getSupabaseAdmin: () => ({}), resolveUserId: async () => 'fixture-user' },
    '@/lib/strategies/sleeveStore': {
      loadSleeves: async () => ({ installed: true, known, reason: 'fixture', records: isNew ? [] : [before] }),
      saveSleeve: async (_sb, _uid, record) => {
        saved.push(JSON.parse(JSON.stringify(record))); return { ok: true, rowId: 'fixture-row' };
      },
      stageOf: value => ledger.STAGE_ORDER.includes(value) ? value : 'SPECIFICATION',
    },
    '@/lib/strategies/sleeveLedger': ledger,
    '@/lib/engine/closeEvidence': { positionAmountOrNull },
  });
  const state = [null, '', false, true, 'A', 'A', raw, 'SPECIFICATION', total, null];
  let index = 0;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: () => { const i = index++; return [state[i], value => { state[i] = value; }]; },
    useEffect: () => {}, useCallback: fn => fn,
  };
  const { StrategyAccountPanel } = compile(PANEL, {
    react,
    '@/lib/http/errorText': { errorTextOf: (_body, fallback) => fallback },
    '@/lib/engine/closeEvidence': { positionAmountOrNull },
    './theme': { C: {}, FS: {}, NUM: {}, ghostBtn: () => ({}), fmtPrice: String },
    './TerminalContext': { useTerminal: () => ({ auth: 'fixture-auth' }) },
  });
  const visit = value => {
    if (Array.isArray(value)) return value.flatMap(visit);
    if (!value || typeof value !== 'object') return [];
    return [value, ...visit(value.props?.children)];
  };
  const save = visit(StrategyAccountPanel()).find(node => node.type === 'button'
    && node.props.children.includes('저장'));
  assert.ok(save, '실제 저장 버튼이 없다');
  // 비활성 버튼의 콜백까지 직접 불러도 잘못된 입력을 보내지 않아야 한다.
  await save.props.onClick();
  return { before, saved, bodies, responses, disabled: save.props.disabled };
}

for (const raw of ['', ' ', '\t', '\n']) {
  test(`실제 화면→POST: 빈 배정 ${JSON.stringify(raw)}는 기존 30000과 장부를 보존`, async () => {
    const r = await panelSave(raw);
    assert.equal(r.saved.length, 1);
    assert.equal(r.saved[0].spec.allocated, 30000);
    assert.deepEqual(r.saved[0].state, r.before.state);
    assert.equal(r.saved[0].spec.maxLeverage, 3);
    assert.equal(r.saved[0].spec.riskPerTradePct, 1);
    assert.equal(r.saved[0].spec.maxDrawdownPct, 15);
    assert.equal(r.saved[0].connectionId, r.before.connectionId);
  });
}
for (const raw of ['0', '0.0', '0e3']) {
  test(`실제 화면→POST: 명시적 ${raw}은 0 배정이며 장부 수량은 보존`, async () => {
    const r = await panelSave(raw);
    assert.equal(r.bodies[0].allocated, 0);
    assert.equal(r.saved[0].spec.allocated, 0);
    assert.deepEqual(r.saved[0].state.positions, r.before.state.positions);
    assert.equal(r.saved[0].state.realizedPnl, 120);
  });
}
for (const raw of ['15000', '1.5e4', ' 15000 ']) {
  test(`실제 화면→POST: 정상 배정 ${JSON.stringify(raw)}은 15000`, async () => {
    const r = await panelSave(raw);
    assert.equal(r.bodies[0].allocated, 15000);
    assert.equal(r.saved[0].spec.allocated, 15000);
  });
}
for (const raw of ['0x2710', '0b11', '0o7', '12000원']) {
  test(`실제 화면: ${raw}은 비활성이고 콜백을 직접 불러도 POST 0`, async () => {
    const r = await panelSave(raw);
    assert.equal(r.disabled, true);
    assert.equal(r.bodies.length, 0);
    assert.equal(r.saved.length, 0);
  });
}
test('실제 화면→POST: 새 계좌의 빈 배정은 기존 서버 기본값 0', async () => {
  const r = await panelSave('', { isNew: true });
  assert.equal(r.saved[0].spec.allocated, 0);
  assert.deepEqual(r.saved[0].state.positions, {});
});
test('실제 화면→POST: 읽을 수 있는 총자금 초과는 기존 409·저장 0', async () => {
  const r = await panelSave('30000', { total: '20000' });
  assert.equal(r.responses[0].status, 409);
  assert.equal(r.responses[0].body.error, 'allocation_exceeded');
  assert.equal(r.saved.length, 0);
});
test('실제 화면→POST: 기존 계좌 조회 불명은 502·저장 0', async () => {
  const r = await panelSave('15000', { known: false });
  assert.equal(r.responses[0].status, 502);
  assert.equal(r.saved.length, 0);
});

// ─────────────────────────────────────────────────────────────
// 정지(halted) 는 참·거짓으로만 읽는다
//
// 같은 라우트의 `halted` 칸이 `!!body.halted` 였다. `!!` 는 `0`·`''`·`NaN`
// 을 **false** 로 접는다. 기준 SHA `e88a660e` 의 이 라우트를 모형 저장소로
// 그대로 불러 잰 값 — **정지 중(`halted: true`)인 계좌**에 POST 했을 때
// 저장된 값:
//
//     halted: (안 보냄)              -> true   (정상 — 기존 정지 유지)
//     halted: false                 -> false  (정상 — 사용자가 끈 것)
//     halted: 0                     -> false  ← 사용자가 세운 정지가 풀렸다
//     halted: ''                    -> false  ← 같다
//     halted: NaN                   -> false  ← 같다
//     halted: 'false'               -> true   (끄려는 글자가 오히려 켠다)
//     halted: 'off' · '0' · [] · {} -> true   (같다)
//
// 읽기 쪽은 이미 엄격했다 — `sleeveStore.recordOf` 의 `row.halted === true`.
// **쓰기만 느슨했다.** 배정액(위 시험들)과 같은 파일, 같은 결함군이다.
function haltedRoute(beforeHalted) {
  const ledger = load(resolve(ROOT, 'src/lib/strategies/sleeveLedger.ts'));
  const saved = [];
  const before = {
    rowId: 'fixture-row',
    spec: { id: 'A', label: 'A', allocated: 30000, riskPerTradePct: 1,
      maxDrawdownPct: 15, maxLeverage: 3, stage: 'SPECIFICATION' },
    state: { id: 'A', allocated: 30000, reservedMargin: 0, realizedPnl: 0,
      unrealizedPnl: 0, fees: 0, peakEquity: 30000, maxDrawdownPct: 15,
      positions: {}, avgPrices: {} },
    connectionId: 'fixture-owned',
    halted: beforeHalted,
    haltReason: beforeHalted ? '사용자가 정지시킴' : '',
  };
  const js = ts.transpileModule(readFileSync(resolve(ROOT, ROUTE), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
      esModuleInterop: true },
  }).outputText;
  const deps = {
    'next/server': { NextResponse: { json: (b, o) => ({ body: b, status: o?.status ?? 200 }) } },
    '@/lib/supabase/admin': { getSupabaseAdmin: () => ({}), resolveUserId: async () => 'fixture-user' },
    '@/lib/strategies/sleeveStore': {
      loadSleeves: async () => ({ installed: true, known: true, reason: 'fixture', records: [before] }),
      saveSleeve: async (_sb, _uid, rec) => {
        saved.push(JSON.parse(JSON.stringify(rec))); return { ok: true, rowId: 'fixture-row' };
      },
      stageOf: v => ledger.STAGE_ORDER.includes(v) ? v : 'SPECIFICATION',
    },
    '@/lib/strategies/sleeveLedger': ledger,
    '@/lib/engine/closeEvidence': { positionAmountOrNull },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', js)(
    name => {
      assert.ok(Object.hasOwn(deps, name), `모형에 없는 의존성: ${name}`);
      return deps[name];
    }, mod, mod.exports);
  return { POST: mod.exports.POST, saved, before };
}
const haltedPost = async (extra, beforeHalted = true) => {
  const { POST, saved } = haltedRoute(beforeHalted);
  const res = await POST({
    json: async () => ({ sleeveId: 'A', label: 'A', ...extra }),
    headers: { get: () => null },
  });
  return { status: res.status, body: res.body, saved };
};

// `JSON.stringify(NaN)` 은 `"null"` 이라 라벨이 `null`(= 안 보냄, 200)과 헷갈린다.
// 값과 이름을 같이 적는다.
const BAD_HALTED = [
  ['0', 0], ["''", ''], ['NaN', NaN], ["'false'", 'false'], ["'off'", 'off'],
  ["'0'", '0'], ["'FALSE'", 'FALSE'], ['[]', []], ['{}', {}], ['[true]', [true]],
  ["'true'", 'true'], ['1', 1], ['-1', -1],
];
for (const [label, raw] of BAD_HALTED) {
  test(`정지 중인 계좌: halted ${label} 는 400 이고 저장 0`, async () => {
    const r = await haltedPost({ halted: raw }, true);
    assert.equal(r.status, 400, `halted=${label}`);
    assert.equal(r.body.error, 'halted_unreadable', `halted=${label}`);
    assert.equal(r.body.ok, false);
    assert.match(r.body.message, /전략 계좌를 저장하지 않았습니다/);
    // **정지가 풀리지 않는다** — 저장 자체가 0건이다
    assert.equal(r.saved.length, 0, `halted=${label} 가 저장됐다`);
  });
}

test('정지 중인 계좌: 참·거짓과 안 보낸 것은 그대로 돈다 (대조군)', async () => {
  // 사용자가 **진짜 끈 것**은 끈다
  const off = await haltedPost({ halted: false }, true);
  assert.equal(off.status, 200);
  assert.equal(off.saved[0].halted, false);
  // 켠 채로 다시 저장해도 켜져 있다
  const on = await haltedPost({ halted: true }, true);
  assert.equal(on.status, 200);
  assert.equal(on.saved[0].halted, true);
  // **안 보내면 기존 정지를 유지한다** — 다른 칸만 고치는 저장이 정지를 풀지 않는다
  const absent = await haltedPost({}, true);
  assert.equal(absent.status, 200);
  assert.equal(absent.saved[0].halted, true);
  // null 도 「안 보냄」이다 (기존 계약 그대로)
  const nul = await haltedPost({ halted: null }, true);
  assert.equal(nul.status, 200);
  assert.equal(nul.saved[0].halted, true);
});

test('정지 아닌 계좌: 켜는 것과 안 보낸 것 (대조군)', async () => {
  const on = await haltedPost({ halted: true }, false);
  assert.equal(on.status, 200);
  assert.equal(on.saved[0].halted, true);
  const absent = await haltedPost({}, false);
  assert.equal(absent.status, 200);
  assert.equal(absent.saved[0].halted, false);
  // 못 읽은 값은 **켜지도 않는다** — 지어낸 값으로 상태를 바꾸지 않는다
  const bad = await haltedPost({ halted: 'true' }, false);
  assert.equal(bad.status, 400);
  assert.equal(bad.saved.length, 0);
});

test('★ 정지 관문의 조건이 살아 있다 (본문만 앵커로 잡으면 if(false) 로 죽는다)', () => {
  const code = readFileSync(resolve(ROOT, ROUTE), 'utf8')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.match(code, /const haltedSent = body\?\.halted != null;/);
  assert.match(code, /if \(haltedSent && typeof body\.halted !== 'boolean'\) \{/);
  assert.match(code, /halted: haltedSent \? body\.halted : \(existing\?\.halted \?\? false\)/);
  // 옛 읽기가 돌아오지 않는다
  assert.doesNotMatch(code, /!!body\.halted/);
});
