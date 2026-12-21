// 못 읽은 봉 값을 대체하던 자리 (src/lib/marketCandles.ts)
//
// 왜 `scripts/`에 있는가 — 이 모듈은 시험이 **하나도** 없었고,
// `scripts/run-tests.mjs`의 등록표는 열린 PR 여러 개가 함께 잡고 있다.
// `node --test scripts/test-*.mjs`는 글롭으로 찾으므로 등록 줄이 없다
// (`ci.yml`이 그 글롭을 돌린다).
//
// 기준 SHA b19754fc 에서 직접 재서 찾은 고장 — 세 소스가 똑같이 한다:
//
//   Yahoo  highs.push(Number(q.high?.[i]) || c)      못 읽은 고가 = 종가
//          volumes.push(Number(q.volume?.[i]) || 0)  못 읽은 거래량 = 0
//   FMP    highs.push(Number(k.high) || c)           같음
//   Binance highs.push(parseFloat(k[2]))             못 읽으면 NaN 을 그대로
//          volumes.push(parseFloat(k[5]) || 0)       못 읽은 거래량 = 0
//
// 0 으로 섞인 거래량은 20봉 평균을 끌어내려 **"거래량 급증"을 만든다.**
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

const cache = new Map();
function load(rel) {
  const file = resolve(root, rel);
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  cache.set(file, module.exports);
  const req = (spec) => {
    if (spec.startsWith('.')) {
      const base = resolve(dirname(file), spec);
      for (const ext of ['.ts', '/index.ts']) {
        try { readFileSync(base + ext, 'utf8'); return load(base + ext); } catch {}
      }
    }
    return require(spec);
  };
  new Function('require', 'module', 'exports', js)(req, module, module.exports);
  cache.set(file, module.exports);
  return module.exports;
}

const { fetchCandles, isCandleError } = load('src/lib/marketCandles.ts');
const { snapshotFromCandles, evaluateAll } = load('src/lib/autotrade/engine.ts');

// ── 가짜 응답 ──────────────────────────────────────────────────
const real = globalThis.fetch;
let seen = [];
function stub(bodyFor) {
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return { ok: true, status: 200, json: async () => bodyFor(String(url)) };
  };
}
function restore() { globalThis.fetch = real; seen = []; }

/** Yahoo chart 응답 — rows: [{c,h,l,v}] (null 가능) */
const yahoo = rows => ({
  chart: { result: [{ indicators: { quote: [{
    close:  rows.map(r => r.c),
    high:   rows.map(r => r.h),
    low:    rows.map(r => r.l),
    volume: rows.map(r => r.v),
  }] } }] },
});
/** Binance klines 응답 — 문자열 배열 */
const binance = rows => rows.map(r => [0, '0', r.h, r.l, r.c, r.v, 0, '0', 0, '0', '0', '0']);

/** 20봉: 거래량 1000, 마지막도 1000 — 평균 1000 · 비율 1.0 (급증 아님) */
function bars20({ nullVolAt = [], nullHiAt = [] } = {}) {
  return Array.from({ length: 20 }, (_, i) => ({
    c: 100 + i,
    h: nullHiAt.includes(i) ? null : 101 + i,
    l: 99 + i,
    v: nullVolAt.includes(i) ? null : 1000,
  }));
}
const strs = rows => rows.map(r => ({
  c: r.c === null ? null : String(r.c), h: r.h === null ? null : String(r.h),
  l: r.l === null ? null : String(r.l), v: r.v === null ? null : String(r.v),
}));

// ── ① 못 읽은 거래량이 평균을 끌어내려 "거래량 급증"을 만든다 ──
test('Yahoo: 못 읽은 거래량 10봉이 섞이면 "거래량 급증"을 발동하지 않는다', async () => {
  const half = [5,6,7,8,9,10,11,12,13,14];       // 20봉 중 10봉 거래량 null
  stub(() => yahoo(bars20({ nullVolAt: half })));
  const c = await fetchCandles('TSLA', 'stock', '1h', 150);
  restore();
  assert.equal(isCandleError(c), false);

  // 못 읽은 것을 0 으로 적지 않는다
  assert.equal(c.volumeUnreadable, 10);
  assert.equal(c.volumes.includes(0), false);

  const snap = snapshotFromCandles(c);
  const r = evaluateAll([{ indicator: 'Volume', operator: 'volume_surge', value: 2 }], snap);
  // 기준 SHA: 평균 500 · 마지막 1000 → 비율 2.0 → pass:true ("급증")
  assert.equal(r.allPass, false);
  assert.equal(r.details[0].pass, false);
  assert.ok(r.dataMissing.length > 0, '거래량을 못 읽었으면 미측정으로 적는다');
});

