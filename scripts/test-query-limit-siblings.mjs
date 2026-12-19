// scripts/test-query-limit-siblings.mjs
//
// **못 읽은 조회 개수·기간을 「0건」이나 외부 요청 값으로 쓰지 않는다.**
//
// `/api/fmp/news` 와 `/api/safety` 는 이미 정본(`positionAmountOrNull`)으로
// 읽는데, 같은 모양의 형제 셋만 `parseInt(... || '기본값')` 으로 남아 있었다
// (`CLAUDE.md` 의 고장 ②: 경로가 둘인데 한쪽만 고침).
//
// 기준 SHA `9ba32c72` 에서 세 라우트를 **실제로 호출해** 잰 값:
//
//   /api/mcap?limit=abc        → 200 · 종목 **0건**      (slice(0, NaN))
//   /api/mcap?limit=-5         → 200 · 종목 10건         (slice(0,-5) = 뒤에서 5개 버림)
//   /api/mcap?limit=0x10       → 200 · 종목 15건         (16진수를 읽음)
//   /api/mcap?limit=1e3        → 200 · 종목 1건          (1000 요청이 1건)
//   /api/market/news?limit=abc → 나간 pageSize=**NaN**   (외부 API 로 나감)
//   /api/alpha?period=abc      → 공급자가 받은 period=**NaN**
//   /api/alpha?period=0x10     → 공급자가 받은 period=16
//
// 고친 뒤에는 셋 다 **400 + 사유**다. 되는 입력(기본값·유효한 수)은 그대로다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const ts = req('typescript');
const ROOT = process.cwd();
const cache = new Map();

function resolveSpec(spec, fromFile) {
  let base;
  if (spec.startsWith('@/')) base = join(ROOT, 'src', spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(fromFile), spec);
  else return null;
  for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) if (existsSync(base + ext)) return base + ext;
  return null;
}
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  cache.set(file, module.exports);
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    (spec) => { const p = resolveSpec(spec, file); return p ? load(p) : req(spec); },
    module, module.exports, file, dirname(file));
  cache.set(file, module.exports);
  return module.exports;
}

// ── 외부 통신은 전부 막고, 나간 URL 만 기록한다 ──
const outbound = [];
globalThis.fetch = async (url) => {
  outbound.push(String(url));
  return { ok: false, status: 599, json: async () => ({}), text: async () => '' };
};

// 지표 공급자는 스텁 — 넘어온 period 를 기록만 한다
const avPath = join(ROOT, 'src/lib/providers/alphavantage.ts');
const provider = [];
cache.set(avPath, {
  getRSI: async (s, p) => { provider.push(p); return []; },
  getMACD: async () => [], getBollingerBands: async (s, p) => { provider.push(p); return []; },
  getEMA: async (s, p) => { provider.push(p); return []; },
  getSMA: async (s, p) => { provider.push(p); return []; },
  getDailyCandles: async () => [], getIntradayCandles: async () => [],
});

process.env.ALPHA_VANTAGE_API_KEY = 'test-fake-key';
process.env.NEWS_API_KEY = 'test-fake-news';
process.env.FINNHUB_API_KEY = 'test-fake-finn';

const { NextRequest } = req('next/server');
const mcap  = load(join(ROOT, 'src/app/api/mcap/route.ts'));
const news  = load(join(ROOT, 'src/app/api/market/news/route.ts'));
const alpha = load(join(ROOT, 'src/app/api/alpha/route.ts'));

async function hit(mod, url) {
  const r = await mod.GET(new NextRequest(url));
  return { status: r.status, body: await r.json().catch(() => null) };
}

/** 못 읽은 것으로 보아야 하는 입력들 */
const UNREADABLE = ['abc', 'true', '%20', 'Infinity', '20%EA%B0%9C', '2,0', '0x10'];
/**
 * 정본이 **올바르게** 읽는 것. 여기 두는 이유: 옛 `parseInt('1e3')` 은
 * 'e' 앞에서 끊겨 **1** 이었다(1000 요청이 1건). 정본은 1000 으로 읽는다 —
 * 즉 이 입력은 「못 읽은 것」이 아니라 **전에 잘못 읽던 것**이다.
 */
const READ_CORRECTLY = [['1e3', 1000]];
/** 수로는 읽히지만 1 미만이라 막아야 하는 것 */
const OUT_OF_RANGE = ['-5', '0', '1.5'];

test('/api/mcap — 못 읽은 limit 을 「0건」으로 적지 않는다 (400 + 사유)', async () => {
  for (const c of UNREADABLE) {
    const { status, body } = await hit(mcap, `http://x/api/mcap?cat=%EC%A0%84%EC%B2%B4&limit=${c}`);
    assert.equal(status, 400, `limit=${c} 가 400 이 아니다 (${status})`);
    assert.equal(body.ok, false);
    assert.match(String(body.error), /^limit_(unreadable|out_of_range)$/);
    assert.ok(!('data' in body), `limit=${c} 응답에 목록이 실렸다`);
  }
});

test('/api/mcap — `1e3` 은 막는 게 아니라 1000 으로 읽는다 (상한 20 적용)', async () => {
  for (const [raw] of READ_CORRECTLY) {
    const { status, body } = await hit(mcap, `http://x/api/mcap?cat=%EC%A0%84%EC%B2%B4&limit=${raw}`);
    assert.equal(status, 200, `limit=${raw} 가 200 이 아니다 (${status})`);
    assert.ok(body.data.length <= 20, '상한 20 이 깨졌다');
    assert.ok(body.data.length > 1, `limit=${raw} 가 옛 parseInt 처럼 1건으로 읽혔다`);
  }
});

