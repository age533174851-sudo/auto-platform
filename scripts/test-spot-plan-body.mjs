// scripts/test-spot-plan-body.mjs
//
// **보내지 않은 가격으로 계획을 만들지 않는다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
// `src/lib/**/*.test.ts` 는 `scripts/run-tests.mjs` 에 등록 줄이 필요하고
// 그 파일은 열린 PR 92개가 잡고 있다. 이 자리는 등록 줄이 없다.
//
// 무엇이 RED 였나 (main b1032e91 에서 실제 함수를 돌려 측정)
// ────────────────────────────────────────────────────────
//   { total:true, tranches:true, fromPrice:true, toPrice:true }
//     → ok=true · 주문 1건 · **가격 1** (`Number(true)` 가 1)
//   { fromPrice:'0x64', … }   → ok=true · 가격 100
//   { fromPrice:[100], … }    → ok=true · 가격 100
//   { entryPrice:true, trailPct:true } → 트레일링 ok=true (시작가 1 · 1%)
//   { takeProfit:true }       → 거부되긴 하나 사유가 "익절가(1)가 평균
//                               매수가(100) 이하입니다" — **거짓 사유**다
//
// 계획 라우트는 주문을 내지 않지만, 응답의 `orders` 는 그대로
// `/api/binance/spot/order` 로 보내라고 `executeVia` 에 적혀 있다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/strategies/spot/plan/route.ts';
const CANON = 'src/lib/markets/bodyNumber.ts';

/** TS 를 그 자리에서 컴파일해 돌린다. 경계만 세운다 — 망·DB 는 부르지 않는다. */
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
      // 인증·DB 는 경계다. 연결 없이 부르므로 거래소 조회 분기는 돌지 않는다.
      if (name === '@/lib/supabase/server') {
        return { resolveUserId: async () => 'u-test', getSupabaseAdmin: () => ({}) };
      }
      // 규격 조회는 망이다 — 못 읽은 것으로 두면 최소 금액 검사만 빠진다.
      if (name === '@/lib/exchanges/binance') {
        return { getSpotSymbolFilters: async () => null };
      }
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  };
}

async function plan(body) {
  const { POST } = loader()(resolve(ROOT, ROUTE));
  const r = await POST({
    json: async () => body,
    headers: { get: () => 'x-dev-token-test' },
    nextUrl: { searchParams: new URLSearchParams() },
  });
  return { status: r.status, body: await r.json() };
}

test('★ 수가 아닌 값으로 분할 계획을 만들지 않는다 — 가격 1 을 지어내지 않는다', async () => {
  const r = await plan({ kind: 'split', side: 'BUY', symbol: 'BTCUSDT',
    total: true, tranches: true, fromPrice: true, toPrice: true });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error, 'unreadable_number');
  assert.deepEqual(r.body.fields, ['total', 'tranches', 'fromPrice', 'toPrice']);
  assert.ok(!r.body.orders, '주문 목록을 돌려주면 호출자가 그것을 주문한다');
});

test('★ 16진수 글자·배열은 가격이 아니다', async () => {
  for (const bad of ['0x64', [100], '1e2', {}, ' ', '']) {
    const r = await plan({ kind: 'split', side: 'BUY', symbol: 'BTCUSDT',
      total: 300, tranches: 3, fromPrice: bad, toPrice: 90 });
    assert.equal(r.status, 400, `${JSON.stringify(bad)} → ${JSON.stringify(r.body)}`);
    assert.deepEqual(r.body.fields, ['fromPrice']);
  }
});

test('정상 분할은 그대로 계획된다 — 수정이 쓰던 길을 막지 않았다', async () => {
  const r = await plan({ kind: 'split', side: 'BUY', symbol: 'BTCUSDT',
    total: 300, tranches: 3, fromPrice: 100, toPrice: 90 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.orders.length, 3);
  assert.deepEqual(r.body.orders.map(o => o.price), [100, 95, 90]);
  assert.equal(r.body.note, '계획입니다. 주문은 나가지 않았습니다.');
});

test('글자로 온 수는 수로 읽는다 — JSON 이 문자열로 보내는 경우', async () => {
  const r = await plan({ kind: 'split', side: 'BUY', symbol: 'BTCUSDT',
    total: '300', tranches: '3', fromPrice: '100.5', toPrice: '90' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.orders[0].price, 100.5);
});

test('★ 안 보낸 칸은 계획 함수가 자기 사유로 거부한다 — 못 읽은 것과 구분한다', async () => {
  const r = await plan({ kind: 'split', side: 'BUY', symbol: 'BTCUSDT',
    tranches: 3, fromPrice: 100, toPrice: 90 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, false);
  assert.match(r.body.warnings.join(' '), /총량이 유효하지 않습니다/);
});

test('★ 트레일링도 수가 아닌 시작가로 시작하지 않는다', async () => {
  const bad = await plan({ kind: 'trailing', symbol: 'BTCUSDT', entryPrice: true, trailPct: true });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.deepEqual(bad.body.fields, ['entryPrice', 'trailPct']);

  const ok = await plan({ kind: 'trailing', symbol: 'BTCUSDT', entryPrice: 100, trailPct: 2 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.ok, true);
  assert.ok(ok.body.trailing, '정상 트레일링은 그대로 시작한다');
});

test('★ 익절·손절이 수가 아니면 거짓 사유를 적지 않는다', async () => {
  const r = await plan({ kind: 'bracket', symbol: 'BTCUSDT', takeProfit: true, stopLoss: 90 });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.deepEqual(r.body.fields, ['takeProfit']);
  const text = JSON.stringify(r.body);
  assert.ok(!/이하입니다/.test(text), `수가 아니었던 것을 "낮은 값"으로 적었다: ${text}`);
});

test('본문의 수를 읽는 자리는 하나다 — 라우트가 그 파일을 쓴다', () => {
  const { bodyNumber } = loader()(resolve(ROOT, CANON));
  assert.equal(bodyNumber(100), 100);
  assert.equal(bodyNumber('100.5'), 100.5);
  assert.equal(bodyNumber('.5'), 0.5);
  assert.equal(bodyNumber(0), 0);
  assert.equal(bodyNumber(-3), -3);
  for (const bad of [true, false, [100], [], {}, null, undefined, NaN, Infinity, '0x64', '1e3', 'abc', '', ' ', '1,000', '70%']) {
    assert.equal(bodyNumber(bad), null, `${JSON.stringify(bad)} 를 수로 읽었다`);
  }
  // 코드(주석 제외)에 `Number(body.…)` 가 다시 생기면 경로가 둘이 된다.
  const code = readFileSync(resolve(ROOT, ROUTE), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.match(code, /from '@\/lib\/markets\/bodyNumber'/);
  assert.ok(!/Number\(body[?.]/.test(code), '라우트가 본문을 다시 Number() 로 읽는다');
});
