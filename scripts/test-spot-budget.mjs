// 현물 전략 평가(`/api/strategies/spot`)가 쿼리의 `budget`을 못 읽었을 때.
//
// 왜 이 자리가 위험한가
// ─────────────────────
// 예산은 쿼리로 오는 **글자**다. 라우트는 `Number(get('budget') || '1000')`
// 으로 접었고, 사람이 흔히 적는 `'5,0'`·`'50원'`과 오타 `'abc'`는 전부
// `NaN`이 된다. 그리고 `clampIntent`의 예산 상한은 `want > avail`로 보는데
// **`100 > NaN`은 false다** — 상한이 사라진다.
//
// main b1032e91 에서 이 라우트를 직접 불러 잰 값:
//   budget=50   → dca BUY 50 USD  clamped=true  "예산에 맞춰 100.00 → 50.00 USD로 줄였습니다"
//   budget=5,0  → dca BUY 100 USD clamped=false note=null   ← 2배, 6전략 전부
//   budget=50원 → 같다 · budget=abc → 같다 · budget=Infinity → 같다
//   budget=' '  → `Number(' ')`는 0이라 "예산 소진" HOLD (쓴 적 없는 거짓 사유)
//
// 그래서 못 읽은 예산에서는 **평가하지 않는다.** 기본값 1000으로 바꿔
// 평가하는 것도 안 된다 — 사용자가 적은 50이 1000이 되면 상한이 20배 열린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('module');
const root = resolve(import.meta.dirname, '..');

// ── 라우트를 진짜로 불러 돌리기 위한 최소 로더 ────────────────────
// `node --test`는 파일마다 별도 프로세스로 돌기 때문에 여기서 `Module`을
// 건드려도 다른 시험 파일에 번지지 않는다.
const STUBS = new Map();
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (STUBS.has(req)) return req;
  if (req.startsWith('@/')) req = join(root, 'src', req.slice(2));
  return origResolve.call(this, req, parent, ...rest);
};
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (STUBS.has(req)) return STUBS.get(req);
  return origLoad.call(this, req, parent, isMain);
};
for (const ext of ['.ts', '.tsx']) {
  Module._extensions[ext] = function (mod, filename) {
    const out = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
      fileName: filename,
    }).outputText;
    mod._compile(out, filename);
  };
}

STUBS.set('next/server', {
  NextResponse: { json: (body, init) => ({ __json: body, status: init?.status ?? 200 }) },
});
// `live_orders` 조회(= `.limit()`)의 응답을 시험이 갈아끼울 수 있게 둔다.
// 기본값은 예전과 같다 — "읽었고 매수 기록이 없다".
let LIVE_ORDERS = () => Promise.resolve({ data: [], error: null });
const chain = {
  select: () => chain, eq: () => chain, in: () => chain, order: () => chain,
  limit: () => LIVE_ORDERS(), maybeSingle: () => Promise.resolve({ data: null }),
};
STUBS.set('@/lib/supabase/server', {
  resolveUserId: async () => 'u-test',
  getSupabaseAdmin: () => ({ from: () => chain }),
});

// 거래소 네트워크를 타지 않는다 — 시세 100, 하락 일봉 120개
const closes = Array.from({ length: 120 }, (_, i) => 200 - i);
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/ticker/price')) return { ok: true, json: async () => ({ price: '100' }) };
  if (u.includes('/klines')) return { ok: true, json: async () => closes.map(c => [0, '0', '0', '0', String(c)]) };
  return { ok: false, json: async () => ({}) };
};

const ROUTE = 'src/app/api/strategies/spot/route.ts';
const { GET } = require(resolve(root, ROUTE));
const { positionAmountOrNull } = require(resolve(root, 'src/lib/engine/closeEvidence.ts'));
const { humanError } = require(resolve(root, 'src/lib/http/errorText.ts'));

const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');
const code = stripComments(readFileSync(resolve(root, ROUTE), 'utf8'));

const req = (qs) => ({
  headers: { get: (k) => (k === 'authorization' ? 'Bearer t' : null) },
  nextUrl: { searchParams: new URLSearchParams(qs) },
  url: 'http://x/api/strategies/spot?' + qs,
});
const call = (qs) => GET(req(qs));

/**
 * `Number()`로 접으면 **예산 상한 비교를 통과하는** 글자들.
 * `want(100) > avail` 이 false 가 되므로 상한이 사라진다 — 측정값이다.
 */
