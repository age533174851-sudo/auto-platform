// 읽지 못한 시장을 「횡보장 · 점수 0」으로 적지 않는다.
//
// 예전 /api/market-score 는 거래소에 닿지 못해도 HTTP 200 으로
// { overall:0, condition:'SIDEWAYS', volumeQuality:50, updatedAt:<지금> }
// 를 돌려줬고, 화면은 그것을 방금 측정한 시장으로 그렸다. 게다가 이
// 라우트는 동적 신호를 안 읽어서 **빌드 때 한 번 구워져** 그 지어낸
// 응답이 다음 배포까지 굳었다 (API 178개 중 정적인 것이 이 하나뿐).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function resolveId(id, fromDir) {
  let p;
  if (id.startsWith('@/')) p = path.join(ROOT, 'src', id.slice(2));
  else if (id.startsWith('.')) p = path.resolve(fromDir, id);
  else return null;
  for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx', '']) {
    const c = p + ext;
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function makeLoader() {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, jsx: ts.JsxEmit.React },
      fileName: file,
    }).outputText;
    const mod = { exports: {} };
    cache.set(file, mod);
    const dir = path.dirname(file);
    const req = (id) => {
      const r = resolveId(id, dir);
      return r ? load(r) : require(id);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
      req, mod, mod.exports, file, dir);
    return mod.exports;
  }
  return load;
}

const MARKET = path.join(ROOT, 'src/lib/market/index.ts');
const ROUTE  = path.join(ROOT, 'src/app/api/market-score/route.ts');
const DASH   = path.join(ROOT, 'src/components/SeasonDashboard.tsx');

function goodKlines(n = 210) {
  const now = Date.now();
  return Array.from({ length: n }, (_, i) => [
    now - (n - i) * 14400000,
    String(60000 + i * 10), String(60100 + i * 10),
    String(59900 + i * 10), String(60050 + i * 10), String(1000 + i),
  ]);
}

function withFetch(fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = fn;
  return () => { globalThis.fetch = prev; };
}

test('거래소에 닿지 못하면 점수를 지어내지 않는다', async () => {
  const restore = withFetch(async () => { throw new Error('ECONNREFUSED'); });
  try {
    const m = makeLoader()(MARKET);
    const r = await m.fetchMarketScore('BTCUSDT');
    assert.equal(r.ok, false, '못 읽었는데 ok:true 다');
    assert.match(r.reason, /닿지 못했습니다/);
    assert.equal('score' in r, false, '못 읽었는데 score 칸이 있다');
  } finally { restore(); }
});

test('응답 시간 초과도 못 읽음이다', async () => {
  const restore = withFetch(async () => {
    const e = new Error('timeout'); e.name = 'TimeoutError'; throw e;
  });
  try {
    const m = makeLoader()(MARKET);
    const r = await m.fetchMarketScore('BTCUSDT');
    assert.equal(r.ok, false);
    assert.match(r.reason, /응답 시간 초과/);
  } finally { restore(); }
});

test('거래소 오류 응답(451)을 중립 점수로 바꾸지 않는다', async () => {
  const restore = withFetch(async () => ({ ok: false, status: 451, json: async () => ({}) }));
  try {
    const m = makeLoader()(MARKET);
    const r = await m.fetchMarketScore('BTCUSDT');
    assert.equal(r.ok, false);
    assert.match(r.reason, /HTTP 451/);
  } finally { restore(); }
});

test('봉 목록이 비었거나 배열이 아니면 못 읽음이다', async () => {
  for (const body of [[], null, { error: 'nope' }]) {
    const restore = withFetch(async () => ({ ok: true, json: async () => body }));
    try {
      const m = makeLoader()(MARKET);
      const r = await m.fetchMarketScore('BTCUSDT');
      assert.equal(r.ok, false, `${JSON.stringify(body)} 를 읽었다고 한다`);
    } finally { restore(); }
  }
});