test('/api/market/news — `1e3` 은 1000 으로 나간다 (옛 parseInt 는 1 이었다)', async () => {
  for (const [raw, want] of READ_CORRECTLY) {
    outbound.length = 0;
    await hit(news, `http://x/api/market/news?limit=${raw}`);
    const sent = outbound.find(u => u.includes('pageSize='));
    assert.ok(sent, '외부 요청이 나가지 않았다');
    assert.match(sent, new RegExp(`pageSize=${want}(&|$)`));
  }
});

test('/api/alpha — `1e3` 은 1000 으로 공급자에게 간다 (옛 parseInt 는 1 이었다)', async () => {
  for (const [raw, want] of READ_CORRECTLY) {
    provider.length = 0;
    const { status } = await hit(alpha, `http://x/api/alpha?action=rsi&symbol=AAPL&period=${raw}`);
    assert.equal(status, 200);
    assert.equal(provider[0], want);
  }
});

test('/api/mcap — 1 미만·소수는 막는다', async () => {
  for (const c of OUT_OF_RANGE) {
    const { status, body } = await hit(mcap, `http://x/api/mcap?cat=%EC%A0%84%EC%B2%B4&limit=${c}`);
    assert.equal(status, 400, `limit=${c} 가 400 이 아니다 (${status})`);
    assert.equal(body.error, 'limit_out_of_range');
  }
});

test('/api/mcap — 되는 입력은 그대로다 (기본값·유효한 수·상한 20 유지)', async () => {
  const none = await hit(mcap, 'http://x/api/mcap?cat=%EC%A0%84%EC%B2%B4');
  assert.equal(none.status, 200);
  assert.equal(none.body.data.length, 10, '기본값 10건이 아니다');

  const three = await hit(mcap, 'http://x/api/mcap?cat=%EC%A0%84%EC%B2%B4&limit=3');
  assert.equal(three.status, 200);
  assert.equal(three.body.data.length, 3);

  // 상한은 바꾸지 않았다 — 20 을 넘겨도 400 이 아니라 기존대로 잘린다
  const big = await hit(mcap, 'http://x/api/mcap?cat=%EC%A0%84%EC%B2%B4&limit=999');
  assert.equal(big.status, 200, '상한 초과를 새로 막았다 — 기존 동작을 바꾸면 안 된다');
  assert.ok(big.body.data.length <= 20);
});

test('/api/market/news — 못 읽은 limit 을 외부 요청(pageSize)에 싣지 않는다', async () => {
  for (const c of UNREADABLE) {
    outbound.length = 0;
    const { status, body } = await hit(news, `http://x/api/market/news?limit=${c}`);
    assert.equal(status, 400, `limit=${c} 가 400 이 아니다 (${status})`);
    assert.equal(body.ok, false);
    assert.equal(outbound.length, 0, `limit=${c} 인데 외부 요청이 ${outbound.length}건 나갔다`);
  }
});

test('/api/market/news — 되는 입력은 그대로 pageSize 에 실린다', async () => {
  outbound.length = 0;
  await hit(news, 'http://x/api/market/news?limit=7');
  const sent = outbound.find(u => u.includes('pageSize='));
  assert.ok(sent, '외부 요청이 나가지 않았다');
  assert.match(sent, /pageSize=7(&|$)/);
});

test('/api/alpha — 못 읽은 period 를 공급자에게 넘기지 않는다', async () => {
  for (const c of UNREADABLE) {
    provider.length = 0;
    const { status, body } = await hit(alpha, `http://x/api/alpha?action=rsi&symbol=AAPL&period=${c}`);
    assert.equal(status, 400, `period=${c} 가 400 이 아니다 (${status})`);
    assert.equal(body.ok, false);
    assert.match(String(body.error), /^period_(unreadable|out_of_range)$/);
    assert.equal(provider.length, 0, `period=${c} 인데 공급자가 ${JSON.stringify(provider)} 를 받았다`);
  }
});

test('/api/alpha — 되는 입력은 그대로 공급자에게 간다 (기본 14 포함)', async () => {
  provider.length = 0;
  const a = await hit(alpha, 'http://x/api/alpha?action=rsi&symbol=AAPL');
  assert.equal(a.status, 200);
  assert.equal(provider[0], 14, '기본 기간 14 가 아니다');

  provider.length = 0;
  const b = await hit(alpha, 'http://x/api/alpha?action=rsi&symbol=AAPL&period=21');
  assert.equal(b.status, 200);
  assert.equal(provider[0], 21);
});

test('세 라우트가 같은 정본을 쓴다 — 사본을 다시 만들지 않았다', () => {
  for (const f of ['src/app/api/mcap/route.ts', 'src/app/api/market/news/route.ts', 'src/app/api/alpha/route.ts']) {
    const src = readFileSync(join(ROOT, f), 'utf8');
    assert.match(src, /import \{ positionAmountOrNull \} from '@\/lib\/engine\/closeEvidence'/,
      `${f} 가 정본을 import 하지 않는다`);
    const body = src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/parseInt\(\s*searchParams\.get/.test(body),
      `${f} 에 parseInt(searchParams.get(...)) 가 남아 있다`);
  }
});
