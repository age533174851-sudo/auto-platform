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
const chain = {
  select: () => chain, eq: () => chain, in: () => chain, order: () => chain,
  limit: () => Promise.resolve({ data: [] }), maybeSingle: () => Promise.resolve({ data: null }),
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
const { numOrNull } = require(resolve(root, 'src/lib/ui/display.ts'));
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
 * 수로 읽을 수 없는 것 전부. `-Infinity`는 상한 비교를 통과하지는 않지만
 * (`avail`이 0으로 접혀 "예산 소진"이라는 **거짓 사유**가 된다) 예산이 아니다.
 */
const UNREADABLE = [...CAP_BYPASS, '-Infinity'];
/** 수로는 읽히지만 예산이 될 수 없는 것 */
const NOT_POSITIVE = [' ', '\t', '0', '-500', '-0.5'];

test('전제: CAP_BYPASS 글자들은 `Number()`를 지나 예산 상한 비교를 통과한다', () => {
  for (const v of CAP_BYPASS) {
    const n = Number(v);
    assert.ok(!Number.isFinite(n), `Number(${JSON.stringify(v)}) = ${n}`);
    assert.equal(100 > Math.max(0, n - 0), false,
      `100 > avail(${JSON.stringify(v)}) 가 true 라면 이 시험의 전제가 틀렸다`);
  }
  assert.equal(Number(' '), 0, "`Number(' ')`가 0이 아니면 '예산 소진' 거짓 사유의 전제가 바뀐다");
  assert.equal(100 > Math.max(0, Number('-Infinity')), true,
    '-Infinity 는 상한을 통과하지 않는다 — 대신 "예산 소진" 거짓 사유가 된다');
});

test('정본 numOrNull 이 그 글자들을 모름으로 돌려준다', () => {
  for (const v of UNREADABLE) {
    assert.equal(numOrNull(v), null, `numOrNull(${JSON.stringify(v)})`);
  }
  assert.equal(numOrNull('50'), 50);
  assert.equal(numOrNull('50.5'), 50.5);
  assert.equal(numOrNull(' 50 '), 50, '앞뒤 공백은 사람이 흔히 넣는다 — 읽어야 한다');
  assert.equal(numOrNull('1e3'), 1000, '지수 표기는 수다');
});

test('측정 기록: 16진수 표기는 정본이 수로 읽는다 (막지 않는다)', () => {
  // `Number('0x32')`는 50이다. 정본 `numOrNull`도 50으로 읽고, 이 라우트는
  // 그 50을 예산으로 받는다. **이것은 못 읽은 값이 아니다** — JS가 정의한
  // 수 표기다. 여기 적어 두는 이유는, 나중에 누가 "0x32 가 통과한다"를
  // 보고 이 관문이 샌다고 오해하지 않게 하기 위해서다.
  assert.equal(numOrNull('0x32'), 50);
  assert.equal(numOrNull('0b11'), 3);
});

test('못 읽은 예산이면 평가하지 않고 400 unreadable_budget 을 돌려준다', async () => {
  for (const v of UNREADABLE) {
    const res = await call(`symbol=BTCUSDT&budget=${encodeURIComponent(v)}`);
    assert.equal(res.status, 400, `budget=${v} 가 ${res.status} 로 통과했다`);
    assert.equal(res.__json.error, 'unreadable_budget', `budget=${v}`);
    assert.ok(/읽지 못했습니다/.test(res.__json.message), `budget=${v} 사유가 비었다`);
    assert.equal(res.__json.results, undefined, `budget=${v} 인데 평가 결과를 냈다`);
  }
});

test('0·음수·공백 예산은 400 invalid_budget — 「예산 소진」으로 적지 않는다', async () => {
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
  assert.ok(/numOrNull\s*\(/.test(code), 'numOrNull 을 부르지 않는다');
  assert.ok(/from\s+['"]@\/lib\/ui\/display['"]/.test(code),
    '수 읽기 판정을 라우트 안에 또 쓰고 있다 — 정본에서 가져와야 한다');
});

test('코드만 받은 화면도 사람 문장을 본다 (errorText 정본에 등록돼 있다)', () => {
  // `humanError`는 **모르는 코드도** 문장으로 감싸서 돌려준다
  // (`'FALLBACK (코드: zzz)'`). 그래서 "FALLBACK 이 아니다"만 보면
  // 표에 없어도 통과한다 — 표에 들어갔는지는 **코드가 문장에 남아
  // 있는가**로 본다.
  assert.match(humanError('zzz_unknown_code', 'FALLBACK'), /zzz_unknown_code/,
    '이 시험의 전제(모르는 코드는 괄호에 남는다)가 바뀌었다');
  for (const c of ['unreadable_budget', 'invalid_budget']) {
    const t = humanError(c, 'FALLBACK');
    assert.ok(!t.includes(c), `${c} 가 errorText 표에 없다 — 화면에 코드가 그대로 보인다: ${t}`);
    assert.match(t, /예산/, `${c} 문장이 무엇에 대한 것인지 적지 않았다: ${t}`);
  }
});
