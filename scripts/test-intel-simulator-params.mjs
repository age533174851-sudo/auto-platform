// scripts/test-intel-simulator-params.mjs
//
// **`/api/intel?action=simulator` 는 못 읽은 질의로 전망을 지어내지 않는다.**
//
// 예전에는 `parseFloat(searchParams.get('wr') || '0.55')` 식으로 읽었다.
// main ee08802a 에서 실제 함수를 소스에서 잘라 컴파일해 돌려 잰 값:
//
//   ?wr=abc  → 승률 NaN → `r < NaN` 이 늘 거짓이라 **모든 거래가 패배**인데
//              자본이 초기의 13% 에서 멈춰 ruin 문턱(10%)을 안 넘어
//              **"파산 확률 0%"** 로 적혔다
//   ?al=abc  → 자본이 NaN → p50 · 기대 · 최대가 JSON 에서 **null**
//   ?cap=abc → 같다
//   ?n=abc   → 거래수 NaN → 내부 루프가 **한 번도 안 돌고** 기대=초기자본 ·
//              파산 0% · 수익 0% · `trades: null` — 시뮬레이션을 하지 않고
//              결과를 적었다
//   ?n=1e9   → `parseInt('1e9')` 는 **1** 이라 1회만 돌고 "수익 56%" 를 적었다
//   ?wr=2 · ?wr=-1 · ?cap=-100 → 범위 검사가 없어 그대로 계산했다
//              (`cap=-100` 은 **파산 100% 와 수익 45% 를 동시에** 적었다)
//
// 범위의 정본은 **화면의 슬라이더**다 (`IntelligencePage` SimulatorTab:
// 승률 1~99% · 평균 수익/손실 0.1~20% · 거래 횟수 10~500).
//
// 이 시험은 사본을 만들지 않는다 — 실제 라우트의 GET 을 컴파일해 부른다.
// (그 핸들러가 req 에서 쓰는 것은 `req.url` 하나다 — 소스로 확인.)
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
    if (spec === 'next/server') {
      return {
        NextResponse: {
          json: (body, init) => ({ status: init?.status ?? 200, body, headers: init?.headers }),
        },
      };
    }
    if (spec.startsWith('@/')) return load(pick(resolve(ROOT, 'src', spec.slice(2))));
    if (spec.startsWith('.')) return load(pick(resolve(dirname(file), spec)));
    return Module.createRequire(file)(spec);
  };
  new Function('exports', 'require', 'module', '__filename', '__dirname', out)
    (mod.exports, req, mod, file, dirname(file));
  return mod.exports;
}

const ROUTE_TS = resolve(ROOT, 'src/app/api/intel/route.ts');
const { GET } = load(ROUTE_TS);

/** 실제 GET 을 부른다. 핸들러가 req 에서 쓰는 것은 url 하나다. */
const sim = async (qs) =>
  GET({ url: `https://x.test/api/intel?action=simulator${qs ? '&' + qs : ''}` });

// ───────────── ① 못 읽은 질의는 400 이고 시뮬레이션하지 않는다 ─────────────

test('★ 수로 읽지 못한 질의는 400 이고 숫자를 지어내지 않는다', async () => {
  for (const [qs, key] of [
    ['wr=abc', '승률'], ['aw=abc', '평균 수익'], ['al=abc', '평균 손실'],
    ['cap=abc', '초기 자본'], ['n=abc', '거래 횟수'],
    ['wr=0x64', '승률'], ['n=0b1010', '거래 횟수'], ['cap=10,000', '초기 자본'],
  ]) {
    const r = await sim(qs);
    assert.equal(r.status, 400, `?${qs} 는 400 이어야 합니다`);
    assert.equal(r.body.error, 'unreadable_param');
    assert.ok(r.body.unreadable.some(s => s.includes(key)),
      `어느 칸이었는지 적어야 합니다: ${JSON.stringify(r.body.unreadable)}`);
    assert.match(r.body.message, /시뮬레이션하지 않았습니다/);
    // 전망 숫자를 하나도 내지 않는다
    for (const k of ['p50', 'expected', 'ruinProbability', 'profitProbability', 'maxPotential']) {
      assert.equal(r.body[k], undefined, `${k} 를 내보내선 안 됩니다`);
    }
  }
});

test('★ 거래 횟수에 1e9 를 보내도 서버가 돌지 않는다 (상한 500)', async () => {
  const r = await sim('n=1e9');
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'out_of_range');
  assert.ok(r.body.outOfRange.some(s => s.includes('거래 횟수')));
});

// ───────────── ② 범위를 벗어난 질의도 400 이다 ─────────────