test('정상 응답이면 점수를 돌려준다 (성공 경로는 그대로)', async () => {
  const k = goodKlines();
  const restore = withFetch(async (u) => String(u).includes('premiumIndex')
    ? { ok: true, json: async () => ({ lastFundingRate: '0.0001' }) }
    : { ok: true, json: async () => k });
  try {
    const m = makeLoader()(MARKET);
    const r = await m.fetchMarketScore('BTCUSDT');
    assert.equal(r.ok, true);
    assert.equal(typeof r.score.overall, 'number');
    assert.ok(Number.isFinite(r.score.overall));
    assert.notEqual(r.score.condition, undefined);
  } finally { restore(); }
});

test('펀딩비가 수가 아니면 NaN 으로 흘리지 않는다 (봉은 읽혔으므로 점수는 낸다)', async () => {
  const k = goodKlines();
  const restore = withFetch(async (u) => String(u).includes('premiumIndex')
    ? { ok: true, json: async () => ({ lastFundingRate: 'abc' }) }
    : { ok: true, json: async () => k });
  try {
    const m = makeLoader()(MARKET);
    const r = await m.fetchMarketScore('BTCUSDT');
    assert.equal(r.ok, true);
    assert.ok(Number.isFinite(r.score.fundingBias), `fundingBias=${r.score.fundingBias}`);
    assert.ok(Number.isFinite(r.score.overall), `overall=${r.score.overall}`);
  } finally { restore(); }
});

test('라우트: 못 읽으면 503 과 사유를 돌려준다 — 200 이 아니다', async () => {
  const restore = withFetch(async () => { throw new Error('ECONNREFUSED'); });
  try {
    const route = makeLoader()(ROUTE);
    const res = await route.GET();
    assert.equal(res.status, 503, `status=${res.status} — 못 읽은 것을 200 으로 돌려준다`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'market_unreadable');
    assert.match(String(body.message), /닿지 못했습니다/);
    assert.equal('overall' in body, false, '못 읽었는데 overall 을 적는다');
  } finally { restore(); }
});

test('라우트: 정상이면 200 과 MarketScore 본문 (화면 계약 유지)', async () => {
  const k = goodKlines();
  const restore = withFetch(async (u) => String(u).includes('premiumIndex')
    ? { ok: true, json: async () => ({ lastFundingRate: '0.0001' }) }
    : { ok: true, json: async () => k });
  try {
    const route = makeLoader()(ROUTE);
    const res = await route.GET();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(typeof body.overall, 'number');
    assert.ok('condition' in body && 'components' in body && 'updatedAt' in body);
    assert.match(String(res.headers.get('cache-control')), /s-maxage=120/);
  } finally { restore(); }
});