const CAP_BYPASS = ['5,0', '1,000', '50원', '50 USD', 'abc', 'NaN', 'Infinity'];
/**
 * 정본이 수로 읽지 않는 것 전부.
 * - `-Infinity`는 상한 비교를 통과하지는 않지만 `avail`이 0으로 접혀
 *   "예산 소진"이라는 **거짓 사유**가 된다.
 * - `' '`·`'\t'`는 `Number()`로는 **0**이 된다 — 그래서 옛 코드에서
 *   "예산 소진"이 나왔다. 정본은 모름으로 둔다.
 * - `'0x32'`·`'0b11'`은 `Number()`가 50·3으로 읽는다. 사용자가 예산 칸에
 *   16진수를 적었다고 보지 않는다 — 정본의 십진 정규식이 거른다.
 */
const UNREADABLE = [...CAP_BYPASS, '-Infinity', ' ', '\t', '0x32', '0b11'];
/** 수로는 읽히지만 예산이 될 수 없는 것 */
const NOT_POSITIVE = ['0', '-500', '-0.5', '0.0'];

test('전제: CAP_BYPASS 글자들은 `Number()`를 지나 예산 상한 비교를 통과한다', () => {
  for (const v of CAP_BYPASS) {
    const n = Number(v);
    assert.ok(!Number.isFinite(n), `Number(${JSON.stringify(v)}) = ${n}`);
    assert.equal(100 > Math.max(0, n - 0), false,
      `100 > avail(${JSON.stringify(v)}) 가 true 라면 이 시험의 전제가 틀렸다`);
  }
  assert.equal(Number(' '), 0, "`Number(' ')`가 0이 아니면 '예산 소진' 거짓 사유의 전제가 바뀐다");
  assert.equal(Number('0x32'), 50, '16진수 전제가 바뀌었다');
  assert.equal(100 > Math.max(0, Number('-Infinity')), true,
    '-Infinity 는 상한을 통과하지 않는다 — 대신 "예산 소진" 거짓 사유가 된다');
});

test('정본 positionAmountOrNull 이 그 글자들을 모름으로 돌려준다', () => {
  for (const v of UNREADABLE) {
    assert.equal(positionAmountOrNull(v), null, `positionAmountOrNull(${JSON.stringify(v)})`);
  }
  assert.equal(positionAmountOrNull('50'), 50);
  assert.equal(positionAmountOrNull('50.5'), 50.5);
  assert.equal(positionAmountOrNull(' 50 '), 50, '앞뒤 공백은 사람이 흔히 넣는다 — 읽어야 한다');
  assert.equal(positionAmountOrNull('1e3'), 1000, '지수 표기는 수다');
});

test('16진수·2진수 표기는 예산으로 받지 않는다 (화면 정본도 이제 같다)', () => {
  // `Number('0x32')`는 50이다. 처음 이 관문을 `ui/display`의 `numOrNull` 로
  // 썼을 때는 `0x32` 가 예산 50 으로 통과했다. 그래서 이 라우트는 형제
  // 라우트가 쓰는 십진 정본으로 옮겼다 — 사용자가 예산 칸에 16진수를
  // 적었다고 보지 않는다.
  //
  // **그 뒤 `numOrNull` 도 같은 정본을 부르게 고쳤다.** 이 줄이 "느슨한
  // 쪽의 동작이 바뀌었다" 로 빨강이 되어 그 변화를 알려 준 것이고, 그것이
  // 이 시험이 하려던 일이다. 기대를 **느슨한 쪽이 아니라 엄격한 쪽으로**
  // 옮긴다 — 차이를 지운 것이 아니라 차이가 없어졌다.
  const loose = require(resolve(root, 'src/lib/ui/display.ts'));
  assert.equal(loose.numOrNull('0x32'), null, '화면 정본이 다시 느슨해졌다');
  assert.equal(loose.numOrNull('0x32'), positionAmountOrNull('0x32'),
    '두 정본이 갈렸다 — 같은 질문에 답이 둘이면 언젠가 갈린다');
  assert.equal(loose.numOrNull('0b11'), positionAmountOrNull('0b11'), '두 정본이 갈렸다');
  assert.equal(positionAmountOrNull('0x32'), null);
  assert.equal(positionAmountOrNull('0b11'), null);
});

