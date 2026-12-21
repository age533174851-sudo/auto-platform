// 질의의 수를 못 읽었을 때 **조회한 적 없는 "0건"** 과 **NaN 프롬프트**를 만들지 않는다.
//
// 왜 이 자리가 위험한가
// ─────────────────────
// 쿼리로 오는 것은 글자다. `parseInt`·`parseFloat` 는 못 읽은 것을 `NaN` 으로,
// 접두만 숫자인 것을 **조용히 다른 수**로 읽는다.
//
// 실측(main 9ba32c72 에서 두 라우트를 직접 호출):
//   /api/fmp/news?limit=abc   → 200 ok=true **뉴스 0건**  ← 조회한 적 없는 "없음"
//                  limit=true·Infinity·-5 → 같다
//                  limit=20개 → 뉴스 3건   ← 접두만 읽어 20 이 됐다
//                  limit=2,0  → 뉴스 2건   ← 2 로 읽혔다
//   /api/ai?action=sentiment&btcChange=abc
//                             → 프롬프트 "BTC 24h 변동: NaN%" · **모델 호출 1회**
//                  btcChange=3,5 → "+3.00%"  ← 3.5 가 3 이 됐다
//
// 판정은 `/api/safety` 의 감사 로그 조회 개수와 **같은 정본**(`positionAmountOrNull`)을 쓴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname, join } from 'node:path';
import ts from 'typescript';

const nreq = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '..');
const cache = new Map();
const FAKE = new Map();

FAKE.set('next/server', {
  NextResponse: { json: (b, i) => ({ __status: i?.status ?? 200, __body: b }) },
});
let aiCalls = 0;
FAKE.set('@/lib/ai/providers', {
  callAny: async () => { aiCalls++; return { text: '(모형)', provider: 'fake', model: 'fake' }; },
});

const resolveTs = (spec, dir) => {
  let base;
  if (spec.startsWith('@/')) base = join(root, 'src', spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dir, spec);
  else return null;
  for (const c of [base + '.ts', base + '.tsx', join(base, 'index.ts')]) {
    try { readFileSync(c); return c; } catch {}
  }
  return null;
};
const loadTs = (file) => {
  if (cache.has(file)) return cache.get(file).exports;
  const out = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod);
  const dir = dirname(file);
  const req = (s) => FAKE.has(s) ? FAKE.get(s)
    : (resolveTs(s, dir) ? loadTs(resolveTs(s, dir)) : nreq(s));
  new Function('require','module','exports','__dirname','__filename', out)(req, mod, mod.exports, dir, file);
  return mod.exports;
};

const NEWS_SRC = resolve(root, 'src/app/api/fmp/news/route.ts');
const AI_SRC   = resolve(root, 'src/app/api/ai/route.ts');
const news = loadTs(NEWS_SRC);
const ai   = loadTs(AI_SRC);

// 외부 HTTP 를 부르면 시험이 깨지게 둔다 — mock 경로만 쓴다
delete process.env.FMP_API_KEY;
globalThis.fetch = async () => { throw new Error('외부 HTTP 를 불렀다'); };

const req = (qs) => ({
  url: 'http://x/api?' + qs,
  nextUrl: { searchParams: new URLSearchParams(qs) },
  headers: { get: () => null },
});
const newsGet = (v) => news.GET(req('limit=' + encodeURIComponent(v)));
const aiGet = (field, v) =>
  ai.GET(req(`action=sentiment&${field}=` + encodeURIComponent(v)));

