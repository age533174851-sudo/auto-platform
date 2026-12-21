// scripts/test-backtest-inputs.mjs
//
// **보내지 않은 수수료·배율로 성적표를 만들지 않는다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 무엇이 RED 였나 (main b1032e91 에서 라우트를 실제로 호출해 측정)
// ──────────────────────────────────────────────────────────────
//   feeRate: true      → 수수료 편도 **100.000%** · 수익률 -200% ·
//                        최종자산 -1,000,000 (`Number(true)` 가 1)
//   feeRate: 0         → 조용히 **0.1%** 로 바뀐다 (`|| 기본값` 이 0 을 버린다)
//   feeRate: 'abc'     → 경고 없이 기본값
//   initialCash: true  → 초기자금 **1원** · initialCash: 0 → 조용히 100만
//   leverage: [10]     → **10배**로 돈다
//   periodDays: true   → 봉 1개 → `candleCount: 0` 인데 `ok: true` (수익률 0)
//
// 이 라우트 안에는 이미 "`Number(x) || 기본값`으로 쓰면 안 된다"는 주석이
// 있었다(청산 규칙 쪽 `numOrUndef`). **위 네 칸만 그 규칙에서 빠져 있었다.**
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/backtest/route.ts';

/** 시세는 경계다 — 망을 부르지 않고, 난수 캔들 경로로 엔진만 돌린다. */
function loader() {
  const cache = new Map();
  return function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name === '@/lib/markets/venueBars') {
        return { fetchVenueBars: async () => { throw new Error('offline (시험 경계)'); } };
      }
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  };
}

const BASE = { symbol: 'BTCUSDT', strategy: 'ema-cross', timeframe: '1d',
  allowSynthetic: true, periodDays: 200 };

async function backtest(body) {
  const { POST } = loader()(resolve(ROOT, ROUTE));
  const r = await POST({ json: async () => body });
  return { status: r.status, body: await r.json() };
}

test('★ 수가 아닌 값으로 성적표를 만들지 않는다 — 수수료 100% 를 지어내지 않는다', async () => {
  for (const [key, bad] of [['feeRate', true], ['initialCash', true], ['leverage', [10]],
                            ['periodDays', true], ['feeRate', 'abc'], ['leverage', '0x2']]) {
    const r = await backtest({ ...BASE, [key]: bad });
    assert.equal(r.status, 400, `${key}=${JSON.stringify(bad)} → ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error, 'unreadable_number');
    assert.deepEqual(r.body.fields, [key]);
    assert.ok(!r.body.summary, '성적표를 돌려주면 사용자는 그것을 전략 판단에 쓴다');
  }
});

test('★ 명시한 수수료 0 은 0 으로 돈다 — 조용히 0.1% 로 바뀌지 않는다', async () => {
  const r = await backtest({ ...BASE, feeRate: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.inputs.feeRate, 0);
  assert.ok(!/수수료 편도 0\.100%/.test(String(r.body.costNote)), String(r.body.costNote));
});

test('★ 돌 수 없는 값은 기본값으로 바꾸지 않고 막는다', async () => {
  for (const [key, bad] of [['initialCash', 0], ['initialCash', -5], ['leverage', 0],
                            ['feeRate', 1], ['feeRate', -0.1], ['periodDays', 0]]) {
    const r = await backtest({ ...BASE, [key]: bad });
    assert.equal(r.status, 400, `${key}=${bad} → ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error, 'out_of_range');
    assert.deepEqual(r.body.fields, [key]);
  }
});

test('★ 봉이 모자라면 성적표를 내지 않는다 — candleCount 0 에 ok:true 를 적지 않는다', async () => {
  const r = await backtest({ ...BASE, periodDays: 5 });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error, 'not_enough_candles');
  assert.ok(r.body.candleCount < 30, JSON.stringify(r.body));
  assert.ok(!r.body.summary);
});

test('정상 요청은 그대로 돈다 — 수정이 쓰던 길을 막지 않았다', async () => {
  const r = await backtest({ ...BASE, initialCash: 2_000_000, feeRate: 0.0004, leverage: 3 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.deepEqual(r.body.inputs, { initialCash: 2_000_000, feeRate: 0.0004, leverage: 3, periodDays: 200 });
  assert.ok(r.body.candleCount >= 30, JSON.stringify(r.body.candleCount));
  assert.equal(r.body.source, 'synthetic');
  assert.match(String(r.body.dataNote), /난수로 만든 가격/);
});

test('안 보낸 칸은 기본값이고, 그 값이 응답에 적힌다', async () => {
  const r = await backtest({ symbol: 'BTCUSDT', strategy: 'ema-cross', timeframe: '1d', allowSynthetic: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.inputs, { initialCash: 1_000_000, feeRate: 0.001, leverage: 1, periodDays: 365 });
});

test('본문의 수를 읽는 자리는 하나다 — 이 라우트도 그 파일을 쓴다', () => {
  const code = readFileSync(resolve(ROOT, ROUTE), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.match(code, /from '@\/lib\/markets\/bodyNumber'/);
  assert.ok(!/Number\(body\?\.\w+\)\s*\|\|/.test(code), '`Number(body?.x) || 기본값` 이 다시 생겼다');
});