test('못 읽은 예산이면 평가하지 않고 400 invalid_query_number 를 돌려준다', async () => {
  for (const v of UNREADABLE) {
    const res = await call(`symbol=BTCUSDT&budget=${encodeURIComponent(v)}`);
    assert.equal(res.status, 400, `budget=${v} 가 ${res.status} 로 통과했다`);
    assert.equal(res.__json.error, 'invalid_query_number', `budget=${v}`);
    assert.deepEqual(res.__json.fields, ['budget'], `budget=${v}`);
    assert.ok(/읽지 못했습니다/.test(res.__json.message), `budget=${v} 사유가 비었다`);
    assert.equal(res.__json.results, undefined, `budget=${v} 인데 평가 결과를 냈다`);
  }
});

test('0 과 음수 예산은 400 invalid_budget — 「예산 소진」으로 적지 않는다', async () => {
  for (const v of NOT_POSITIVE) {
    const res = await call(`symbol=BTCUSDT&budget=${encodeURIComponent(v)}`);
    assert.equal(res.status, 400, `budget=${JSON.stringify(v)} 가 ${res.status} 로 통과했다`);
    assert.equal(res.__json.error, 'invalid_budget', `budget=${JSON.stringify(v)}`);
    assert.ok(!/소진|모두 썼/.test(res.__json.message || ''),
      '쓴 적 없는 예산을 "소진"이라고 적는다');
  }
});

test('읽을 수 있는 예산은 그대로 상한이 된다 — 50이면 100→50으로 줄인다', async () => {
  const res = await call('symbol=BTCUSDT&budget=50');
  assert.equal(res.status, 200);
  const dca = res.__json.results.find(r => r.id === 'dca');
  assert.equal(dca.action, 'BUY');
  assert.equal(dca.quoteUsd, 50, '예산 50 인데 상한이 걸리지 않았다');
  assert.equal(dca.clamped, true);
  assert.ok(/예산에 맞춰/.test(dca.note || ''), `줄인 사실을 적지 않았다: ${dca.note}`);
});

test('예산을 적지 않으면 화면 기본값 1000 으로 평가한다 (없는 것과 못 읽은 것은 다르다)', async () => {
  for (const qs of ['symbol=BTCUSDT', 'symbol=BTCUSDT&budget=']) {
    const res = await call(qs);
    assert.equal(res.status, 200, qs);
    const dca = res.__json.results.find(r => r.id === 'dca');
    assert.equal(dca.action, 'BUY', qs);
    assert.equal(dca.quoteUsd, 100, qs);
    assert.equal(dca.clamped, false, `${qs} — 1000 예산에 100 매수는 줄일 것이 없다`);
  }
});