test('Binance: 못 읽은 거래량도 0 으로 적지 않는다', async () => {
  stub(() => binance(strs(bars20({ nullVolAt: [3, 4] }))));
  const c = await fetchCandles('BTC', 'crypto', '1h', 150);
  restore();
  assert.equal(isCandleError(c), false);
  assert.equal(c.volumeUnreadable, 2);
  assert.equal(c.volumes.includes(0), false);
});

// ── ② 못 읽은 고가를 종가로 적지 않는다 ───────────────────────
test('Yahoo: 고가를 못 읽은 봉을 종가로 메우지 않는다', async () => {
  stub(() => yahoo(bars20({ nullHiAt: [7] })));
  const c = await fetchCandles('AAPL', 'stock', '1h', 150);
  restore();
  assert.equal(isCandleError(c), false);
  assert.equal(c.barUnreadable, 1);
  assert.equal(c.closes.length, 19, '못 읽은 봉은 빼고 센다');
  assert.equal(c.highs.length, 19);
  // 기준 SHA: 20봉이 남고 highs[7] === closes[7] (종가로 메움)
  for (let i = 0; i < c.closes.length; i++) {
    assert.notEqual(c.highs[i], c.closes[i], `봉 ${i}: 고가가 종가와 같다 = 메운 것`);
  }
});

test('Binance: 고가를 못 읽으면 NaN 을 봉으로 내보내지 않는다', async () => {
  stub(() => binance(strs(bars20({ nullHiAt: [2] }))));
  const c = await fetchCandles('ETH', 'crypto', '1h', 150);
  restore();
  assert.equal(isCandleError(c), false);
  assert.equal(c.barUnreadable, 1);
  assert.equal(c.highs.some(v => !Number.isFinite(v)), false, 'NaN 이 봉 배열에 남았다');
  assert.equal(c.highs.length, c.closes.length);
});

// ── ③ 대조군 — 다 읽힌 응답은 그대로 ─────────────────────────
test('대조군: 전부 읽힌 Yahoo 응답은 값과 길이가 그대로다', async () => {
  stub(() => yahoo(bars20()));
  const c = await fetchCandles('NVDA', 'stock', '1h', 150);
  restore();
  assert.equal(isCandleError(c), false);
  assert.equal(c.closes.length, 20);
  assert.equal(c.volumes.length, 20);
  assert.equal(c.volumeUnreadable, 0);
  assert.equal(c.barUnreadable, 0);
  assert.equal(c.closes[19], 119);
  assert.equal(c.highs[19], 120);
  assert.equal(c.lows[0], 99);
  assert.equal(c.volumes[0], 1000);
});

test('대조군: 진짜 0 거래량은 0 으로 남는다 (읽은 0 과 못 읽은 것을 구별한다)', async () => {
  const rows = bars20();
  rows[11].v = 0;                                  // 거래가 없던 봉
  stub(() => yahoo(rows));
  const c = await fetchCandles('SPY', 'etf', '1h', 150);
  restore();
  assert.equal(isCandleError(c), false);
  assert.equal(c.volumeUnreadable, 0, '읽은 0 을 못 읽은 것으로 세지 않는다');
  assert.equal(c.volumes.length, 20);
  assert.equal(c.volumes[11], 0);
});

test('대조군: 휴장일(전부 null)은 지금처럼 조용히 빠진다', async () => {
  const rows = bars20();
  rows[4] = { c: null, h: null, l: null, v: null };
  stub(() => yahoo(rows));
  const c = await fetchCandles('QQQ', 'etf', '1h', 150);
  restore();
  assert.equal(isCandleError(c), false);
  assert.equal(c.closes.length, 19);
  assert.equal(c.barUnreadable, 0, '종가가 없는 봉은 못 읽은 봉으로 세지 않는다');
});

test('대조군: 국내 6자리 코드는 .KS → .KQ 순서를 지킨다', async () => {
  stub(() => yahoo(bars20()));
  const c = await fetchCandles('005930', 'krstock', '1d', 150);
  const urls = seen.slice();
  restore();
  assert.equal(isCandleError(c), false);
  assert.ok(urls[0].includes('005930.KS'), `첫 조회가 .KS 가 아니다: ${urls[0]}`);
});
