// /api/fmp/quote 가 확인하지 못한 시세를 「0원」이나 예시 가격으로 ok:true 응답하지 않는다.
//
// 고장 (기준 main 7ffae39d):
//   · 공급원이 price 칸 없이 답하면 `q.price ?? 0` → source:'live' · price 0 · ok:true
//   · 키가 있는데 공급원 호출이 실패하면 catch 가 예시 표(MOCK)를 ok:true 로 돌려준다
//     — AAPL 192.5 같은 고정 숫자가 「조회 실패」 대신 시세 자리에 앉는다
//   · 키가 없을 때 예시 표에 없는 종목은 price 0 · ok:true
//   · 등락·고가·저가·거래량을 못 받으면 0 으로 적는다 (0 은 「변동 없음」이다)
//
// 라우트를 실제로 실행해서 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const ts = require_('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ROUTE = 'src/app/api/fmp/quote/route.ts';

function loadRoute(rel) {
  const abs = path.join(ROOT, rel);
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => {
    if (id === 'next/server') {
      return {
        NextRequest: class {},
        NextResponse: { json: (body, init) => ({ __json: body, status: init?.status ?? 200 }) },
      };
    }
    // 숫자 판정 정본. 라우트가 정본을 부르므로 시험도 같은 파일을 컴파일해 쓴다.
    if (id === '@/lib/engine/closeEvidence') return loadRoute('src/lib/engine/closeEvidence.ts');
    throw new Error('unexpected require: ' + id);
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    req, mod, mod.exports, abs, path.dirname(abs),
  );
  return mod.exports;
}

const route = loadRoute(ROUTE);
const KEY = 'TEST-ONLY-PLACEHOLDER-KEY';

/** fetcher(url) 가 바깥 응답을 정한다. withKey=false 면 키 없는 가지. */
async function call(symbol, fetcher, { withKey = true } = {}) {
  const realFetch = globalThis.fetch;
  const realKey = process.env.FMP_API_KEY;
  const realErr = console.error;
  if (withKey) process.env.FMP_API_KEY = KEY; else delete process.env.FMP_API_KEY;
  globalThis.fetch = async (u) => fetcher(String(u));
  console.error = () => {};
  try {
    const res = await route.GET({ url: `https://app.example/api/fmp/quote?symbol=${symbol}` });
    return { status: res.status, body: res.__json };
  } finally {
    globalThis.fetch = realFetch;
    console.error = realErr;
    if (realKey === undefined) delete process.env.FMP_API_KEY;
    else process.env.FMP_API_KEY = realKey;
  }
}

const json = (v) => ({ ok: true, json: async () => v });
const reply = (quote, profile = [{ companyName: 'Apple Inc.', image: null, sector: 'Tech' }]) =>
  (u) => (u.includes('/quote/') ? json(quote) : json(profile));

// ── 고장: 지어낸 시세 ────────────────────────────────────────────────────
test('공급원이 price 없이 답하면 「live · 0원」이 아니라 조회 실패다', async () => {
  const r = await call('AAPL', reply([{ symbol: 'AAPL', name: 'Apple Inc.' }]));
  assert.notEqual(r.body.ok, true, 'ok:true 로 답하면 안 된다');
  assert.equal(r.body.data, undefined, '시세 칸 자체가 없어야 한다');
  assert.equal(r.body.code, 'QUOTE_UNREADABLE');
  assert.ok(r.status >= 500);
});

for (const bad of [null, 'abc', 0, -1, '', Number.NaN]) {
  test(`price=${JSON.stringify(bad)} 를 시세로 적지 않는다`, async () => {
    const r = await call('AAPL', reply([{ symbol: 'AAPL', price: bad }]));
    assert.notEqual(r.body.ok, true);
    assert.equal(r.body.code, 'QUOTE_UNREADABLE');
  });
}

test('키가 있는데 공급원 호출이 실패하면 예시 가격을 ok:true 로 주지 않는다', async () => {
  const r = await call('AAPL', () => ({ ok: false }));
  assert.notEqual(r.body.ok, true);
  assert.equal(r.body.data, undefined, '예시 표 숫자가 새어 나가면 안 된다');
  assert.equal(r.body.code, 'QUOTE_UNREADABLE');
  assert.ok(r.status >= 500);
});

test('키가 있는데 fetch 가 던져도 예시 가격을 주지 않는다', async () => {
  const r = await call('AAPL', () => { throw new Error('timeout'); });
  assert.notEqual(r.body.ok, true);
  assert.equal(r.body.data, undefined);
});

test('키가 없을 때 예시 표에 없는 종목은 「0원」이 아니라 예시 없음이다', async () => {
  const r = await call('ZZZZ', () => { throw new Error('should not fetch'); }, { withKey: false });
  assert.notEqual(r.body.ok, true);
  assert.equal(r.body.data, undefined);
  assert.equal(r.body.code, 'NO_DEMO_QUOTE');
});

test('못 받은 등락·고가·저가·거래량은 0 이 아니라 null 이다', async () => {
  const r = await call('AAPL', reply([{ symbol: 'AAPL', price: 190 }]));
  assert.equal(r.body.ok, true);
  const d = r.body.data[0];
  assert.equal(d.price, 190);
  for (const k of ['change', 'changesPercentage', 'dayHigh', 'dayLow', 'volume']) {
    assert.equal(d[k], null, `${k} 를 0 으로 적으면 「변동 없음」으로 읽힌다`);
  }
});

// ── 대조군: 진짜 값은 그대로 ──────────────────────────────────────────────
test('대조군: 정상 시세는 그대로 live 로 나간다 (0 등락도 진짜 0 이면 0)', async () => {
  const r = await call('AAPL', reply([{ symbol: 'AAPL', name: 'Apple Inc.', price: 190.5,
    change: 0, changesPercentage: 0, dayHigh: 191, dayLow: 189, volume: 1000 }]));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.source, 'live');
  const d = r.body.data[0];
  assert.equal(d.price, 190.5);
  assert.equal(d.change, 0);
  assert.equal(d.changesPercentage, 0);
  assert.equal(d.dayHigh, 191);
  assert.equal(d.volume, 1000);
  assert.equal(d.sector, 'Tech');
});

test('대조군: 키가 없을 때 예시 표에 있는 종목은 source:mock 으로 표시해 준다', async () => {
  const r = await call('AAPL', () => { throw new Error('should not fetch'); }, { withKey: false });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.source, 'mock');
  assert.ok(r.body.data[0].price > 0);
});

test('실패 응답에 키가 들어가지 않는다', async () => {
  const r = await call('AAPL', () => { throw new Error(`boom ${KEY}`); });
  assert.ok(!JSON.stringify(r.body).includes(KEY));
});