test('예산 판정은 한 곳에서 한다 — 라우트가 Number(get(budget)) 로 접지 않는다', () => {
  assert.ok(!/Number\(\s*req\.nextUrl\.searchParams\.get\(\s*['"]budget['"]/.test(code),
    "`Number(searchParams.get('budget'))`이 남아 있다 — NaN 이 예산 상한을 통과한다");
  assert.ok(/positionAmountOrNull\s*\(/.test(code), 'positionAmountOrNull 을 부르지 않는다');
  assert.ok(/from\s+['"]@\/lib\/engine\/closeEvidence['"]/.test(code),
    '수 읽기 판정을 라우트 안에 또 쓰고 있다 — 정본에서 가져와야 한다');
});

test('형제 라우트와 판정이 갈리지 않는다 — combined 도 같은 정본·같은 코드', () => {
  // 같은 화면 묶음(터미널 전략 패널)의 두 라우트가 **같은 질문**을 받는다:
  // 쿼리로 온 평가 수치를 못 읽었을 때 무엇을 하는가. 한쪽만 고치면
  // 언젠가 갈린다 — 이 시험이 그것을 막는다.
  const sibling = stripComments(
    readFileSync(resolve(root, 'src/app/api/strategies/combined/route.ts'), 'utf8'));
  assert.ok(/positionAmountOrNull\s*\(/.test(sibling),
    'combined 가 정본을 바꿨다 — 이 시험과 라우트를 같이 고쳐야 한다');
  assert.ok(/invalid_query_number/.test(sibling), 'combined 의 코드가 바뀌었다');
  assert.ok(/invalid_query_number/.test(code), 'spot 이 형제와 다른 코드를 쓴다');
});

test('코드만 받은 화면도 사람 문장을 본다 (errorText 정본에 등록돼 있다)', () => {
  // `humanError`는 **모르는 코드도** 문장으로 감싸서 돌려준다
  // (`'FALLBACK (코드: zzz)'`). 그래서 "FALLBACK 이 아니다"만 보면
  // 표에 없어도 통과한다 — 표에 들어갔는지는 **코드가 문장에 남아
  // 있는가**로 본다.
  assert.match(humanError('zzz_unknown_code', 'FALLBACK'), /zzz_unknown_code/,
    '이 시험의 전제(모르는 코드는 괄호에 남는다)가 바뀌었다');
  for (const c of ['invalid_query_number', 'invalid_budget']) {
    const t = humanError(c, 'FALLBACK');
    assert.ok(!t.includes(c), `${c} 가 errorText 표에 없다 — 화면에 코드가 그대로 보인다: ${t}`);
    assert.match(t, /숫자|예산/, `${c} 문장이 무엇에 대한 것인지 적지 않았다: ${t}`);
  }
});

// ── 적립 주기: 조회 실패를 "산 적 없음"으로 접지 않는다 ─────────────
//
// 실측(main 9ba32c72 에서 이 라우트를 직접 호출, 어제 매수 1건):
//   조회 성공 · created_at 정상 → HOLD "적립 주기까지 6일 남았습니다"
//   조회 실패(error)            → BUY  "7일 주기 적립 매수"   ← 또 산다
//   created_at 'abc'·null·객체  → BUY  같다
//
// `lastBuyAt: null` 은 전략에게 **"산 적 없다"**로 읽히고, 그러면 주기
// 가드(`ctx.lastBuyAt != null && …`)를 통째로 지나간다. 조회 실패와 시각
// 판독 실패를 그 칸에 적으면 적립 전략이 주기를 무시한다.
const DAY = 86_400_000;
const BUY_ROW = (createdAt) => ({
  signal_id: '[s:dca]sig-1', created_at: createdAt, side: 'BUY', symbol: 'BTCUSDT',
});
const dcaOf = async (qs = 'symbol=BTCUSDT&budget=1000&strategy=dca') => {
  const r = await call(qs);
  return r.__json?.results?.[0] ?? { action: null, reason: r.__json?.error };
};
const resetLedger = () => { LIVE_ORDERS = () => Promise.resolve({ data: [], error: null }); };

test('전제: 어제 매수가 읽히면 적립 주기가 걸린다 (대조군)', async () => {
  LIVE_ORDERS = () => Promise.resolve({
    data: [BUY_ROW(new Date(Date.now() - DAY).toISOString())], error: null });
  const r = await dcaOf();
  resetLedger();
  assert.equal(r.action, 'HOLD');
  assert.match(r.reason, /주기까지 6일 남았/, r.reason);
});

test('매수 장부 조회가 실패하면 적립 전략은 사지 않는다', async () => {
  // supabase 는 보통 `data: null` 과 함께 오류를 준다
  LIVE_ORDERS = () => Promise.resolve({ data: null, error: { message: 'unavailable' } });
  const r = await dcaOf();
  resetLedger();
  assert.equal(r.action, 'HOLD', '조회 실패가 BUY 가 됐다 — 주기 가드가 사라졌다');
  assert.match(r.reason, /읽지 못/, r.reason);
});

test('오류가 왔는데 배열이 같이 와도 "읽었다"로 보지 않는다', async () => {
  // `!Array.isArray(data)` 만 보면 이 모양이 통과한다 — `error` 를 봐야 한다
  LIVE_ORDERS = () => Promise.resolve({ data: [], error: { message: 'partial' } });
  const r = await dcaOf();
  resetLedger();
  assert.equal(r.action, 'HOLD', '오류를 무시하고 빈 목록으로 읽었다');
  assert.match(r.reason, /읽지 못/, r.reason);
});

test('조회가 예외를 던져도 "첫 실행"이 되지 않는다', async () => {
  LIVE_ORDERS = () => { throw new Error('boom'); };
  const r = await dcaOf();
  resetLedger();
  assert.equal(r.action, 'HOLD', 'catch 가 못 읽음을 지웠다');
  assert.match(r.reason, /읽지 못/, r.reason);
});

test('매수 시각을 못 읽은 줄은 그 전략의 주기를 모르는 것으로 둔다', async () => {
  for (const bad of ['abc', null, '', '   ', 1, true, {}, []]) {
    LIVE_ORDERS = () => Promise.resolve({ data: [BUY_ROW(bad)], error: null });
    const r = await dcaOf();
    assert.equal(r.action, 'HOLD', `created_at=${JSON.stringify(bad)} 에서 샀다`);
    assert.match(r.reason, /읽지 못/, `${JSON.stringify(bad)}: ${r.reason}`);
  }
  resetLedger();
});

test('산 적이 없으면 적립 전략은 산다 — 못 읽음 가드가 이것까지 막지 않는다', async () => {
  resetLedger();   // data: [] · error: null = 읽었고 기록이 없다
  const r = await dcaOf();
  assert.equal(r.action, 'BUY', '읽었는데 기록이 없는 것까지 막았다');
  assert.match(r.reason, /적립 매수/, r.reason);
});

test('못 읽은 사실을 응답에도 적는다 — 0건과 구분한다', async () => {
  LIVE_ORDERS = () => Promise.resolve({ data: null, error: { message: 'x' } });
  const fail = await call('symbol=BTCUSDT&budget=1000&strategy=dca');
  resetLedger();
  const ok = await call('symbol=BTCUSDT&budget=1000&strategy=dca');
  assert.match(String(fail.__json?.lastBuyUnknownReason), /읽지 못/,
    '장부를 못 읽었는데 응답이 조용하다');
  assert.equal(ok.__json?.lastBuyUnknownReason, null,
    '읽었는데도 못 읽었다고 적는다');
});

test('★ 배선 — 라우트가 조회 오류를 다시 버리지 않는다', () => {
  assert.ok(code.includes('const { data, error } = await sb.from(\'live_orders\')'),
    '조회 오류를 받지 않는다');
  assert.ok(code.includes('if (error || !Array.isArray(data))'),
    '오류를 보지 않고 배열 여부만 본다');
  assert.ok(/catch \{ ledgerUnreadable = true; \}/.test(code),
    'catch 가 못 읽음을 표시하지 않는다');
  assert.ok(code.includes('lastBuyUnknown: ledgerUnreadable || lastBuyUnknown.has(id)'),
    '못 읽음을 전략에 전달하지 않는다');
  assert.ok(!code.includes('new Date(r.created_at).getTime()'),
    '라우트가 다시 시각을 접는다');
});


// 최신200건만으로 보이지 않는 전략이 산 적 없다고 확정하지 않는다.
const cappedRows = () => Array.from({ length: 200 }, (_, i) => ({
 signal_id: '[s:grid]other-'+i, side:'BUY',symbol:'BTCUSDT',
 created_at:new Date(Date.now() - i*60_000).toISOString(),
}));
for(const id of ['dca','ma-dca']) test(`200-row cap cannot confirm ${id} has never bought`,async()=>{
 const hidden={...BUY_ROW(new Date(Date.now()-DAY).toISOString()),signal_id:`[s:${id}]sig-hidden`};
 const fullLedger=[...cappedRows(),hidden];
 assert.equal(fullLedger[200].signal_id,`[s:${id}]sig-hidden`);
 // Same projection as the actual query .limit(200); the older matching row is hidden.
 LIVE_ORDERS=()=>Promise.resolve({data:fullLedger.slice(0,200),error:null});
 try {const r=await dcaOf('symbol=BTCUSDT&budget=1000&strategy='+id);
  assert.equal(r.action,'HOLD',JSON.stringify({id,result:r,returned:200,fixtureTotal:201}));
  assert.match(r.reason,/읽지 못|확인|상한|주기/);
 } finally {resetLedger();}
});
test('199 rows below cap preserve confirmed absence behavior',async()=>{
 LIVE_ORDERS=()=>Promise.resolve({data:cappedRows().slice(0,199),error:null});
 try {assert.equal((await dcaOf()).action,'BUY');} finally {resetLedger();}
});
test('visible yesterday buy at cap keeps ordinary interval hold',async()=>{
 const rows=cappedRows();rows[199]=BUY_ROW(new Date(Date.now()-DAY).toISOString());
 LIVE_ORDERS=()=>Promise.resolve({data:rows,error:null});
 try {const r=await dcaOf();assert.equal(r.action,'HOLD');assert.match(r.reason,/6일 남았/);} finally {resetLedger();}
});
test('visible past-interval buy at cap is not marked unreadable',async()=>{
 const rows=cappedRows();rows[199]=BUY_ROW(new Date(Date.now()-30*DAY).toISOString());
 LIVE_ORDERS=()=>Promise.resolve({data:rows,error:null});
 try {assert.equal((await dcaOf()).action,'BUY');} finally {resetLedger();}
});
test('capped absent strategy is disclosed as unknown in response',async()=>{
 LIVE_ORDERS=()=>Promise.resolve({data:cappedRows(),error:null});
 try {const r=await call('symbol=BTCUSDT&budget=1000&strategy=dca');
  assert.ok(r.__json.lastBuyUnknownReason,JSON.stringify(r.__json));
 } finally {resetLedger();}
});
