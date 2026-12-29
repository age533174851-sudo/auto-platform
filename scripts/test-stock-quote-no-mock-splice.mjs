// scripts/test-stock-quote-no-mock-splice.mjs
//
// **실시세라고 적은 줄에 예시 값을 섞지 않는다.**
//
// `/api/stocks` 는 공급자(Polygon → Finnhub → EODHD) 응답의 칸을 못
// 읽으면 그 자리에 `MOCK_USD` 의 예시 값을 끼워 넣고도 그 줄을
// `status: 'live'` 로 적었다. 수정 전 main(e88a660e)에서 이 시험으로 잰 값:
//
//   EODHD  close 100 · change_p 0     → change24h **2.1** (AMD 예시값), live
//            — 실제 0% 가 예시 변화율로 바뀌었다 (`ch || m.c`)
//   EODHD  close 100 · change_p 'NA'  → change24h 2.1, **live**
//   Finnhub c 100 · dp null           → change24h 2.1, **live**
//   Polygon todaysChangePerc 없음     → change24h 2.1, **live**
//   Polygon day.c 0 (장 시작 전)      → 가격 **0**, live
//   EODHD 가 전부 못 읽힘             → 줄은 전부 mock 인데 응답 status **live**
//
// 라우트를 그대로 불러 본다 — 판정을 시험 안에 다시 적지 않는다.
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
const { GET } = load(resolve(ROOT, 'src/app/api/stocks/route.ts'));

const ENV_KEYS = ['POLYGON_API_KEY', 'FINNHUB_API_KEY', 'EODHD_API_KEY'];

/**
 * 공급자 하나만 켜고, 그 공급자의 응답을 `answer(url)` 로 돌려준다.
 * 환율은 고정값을 준다. 네트워크에는 나가지 않는다.
 */
async function call(provider, answer, ids = 'AMD') {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const savedFetch = globalThis.fetch;
  for (const k of ENV_KEYS) delete process.env[k];
  process.env[provider] = 'offline-test-key';
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('exchangerate-api')) return new Response(JSON.stringify({ rates: { KRW: 1000 } }));
    const body = answer(u);
    if (body === undefined) throw new Error('unexpected fetch ' + u.split('?')[0]);
    return new Response(JSON.stringify(body));
  };
  try {
    const res = await GET(new Request(`http://local/api/stocks?ids=${ids}`));
    return await res.json();
  } finally {
    globalThis.fetch = savedFetch;
    for (const k of ENV_KEYS) { if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
const row = (d, id = 'AMD') => d.data.find(r => r.id === id);

// ── EODHD ──
test('EODHD: 실제 0% 변화는 0% 다 — 예시 변화율로 바꾸지 않는다', async () => {
  const d = await call('EODHD_API_KEY', () => ({ close: '100', change_p: 0 }));
  const r = row(d);
  assert.equal(r.status, 'live');
  assert.equal(r.priceUsd, 100);
  assert.equal(r.change24h, 0);
});
test('EODHD: 변화율을 못 읽은 줄을 live 로 적지 않는다', async () => {
  const d = await call('EODHD_API_KEY', () => ({ close: '100', change_p: 'NA' }));
  const r = row(d);
  assert.notEqual(r.status, 'live', JSON.stringify(r));
});
test('EODHD: 전부 못 읽었으면 응답 전체를 live 로 적지 않는다', async () => {
  const d = await call('EODHD_API_KEY', () => ({ close: 'NA', change_p: 'NA' }), 'AMD,NVDA');
  assert.ok(d.data.length === 2 && d.data.every(r => r.status === 'mock'));
  assert.equal(d.status, 'mock');
});
test('EODHD: 정상 값은 그대로 live 다 (대조군)', async () => {
  const d = await call('EODHD_API_KEY', () => ({ close: 120.5, change_p: -3.25 }));
  const r = row(d);
  assert.equal(r.status, 'live');
  assert.equal(r.priceUsd, 120.5);
  assert.equal(r.change24h, -3.25);
  assert.equal(r.price, 120500);
  assert.equal(d.status, 'live');
});

// ── Finnhub ──
test('Finnhub: 변화율(dp)이 없는 줄을 live 로 적지 않는다', async () => {
  const d = await call('FINNHUB_API_KEY', () => ({ c: 100, dp: null }));
  assert.notEqual(row(d).status, 'live', JSON.stringify(row(d)));
});
test('Finnhub: 실제 0% 와 정상 가격은 live 다 (대조군)', async () => {
  const d = await call('FINNHUB_API_KEY', () => ({ c: 100, dp: 0 }));
  const r = row(d);
  assert.equal(r.status, 'live');
  assert.equal(r.change24h, 0);
  assert.equal(r.priceUsd, 100);
});
test('Finnhub: 가격 0(모르는 종목)은 mock 이다 (대조군)', async () => {
  const d = await call('FINNHUB_API_KEY', () => ({ c: 0, dp: null }));
  assert.equal(row(d).status, 'mock');
  assert.equal(d.status, 'mock');
});

// ── Polygon ──
const snap = (o) => () => ({ tickers: [{ ticker: 'AMD', ...o }] });
test('Polygon: 변화율이 없는 줄을 live 로 적지 않는다', async () => {
  const d = await call('POLYGON_API_KEY', snap({ day: { c: 100 } }));
  assert.notEqual(row(d).status, 'live', JSON.stringify(row(d)));
});
test('Polygon: 장 시작 전 day.c 0 을 가격 0 으로 적지 않는다', async () => {
  const d = await call('POLYGON_API_KEY', snap({ day: { c: 0 }, prevDay: { c: 150 }, todaysChangePerc: 0 }));
  const r = row(d);
  assert.ok(r.priceUsd > 0, JSON.stringify(r));
  assert.equal(r.priceUsd, 150);
  assert.equal(r.status, 'live');
});
test('Polygon: 정상 스냅샷은 live 다 (대조군)', async () => {
  const d = await call('POLYGON_API_KEY', snap({ day: { c: 101.234 }, todaysChangePerc: 1.5 }));
  const r = row(d);
  assert.equal(r.status, 'live');
  assert.equal(r.priceUsd, 101.23);
  assert.equal(r.change24h, 1.5);
});
test('mock 줄에는 실시세와 예시가 섞이지 않는다 — 가격·변화율 둘 다 예시다', async () => {
  const d = await call('EODHD_API_KEY', () => ({ close: '100', change_p: 'NA' }));
  const r = row(d);
  assert.equal(r.status, 'mock');
  assert.notEqual(r.priceUsd, 100, '실시세 가격을 예시 줄에 남기지 않는다');
});