test('★ 범위를 벗어난 질의는 400 이고 어느 칸인지 적는다', async () => {
  for (const [qs, key] of [
    ['wr=2', '승률'], ['wr=-1', '승률'], ['wr=1.5', '승률'],
    ['al=1', '평균 손실'], ['al=-0.1', '평균 손실'],
    ['cap=-100', '초기 자본'], ['cap=0', '초기 자본'],
    ['n=0', '거래 횟수'], ['n=-5', '거래 횟수'], ['n=501', '거래 횟수'],
    ['aw=-0.1', '평균 수익'],
  ]) {
    const r = await sim(qs);
    assert.equal(r.status, 400, `?${qs} 는 400 이어야 합니다`);
    assert.equal(r.body.error, 'out_of_range');
    assert.ok(r.body.outOfRange.some(s => s.includes(key)),
      `어느 칸이었는지 적어야 합니다: ${JSON.stringify(r.body.outOfRange)}`);
  }
});

test('못 읽음과 범위 벗어남의 사유가 다르다', async () => {
  const a = await sim('wr=abc');
  const b = await sim('wr=2');
  assert.equal(a.body.error, 'unreadable_param');
  assert.equal(b.body.error, 'out_of_range');
  assert.notEqual(a.body.message, b.body.message);
});

// ───────────── ③ 정상 질의는 그대로 돈다 (대조군) ─────────────

test('질의를 안 보내면 기본값으로 돈다 (대조군)', async () => {
  const r = await sim('');
  assert.equal(r.status, 200);
  assert.equal(r.body.trades, 100);
  assert.equal(r.body.initialCapital, 10_000_000);
  assert.equal(r.body.simulations, 1000);
  assert.ok(Number.isFinite(r.body.expected));
  assert.ok(Number.isFinite(r.body.p50));
});

test('화면이 보내는 값이 그대로 통과한다 (대조군 — 슬라이더 양끝)', async () => {
  // IntelligencePage SimulatorTab: 승률 1~99 · 수익/손실 0.1~20 · 거래 10~500
  for (const qs of [
    'wr=0.01&aw=0.001&al=0.001&cap=10000000&n=10',
    'wr=0.99&aw=0.2&al=0.2&cap=10000000&n=500',
    'wr=0.55&aw=0.03&al=0.02&cap=10000000&n=100',
  ]) {
    const r = await sim(qs);
    assert.equal(r.status, 200, `?${qs} 는 통과해야 합니다 (${JSON.stringify(r.body)})`);
    assert.ok(Number.isFinite(r.body.expected));
    assert.ok(Number.isFinite(r.body.ruinProbability));
  }
});

test('경계값 0 과 1 은 수학적으로 유효해서 받는다 (대조군)', async () => {
  assert.equal((await sim('wr=0')).status, 200);
  assert.equal((await sim('wr=1')).status, 200);
  assert.equal((await sim('aw=0')).status, 200);
  assert.equal((await sim('al=0')).status, 200);
  assert.equal((await sim('n=1')).status, 200);
  assert.equal((await sim('n=500')).status, 200);
});

test('빈 질의 문자열은 "안 보낸 것"이다 (대조군)', async () => {
  const r = await sim('wr=&n=');
  assert.equal(r.status, 200);
  assert.equal(r.body.trades, 100);
});

test('소수 거래 횟수는 내림해서 받는다 (대조군)', async () => {
  const r = await sim('n=10.9');
  assert.equal(r.status, 200);
  assert.equal(r.body.trades, 10);
});

test('같은 질의는 같은 결과다 — 시드가 고정이다 (대조군)', async () => {
  const a = await sim('wr=0.6&n=50');
  const b = await sim('wr=0.6&n=50');
  assert.equal(a.body.expected, b.body.expected);
  assert.equal(a.body.p50, b.body.p50);
});

// ───────────── ④ 다른 action 은 건드리지 않았다 (대조군) ─────────────

