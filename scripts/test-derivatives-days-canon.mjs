// scripts/test-derivatives-days-canon.mjs
//
// **29일치 완전한 OI 데이터를 들고 "OI 데이터가 0%뿐입니다"라고 적었다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `/api/derivatives/history` 가 기간을 `Math.min(Number(x || 365), 2000)`
// 로 읽었다. `?days=abc` 는 `Number('abc')` = **NaN** 이고, NaN 은
// `Math.min` 도 그 뒤의 비교도 전부 통과한다. 이 라우트를 실제로 돌려
// (거래소 호출을 가로채 **29일치 완전한** 펀딩·OI 를 돌려주고) 잰 값:
//
//   ?days=365 → 창 365일 · fullPct 7.95% · "OI 데이터가 8%뿐입니다"
//   ?days=30  → 창 30일  · fullPct 96.7% · "커버리지 충분"
//   ?days=abc → 창 **NaN** · ok: true
//               requestedDays null · totalDays null · noneDays null
//               **fullPct 0 · "OI 데이터가 0%뿐입니다"**
//
// 마지막 줄이 비싸다. `coverageReport` 의
// `backtestDays > 0 ? (full / backtestDays) * 100 : 0` 에서 NaN 이
// **`: 0` 가지를 고른다.** 그래서 29일치가 실제로 있는데 0% 라고
// 단정하고, 그 문장은 "장기 백테스트에서 파생 축은 사실상 펀딩비
// 전용"이라는 판단까지 붙여서 나간다.
//
// `start = Date.now() - NaN * 86400000` 도 NaN 이라 **거래소 호출이 NaN
// 시작시각을 받는다.** POST 는 거기에 더해 DB upsert 까지 한다.
//
// GET·POST 가 같은 입력을 읽으므로 **읽는 자리를 `readDays` 한 곳으로**
// 모았다. 범위 정책(2000일 상한·falsy 기본 365)은 바꾸지 않았다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/derivatives/history/route.ts';

/** 거래소 호출에 **실제로 넘어간 시작시각**을 기록한다. */
const fetched = [];