test('라우트가 빌드 때 구워지지 않는다 — force-dynamic 선언', () => {
  const src = fs.readFileSync(ROUTE, 'utf8');
  assert.match(src, /export const dynamic\s*=\s*['"]force-dynamic['"]/,
    'force-dynamic 이 없으면 빌드 시점 응답이 정적으로 굳는다');
});

test('데모 점수로 갈아 끼우는 길이 없다', () => {
  const dash = fs.readFileSync(DASH, 'utf8');
  const market = fs.readFileSync(MARKET, 'utf8');
  assert.equal(/getMockMarketScore/.test(dash), false,
    '화면이 아직 하드코딩된 데모 승률/점수로 갈아 끼운다');
  assert.equal(/getMockMarketScore/.test(market), false,
    '데모 점수 생성기가 아직 남아 있다 (호출부 0이면 지운다)');
  assert.match(dash, /setUnreadable\(/, '못 읽음 상태를 들고 있지 않다');
});

// 주석에 옛 코드를 인용해 두는 파일이라, **주석을 지우고 살아 있는 코드만**
// 본다. 안 그러면 "예전에는 이랬다"는 설명 한 줄이 시험을 빨갛게 만든다.
function liveCode(file) {
  return fs.readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n');
}

test('점수 부호 표기가 `??` 우선순위에 안 묶인다', () => {
  const dash = liveCode(DASH);
  assert.equal(/score\?\.overall \?\? 0 >= 0/.test(dash), false,
    '`score?.overall ?? 0 >= 0` 은 `score?.overall ?? "+"` 로 묶여 점수가 두 번 찍힌다');
  assert.match(dash, /\(score\?\.overall \?\? 0\) >= 0/,
    '괄호로 묶은 비교가 없다');
});

// ── 소유자 Codex 레인이 r449 에서 찾은 경계 (코멘트 7830408531) ──
//
// 첫 수정은 "거래소에 닿지 못함"만 막았고, **반쯤 쓰레기인 응답**은
// 그대로 통과시켰다. 내가 직접 실행해 전부 재현했다:
//
//   봉 1개만           → HTTP 200 · overall 0  · SIDEWAYS
//   마지막 종가 'bad'  → HTTP 200 · overall −20 · WEAK_BEARISH
//   봉 시각 전체 'bad' → HTTP 200 · overall 75 · STRONG_BULLISH
//   1년 지난 210봉     → HTTP 200 · overall 75 · STRONG_BULLISH (updatedAt=지금)
//   펀딩 조회 실패     → HTTP 200 · fundingBias −1 (기본값), 근거 없음

function goodKlines210(mut = (a) => a, baseT = Date.now()) {
  const n = 210;
  const a = Array.from({ length: n }, (_, i) => [
    baseT - (n - i) * 14400000,
    String(60000 + i * 10), String(60100 + i * 10),
    String(59900 + i * 10), String(60050 + i * 10), String(1000 + i),
  ]);
  return mut(a);
}
function fetchWith(k, fundingOk = true) {
  return async (u) => String(u).includes('premiumIndex')
    ? (fundingOk
        ? { ok: true, json: async () => ({ lastFundingRate: '0.0001' }) }
        : { ok: false, status: 500, json: async () => ({}) })
    : { ok: true, json: async () => k };
}

test('봉이 모자라면 계산하지 않는다 — 봉 1개로 「횡보장」을 적지 않는다', async () => {
  const restore = withFetch(fetchWith(goodKlines210().slice(0, 1)));
  try {
    const route = makeLoader()(ROUTE);
    const res = await route.GET();
    assert.equal(res.status, 503, `status=${res.status} — 봉 1개로 점수를 냈다`);
    const b = await res.json();
    assert.match(String(b.message), /봉이 1개뿐이라/);
    assert.equal('overall' in b, false);
  } finally { restore(); }
});

test('봉 하나의 칸이 수가 아니면 그 응답을 쓰지 않는다 — 평균으로 메우지 않는다', async () => {
  const restore = withFetch(fetchWith(goodKlines210(a => { a[209][4] = 'bad'; return a; })));
  try {
    const route = makeLoader()(ROUTE);
    const res = await route.GET();
    assert.equal(res.status, 503, '마지막 종가 하나가 bad 인데 점수를 냈다');
    const b = await res.json();
    assert.match(String(b.message), /210번째 봉의 값을 수로 읽지 못했습니다/);
  } finally { restore(); }
});

test('봉 시각을 못 읽으면 신선도를 판단할 수 없으므로 쓰지 않는다', async () => {
  const restore = withFetch(fetchWith(goodKlines210(a => a.map(r => ['bad', ...r.slice(1)]))));
  try {
    const route = makeLoader()(ROUTE);
    const res = await route.GET();
    assert.equal(res.status, 503);
    const b = await res.json();
    assert.match(String(b.message), /봉의 값을 수로 읽지 못했습니다/);
  } finally { restore(); }
});

test('오래된 봉을 「지금 시장」으로 적지 않는다', async () => {
  const restore = withFetch(fetchWith(goodKlines210(a => a, Date.now() - 365 * 86400000)));
  try {
    const route = makeLoader()(ROUTE);
    const res = await route.GET();
    assert.equal(res.status, 503, '1년 지난 봉으로 STRONG_BULLISH 를 적었다');
    const b = await res.json();
    assert.match(String(b.message), /시간 전 것이라 지금 시장으로 읽지 않았습니다/);
  } finally { restore(); }
});

test('펀딩비를 못 읽으면 기본값으로 계산했다고 응답에 적는다', async () => {
  const restore = withFetch(fetchWith(goodKlines210(), false));
  try {
    const route = makeLoader()(ROUTE);
    const res = await route.GET();
    assert.equal(res.status, 200, '봉은 읽었으므로 점수는 낸다');
    const b = await res.json();
    assert.equal(b.fundingObserved, false, '기본값을 썼는데 관측값처럼 내보낸다');
    assert.match(String(b.fundingUnknownReason), /관측값이 아닙니다/);
  } finally { restore(); }
});

test('펀딩비를 읽었으면 관측값이라고 적는다', async () => {
  const restore = withFetch(fetchWith(goodKlines210(), true));
  try {
    const route = makeLoader()(ROUTE);
    const res = await route.GET();
    assert.equal(res.status, 200);
    const b = await res.json();
    assert.equal(b.fundingObserved, true);
    assert.equal(b.fundingUnknownReason, null);
    assert.equal(typeof b.overall, 'number');
  } finally { restore(); }
});

test('유한한 수여도 0·음수 가격과 음수 거래량은 봉으로 쓰지 않는다', async () => {
  for (const [field, value] of [[1, 0], [1, -1], [2, 0], [2, -1], [3, 0], [3, -1], [4, 0], [4, -1], [5, -1]]) {
    const bars = goodKlines210(a => { a[209][field] = value; return a; });
    const restore = withFetch(fetchWith(bars));
    try {
      const res = await makeLoader()(ROUTE).GET();
      assert.equal(res.status, 503, `가격/거래량 칸 ${field}=${value}를 정상 봉으로 썼다`);
      const b = await res.json();
      assert.equal(b.error, 'market_unreadable');
      assert.equal('overall' in b, false);
    } finally { restore(); }
  }
});

test('시가·종가가 고가·저가 바깥인 봉을 점수로 바꾸지 않는다', async () => {
  for (const [field, value] of [[1, 63000], [2, 60000], [3, 65000], [4, 61000]]) {
    const restore = withFetch(fetchWith(goodKlines210(a => { a[209][field] = value; return a; })));
    try {
      const res = await makeLoader()(ROUTE).GET();
      assert.equal(res.status, 503, `OHLC 범위를 벗어난 칸 ${field}=${value}를 썼다`);
    } finally { restore(); }
  }
});

test('봉 시각은 양의 안전한 정수이며 미래일 수 없다', async () => {
  for (const time of [0, -1, Date.now() - 1000.5, Number.MAX_SAFE_INTEGER + 1, Date.now() + 86400000]) {
    const restore = withFetch(fetchWith(goodKlines210(a => { a[100][0] = time; return a; })));
    try {
      const res = await makeLoader()(ROUTE).GET();
      assert.equal(res.status, 503, `잘못된 시각 ${time}를 정상 봉으로 썼다`);
    } finally { restore(); }
  }
});

test('중복·역순·빈 구간·다른 주기의 봉을 4시간봉 200개로 세지 않는다', async () => {
  const mutations = [
    a => { a[100][0] = a[99][0]; return a; },
    a => { [a[208], a[209]] = [a[209], a[208]]; return a; },
    a => { a[100][0] += 1; return a; },
    a => a.map((r, i) => [a[209][0] - (209 - i) * 3600000, ...r.slice(1)]),
  ];
  for (const mutate of mutations) {
    const restore = withFetch(fetchWith(goodKlines210(mutate)));
    try {
      const res = await makeLoader()(ROUTE).GET();
      assert.equal(res.status, 503, '잘못된 봉 순서/간격을 4시간봉으로 썼다');
    } finally { restore(); }
  }
});

test('정상 200봉의 거래량 0과 펀딩비 0·음수는 관측값으로 유지한다', async () => {
  for (const rate of ['0', '-0.0001']) {
    const bars = goodKlines210(a => a.slice(-200).map(r => [...r.slice(0, 5), 0]));
    const restore = withFetch(async u => String(u).includes('premiumIndex')
      ? { ok: true, json: async () => ({ lastFundingRate: rate }) }
      : { ok: true, json: async () => bars });
    try {
      const res = await makeLoader()(ROUTE).GET();
      assert.equal(res.status, 200);
      const b = await res.json();
      assert.equal(b.fundingObserved, true);
      assert.equal(b.fundingUnknownReason, null);
      assert.equal(b.fundingBias, Number(rate) === 0 ? 0 : 1);
      assert.ok(Number.isFinite(b.overall));
    } finally { restore(); }
  }
});