test('다른 action 은 그대로다 (대조군)', async () => {
  const cal = await GET({ url: 'https://x.test/api/intel?action=calendar' });
  assert.equal(cal.status, 200);
  assert.ok(Array.isArray(cal.body.events));
  const com = await GET({ url: 'https://x.test/api/intel?action=community' });
  assert.equal(com.status, 200);
  const unknown = await GET({ url: 'https://x.test/api/intel?action=없는것' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, 'Unknown action');
});

// ───────────── ⑤ 소스 앵커 — 주석을 먼저 지운다 ─────────────

const codeOf = (file) => readFileSync(file, 'utf8')
  .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('★ 라우트가 정본 positionAmountOrNull 을 쓴다', () => {
  const code = codeOf(ROUTE_TS);
  assert.match(code, /import \{ positionAmountOrNull \} from '@\/lib\/engine\/closeEvidence'/);
  assert.match(code, /const n = positionAmountOrNull\(raw\)/);
  assert.doesNotMatch(code, /parseFloat\(searchParams\.get\('wr'\)/);
  assert.doesNotMatch(code, /parseInt\(searchParams\.get\('n'\)/);
});

test('★ 두 관문의 조건이 살아 있다 (본문만 앵커로 잡으면 if(false) 로 죽여도 통과한다)', () => {
  const code = codeOf(ROUTE_TS);
  assert.match(code, /if \(n == null\) \{ unreadable\.push/);
  assert.match(code, /if \(n < f\.min \|\| n > f\.max\) \{ outOfRange\.push/);
  assert.match(code, /if \(unreadable\.length > 0 \|\| outOfRange\.length > 0\) \{/);
  // 거래 횟수 상한이 남아 있어야 한다 — 없으면 n=1e9 가 서버를 멈춘다
  assert.match(code, /key: 'n',.*min: 1, max: 500, int: true/);
});

// ───────────── ④ 세금 리포트도 같은 정본으로 연도를 읽는다 ─────────────
//
// 같은 라우트의 `action=tax` 가지는 `parseInt(searchParams.get('year') || …)`
// 였다. 기준 SHA 442f8329 코드의 `generateTaxReport` 를 소스에서 잘라
// 컴파일해 돌려 잰 값:
//
//   ?year=abc · true · 올해 · ''  → year NaN → 월별 손익·수수료·거래수가
//        전부 NaN 이 되고, `taxable > THRESHOLD ? … : 0` 이 그 NaN 을
//        **`estimatedTax: 0`** 으로 적었다 (못 읽은 것을 0 으로 적었다)
//   ?year=0x7e9 → `parseInt` 가 **2025** 로 읽었다 (16진수)
//   ?year=2025년 → 2025 (숫자 뒤를 버린다)
//
// 읽기를 시뮬레이터와 같은 `positionAmountOrNull` 하나로 모은다.
const tax = async (qs) =>
  GET({ url: `https://x.test/api/intel?action=tax${qs ? '&' + qs : ''}` });

const THIS_YEAR = new Date().getFullYear();

test('tax: 못 읽은 연도는 400 이고 리포트를 만들지 않는다', async () => {
  for (const raw of ['abc', 'true', '올해', '0x7e9', '0b11111101001', '2025년']) {
    const r = await tax(`year=${encodeURIComponent(raw)}`);
    assert.equal(r.status, 400, `year=${raw}`);
    assert.equal(r.body.error, 'year_unreadable', `year=${raw}`);
    // 리포트의 어느 칸도 실려 나가지 않는다 — 특히 `estimatedTax: 0`
    assert.equal(r.body.estimatedTax, undefined, `year=${raw}`);
    assert.equal(r.body.monthlyData, undefined, `year=${raw}`);
    assert.match(r.body.message, /리포트를 만들지 않았습니다/);
  }
});

test('tax: 집계할 역년이 아닌 값은 400 이다', async () => {
  for (const raw of ['2025.5', '0', '-2025', '1999', String(THIS_YEAR + 2), '1e9']) {
    const r = await tax(`year=${encodeURIComponent(raw)}`);
    assert.equal(r.status, 400, `year=${raw}`);
    assert.equal(r.body.error, 'year_out_of_range', `year=${raw}`);
    assert.equal(r.body.estimatedTax, undefined, `year=${raw}`);
  }
});

test('tax: 화면이 보내는 연도와 빈 값은 그대로 돈다 (대조군)', async () => {
  // 화면(IntelligencePage TaxTab)의 버튼은 2023·2024·2025 를 보낸다.
  for (const y of [2023, 2024, 2025]) {
    const r = await tax(`year=${y}`);
    assert.equal(r.status, 200, `year=${y}`);
    assert.equal(r.body.year, y);
    assert.equal(r.body.monthlyData.length, 12);
    assert.ok(Number.isFinite(r.body.estimatedTax), `year=${y} estimatedTax`);
    assert.ok(Number.isFinite(r.body.taxable), `year=${y} taxable`);
    assert.ok(Number.isFinite(r.body.totalTrades), `year=${y} totalTrades`);
    // 지어낸 데이터라는 사실은 계속 실려 나간다 (reportSource 가 읽는 칸)
    assert.equal(r.body.source, 'mock');
  }
  // year 를 아예 안 보내면 올해로 돈다 — 기본값은 못 읽은 것이 아니다
  // 공백만 적은 것은 **못 읽음이 아니라 안 적음**이다 (시뮬레이터 가지와 같다)
  for (const qs of ['', 'year=', 'year=%20', 'year=%20%20']) {
    const r = await tax(qs);
    assert.equal(r.status, 200, `qs=${qs}`);
    assert.equal(r.body.year, THIS_YEAR);
    assert.ok(Number.isFinite(r.body.estimatedTax));
  }
});

test('tax: 공백만 다른 연도는 그 연도로 읽는다', async () => {
  const r = await tax('year=%202025%20');
  assert.equal(r.status, 200);
  assert.equal(r.body.year, 2025);
});