function loadRoute() {
  const cache = new Map();
  const pick = b => (existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts');
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const m = { exports: {} };
    cache.set(file, m);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = n => {
      if (n === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (n === '@/lib/derivatives/history') {
        // 집계·커버리지 판정은 **실제 함수**를 쓴다. 거래소만 가로챈다.
        const real = load(resolve(ROOT, 'src/lib/derivatives/history.ts'));
        return {
          ...real,
          fetchDerivativesHistory: async (symbol, startTime) => {
            fetched.push(startTime);
            const funding = [], oi = [];
            const day = 86_400_000, base = Date.UTC(2026, 10, 1);
            for (let i = 0; i < 30; i++) {
              funding.push({ t: base + i * day, rate: 0.0001 });
              oi.push({ t: base + i * day, oi: 1000 + i * 10 });
            }
            return {
              symbol, funding, oi,
              fundingFrom: funding[0].t, fundingTo: funding[29].t,
              oiFrom: oi[0].t, oiTo: oi[29].t,
              fetchedAt: Date.now(), warnings: [],
            };
          },
        };
      }
      if (n.startsWith('@/')) return load(pick(resolve(ROOT, 'src', n.slice(2))));
      if (n.startsWith('.')) return load(pick(resolve(dirname(file), n)));
      return require(n);
    };
    new Function('require', 'module', 'exports', js)(local, m, m.exports);
    return m.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

const { GET } = loadRoute();

async function ask(days) {
  fetched.length = 0;
  const q = days === undefined ? '' : `&days=${encodeURIComponent(String(days))}`;
  const res = await GET({ url: `https://x/api/derivatives/history?symbol=BTCUSDT${q}` });
  return { status: res.status, json: await res.json(), fetched: fetched.slice() };
}

// ── 대조군: 수정이 정상 조회의 판정을 바꾸지 않는다 ────────────────

test('대조군 — 365일은 그대로, 29일치가 8%로 적힌다', async () => {
  const r = await ask(365);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.requestedDays, 365);
  assert.equal(r.json.coverage.totalDays, 365);
  assert.equal(r.json.coverage.fullDays, 29);
  assert.ok(Math.abs(r.json.coverage.fullPct - 7.945) < 0.01, String(r.json.coverage.fullPct));
  assert.equal(r.fetched.length, 1);
  assert.ok(Number.isFinite(r.fetched[0]), '거래소에 유한한 시작시각을 넘긴다');
});

test('대조군 — 30일은 커버리지 충분으로 적힌다', async () => {
  const r = await ask(30);
  assert.equal(r.status, 200);
  assert.equal(r.json.coverage.fullDays, 29);
  assert.ok(r.json.coverage.fullPct > 96, String(r.json.coverage.fullPct));
  assert.match(r.json.coverage.note, /커버리지 충분/);
});

test('대조군 — 안 보내면 기존 기본값 365 그대로', async () => {
  for (const v of [undefined, '']) {
    const r = await ask(v);
    assert.equal(r.status, 200, `days=${JSON.stringify(v)}`);
    assert.equal(r.json.requestedDays, 365, `days=${JSON.stringify(v)}`);
  }
});

test('대조군 — 2000일 상한과 읽히는 값은 그대로', async () => {
  const big = await ask('1e9');
  assert.equal(big.status, 200);
  assert.equal(big.json.requestedDays, 2000, '상한 2000 유지');
  for (const [v, want] of [['7', 7], ['0.5', 0.5], ['1e2', 100], [' 30 ', 30]]) {
    const r = await ask(v);
    assert.equal(r.status, 200, `days=${JSON.stringify(v)} → ${JSON.stringify(r.json)}`);
    assert.equal(r.json.requestedDays, want, `days=${JSON.stringify(v)}`);
  }
});

// ── 결함: 못 읽은 기간이 NaN 으로 흘러 0% 를 단정했다 ───────────────

test('★ ?days=abc 가 "OI 데이터가 0%뿐입니다"를 단정하던 것', async () => {
  const r = await ask('abc');
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'days_unreadable');
  assert.equal(r.json.ok, false);
  assert.deepEqual(r.fetched, [], '거래소를 부르지 않는다');
  assert.equal(r.json.coverage, undefined, '읽지 못한 기간으로 커버리지를 적지 않는다');
});

test('★ 수로 읽히지 않는 기간 전부 — NaN 을 흘려보내지 않는다', async () => {
  for (const v of ['true', 'NaN', 'Infinity', '30일', '1,000', '365d', '{}', '[]']) {
    const r = await ask(v);
    const label = `days=${JSON.stringify(v)}`;
    assert.equal(r.status, 400, `${label} → ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'days_unreadable', label);
    assert.deepEqual(r.fetched, [], `${label}: 거래소를 부르지 않는다`);
  }
});

test('★ 거절한 요청은 커버리지 숫자를 null 로도 적지 않는다', async () => {
  // 예전에는 NaN 이 JSON 에서 null 이 되어 「안 보냄」과 구분되지 않았다.
  const r = await ask('abc');
  assert.equal(r.json.requestedDays, undefined);
  assert.equal(r.json.funding, undefined);
  assert.equal(r.json.openInterest, undefined);
  assert.equal(r.status, 400);
  assert.match(r.json.message, /기간/);
});

// ── GET·POST 가 같은 한 곳을 쓴다 ───────────────────────────────────

test('기간 읽기가 한 곳에 있고 범위 정책은 그대로다', async () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  // 주석에는 **예전 코드가 인용돼 있다.** 보는 것은 실제로 도는 줄이다.
  const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.deepEqual(code.match(/Number\(/g) || [], [], 'Number( 로 읽는 자리가 남았다');
  assert.equal((code.match(/function readDays\(/g) || []).length, 1, '읽는 함수는 하나다');
  assert.equal((code.match(/readDays\(/g) || []).length, 3, 'GET·POST 가 그 하나를 쓴다 (정의 1 + 호출 2)');
  assert.ok(code.includes('positionAmountOrNull'), '수 읽기 정본을 쓴다');
  assert.ok(code.includes('Math.min(n, 2000)'), '2000일 상한을 그대로 둔다');
  assert.equal((code.match(/days_unreadable/g) || []).length, 2, 'GET·POST 둘 다 거절한다');
});