const strip = (p) => readFileSync(p, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');

/** `parseInt`·`parseFloat` 가 조용히 다른 수로 읽거나 NaN 으로 만드는 글자들 */
const UNREADABLE = ['abc', '20개', '2,0', 'true', 'Infinity', '-Infinity', 'NaN',
                    '0x14', '0b11', '3.5%', ' ', '\t'];

test('전제: 그 글자들을 parseInt/parseFloat 가 수로 읽거나 NaN 으로 만든다', () => {
  assert.ok(Number.isNaN(parseInt('abc')), 'abc 가 NaN 이 아니면 전제가 틀렸다');
  assert.equal(parseInt('20개'), 20, '접두만 읽는 전제가 바뀌었다');
  assert.equal(parseInt('2,0'), 2);
  assert.equal(parseFloat('3.5%'), 3.5, '퍼센트 기호 전제가 바뀌었다');
  assert.equal([].slice(0, NaN).length, 0, 'slice(0, NaN) 이 빈 배열이 아니면 전제가 틀렸다');
});

test('뉴스: 못 읽은 조회 개수로는 조회하지 않고 400 을 낸다', async () => {
  for (const v of UNREADABLE) {
    const r = await newsGet(v);
    assert.equal(r.__status, 400, `limit=${JSON.stringify(v)} → ${r.__status}`);
    assert.equal(r.__body?.ok, false, JSON.stringify(v));
    assert.match(String(r.__body?.error), /limit_(unreadable|out_of_range)/, JSON.stringify(v));
  }
});

test('뉴스: 못 읽은 개수가 "뉴스 0건"이 되지 않는다', async () => {
  for (const v of UNREADABLE) {
    const r = await newsGet(v);
    assert.notEqual(r.__status, 200, `${JSON.stringify(v)} 가 200 으로 통과했다`);
    assert.ok(!Array.isArray(r.__body?.data), `${JSON.stringify(v)} 가 목록을 돌려줬다`);
  }
});

test('뉴스: 범위를 벗어난 개수도 0건으로 적지 않는다', async () => {
  for (const v of ['0', '-5', '101', '1.5']) {
    const r = await newsGet(v);
    assert.equal(r.__status, 400, `limit=${v}`);
    assert.ok(!Array.isArray(r.__body?.data), v);
  }
});

test('뉴스: 읽은 개수는 예전과 똑같이 동작한다 (회귀 가드)', async () => {
  const a = await newsGet('2');
  assert.equal(a.__status, 200);
  assert.equal(a.__body.ok, true);
  assert.equal(a.__body.data.length, 2, '2건을 달라고 했는데 다르게 왔다');
  const b = await news.GET(req(''));          // limit 없음 → 기본값
  assert.equal(b.__status, 200, 'limit 을 안 보낸 것까지 막으면 안 된다');
  assert.ok(Array.isArray(b.__body.data) && b.__body.data.length > 0, '기본값에서 빈 목록이 왔다');
  const c = await newsGet('');                // 빈 글자 → 기본값
  assert.equal(c.__status, 200, "빈 글자는 '안 보냄'과 같게 본다");
});

test('심리: 못 읽은 시장 수치로는 모델을 부르지 않는다', async () => {
  for (const field of ['btcChange', 'ethChange', 'vix']) {
    // 공백도 '안 보냄'이 아니라 못 읽은 값이다 — `vix=' '` 가 18 이 되면 안 된다
    for (const v of ['abc', '3,5', '3.5%', 'true', 'NaN', '0x14', ' ', '\t']) {
      aiCalls = 0;
      const r = await aiGet(field, v);
      assert.equal(r.__status, 400, `${field}=${JSON.stringify(v)} → ${r.__status}`);
      assert.equal(aiCalls, 0, `${field}=${JSON.stringify(v)} 에서 모델을 ${aiCalls}회 불렀다`);
      assert.equal(r.__body?.error, 'invalid_query_number');
      assert.ok(Array.isArray(r.__body?.fields) && r.__body.fields.includes(field),
        `어느 칸이 문제인지 적지 않았다: ${JSON.stringify(r.__body?.fields)}`);
    }
  }
});

test('심리: 읽은 수치·안 보낸 수치는 예전처럼 모델을 부른다 (회귀 가드)', async () => {
  aiCalls = 0;
  const a = await aiGet('btcChange', '3.5');
  assert.equal(a.__status, 200, '정상 수치가 막혔다');
  assert.equal(aiCalls, 1, '정상 수치인데 모델을 안 불렀다');
  aiCalls = 0;
  const b = await ai.GET(req('action=sentiment'));   // 아무것도 안 보냄 → 기본값
  assert.equal(b.__status, 200, '안 보낸 것까지 막으면 안 된다');
  assert.equal(aiCalls, 1);
  aiCalls = 0;
  const c = await aiGet('btcChange', '-2.5');
  assert.equal(c.__status, 200, '음수 변동은 정상이다');
  assert.equal(aiCalls, 1);
});

test('★ 배선 — 두 라우트가 제 나름의 수 읽기로 되돌아가지 않는다', () => {
  const n = strip(NEWS_SRC), a = strip(AI_SRC);
  for (const [name, src] of [['fmp/news', n], ['ai', a]]) {
    assert.ok(src.includes("from '@/lib/engine/closeEvidence'"),
      `${name} 가 정본을 import 하지 않는다`);
    assert.ok(src.includes('positionAmountOrNull('), `${name} 가 정본을 부르지 않는다`);
  }
  assert.ok(!/parseInt\(searchParams\.get\('limit'\)/.test(n), '뉴스가 다시 parseInt 로 읽는다');
  assert.ok(!/parseFloat\(searchParams\.get\('btcChange'\)/.test(a), '심리가 다시 parseFloat 로 읽는다');
  assert.ok(!/parseFloat\(searchParams\.get\('vix'\)/.test(a), 'vix 가 다시 parseFloat 로 읽힌다');
  assert.ok(n.includes('limit_unreadable'), '뉴스에 못 읽음 사유가 없다');
  assert.ok(a.includes('invalid_query_number'), '심리에 못 읽음 사유가 없다');
});
