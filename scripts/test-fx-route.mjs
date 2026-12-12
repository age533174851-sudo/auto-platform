// `/api/fx` 가 두 공급원이 모두 실패해도 2년 된 상수 `1375` 를 담아
// `ok: true` 로 답하던 자리.
//
// 형제 라우트 `/api/fx/usd` 는 같은 상수를 지우면서 이유를 적어 뒀다:
// "그 값이 언제 것인지는 아무도 모르고, 화면에는 그냥 원화 금액으로
// 보인다 — 못 읽었다는 표시가 없다." **그 수정이 이쪽 경로에는 오지
// 않았다.**
//
// main b1032e91 에서 이 라우트를 직접 불러 잰 값:
//   두 공급원 throw        → ok=true status=mock  rates.USDKRW=1375
//   두 공급원 HTTP 500     → 같음
//   본문에 rates 없음      → 같음
//   KRW 범위 밖(99999)     → 같음
//   **KRW만 있고 교차환율 없음 → ok=true status=live**
//     EURKRW 1522 · JPYKRW 9.27 · GBPKRW 1772 · CNYKRW 193.64
//     — 공급원이 주지 않은 통화를 `?? 0.92`·`?? 151`·`?? 0.79`·`?? 7.23`
//       상수로 지어내고 **live** 라고 적었다. mock 보다 나쁘다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('module');
const root = resolve(import.meta.dirname, '..');

// `node --test` 는 파일마다 별도 프로세스라 여기서 Module 을 건드려도 번지지 않는다.
const STUBS = new Map();
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (STUBS.has(req)) return req;
  if (req.startsWith('@/')) req = join(root, 'src', req.slice(2));
  return origResolve.call(this, req, parent, ...rest);
};
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (STUBS.has(req)) return STUBS.get(req);
  return origLoad.call(this, req, parent, isMain);
};
for (const ext of ['.ts', '.tsx']) {
  Module._extensions[ext] = function (mod, filename) {
    const out = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
      fileName: filename,
    }).outputText;
    mod._compile(out, filename);
  };
}
STUBS.set('next/server', {
  NextResponse: { json: (body, init) => ({ __json: body, status: init?.status ?? 200 }) },
});

const ROUTE = 'src/app/api/fx/route.ts';
const { GET } = require(resolve(root, ROUTE));
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');
const code = stripComments(readFileSync(resolve(root, ROUTE), 'utf8'));

const ok = (rates) => async () => ({ ok: true, json: async () => ({ rates }) });
const call = async (fetchImpl) => { globalThis.fetch = fetchImpl; return GET(); };

/** 환율을 한 줄도 쓸 수 없게 만드는 공급원 응답들 */
const UNREADABLE = [
  ['두 공급원 throw', async () => { throw new Error('offline'); }],
  ['HTTP 500', async () => ({ ok: false, status: 500, json: async () => ({}) })],
  ['본문에 rates 없음', ok(undefined)],
  ['rates 가 배열', ok([])],
  ['KRW 범위 밖 99999', ok({ KRW: 99999 })],
  ['KRW 범위 밖 10', ok({ KRW: 10 })],
  ['KRW 가 "abc"', ok({ KRW: 'abc' })],
  ['KRW 가 true', ok({ KRW: true })],
  ['KRW 가 0', ok({ KRW: 0 })],
];

test('환율을 못 읽으면 ok:false · rates:null — 1375 를 담지 않는다', async () => {
  for (const [name, f] of UNREADABLE) {
    const res = await call(f);
    const b = res.__json;
    assert.equal(b.ok, false, name);
    assert.equal(b.rates, null, name);
    assert.equal(b.status, 'unavailable', name);
    assert.equal(b.source, null, name);
    assert.match(b.message, /읽지 못했습니다/, name);
    assert.ok(!JSON.stringify(b).includes('1375,'), `${name} — 응답에 1375 가 들어갔다`);
  }
});

test('소스 어디에도 폴백 환율 상수가 없다', () => {
  for (const n of ['1375', '1500', '1740', '0.92', '151', '0.79', '7.23']) {
    assert.ok(!new RegExp(`(^|[^.\\d])${n.replace('.', '\\.')}([^.\\d]|$)`).test(code.replace(/1375원/g, '')),
      `폴백 상수 ${n} 이 남아 있다 — 공급원이 안 준 값을 지어낸다`);
  }
  assert.ok(!/FALLBACK/.test(code), 'FALLBACK 상수가 남아 있다');
});

test('공급원이 안 준 교차통화는 지어내지 않고 unavailable 에 적는다', async () => {
  const res = await call(ok({ KRW: 1400 }));
  const b = res.__json;
  assert.equal(b.ok, true);
  assert.equal(b.status, 'live');
  assert.deepEqual(b.rates, { USDKRW: 1400 }, '안 준 통화를 상수로 채웠다');
  assert.deepEqual(b.unavailable.sort(), ['CNYKRW', 'EURKRW', 'GBPKRW', 'JPYKRW']);
  assert.match(b.message, /0 이라는 뜻이 아닙니다/);
});

test('교차통화가 0·음수·문자면 그 통화만 빼고 나머지는 낸다', async () => {
  const res = await call(ok({ KRW: 1400, EUR: 0, JPY: -1, GBP: 'x', CNY: 7 }));
  const b = res.__json;
  assert.equal(b.rates.USDKRW, 1400);
  assert.equal(b.rates.CNYKRW, 200);
  assert.deepEqual(b.unavailable.sort(), ['EURKRW', 'GBPKRW', 'JPYKRW']);
});

test('전 통화를 받으면 그대로 환산한다 (기존 수식 유지)', async () => {
  const res = await call(ok({ KRW: 1400, EUR: 0.9, JPY: 150, GBP: 0.8, CNY: 7.2 }));
  const b = res.__json;
  assert.equal(b.ok, true);
  assert.deepEqual(b.rates, {
    USDKRW: 1400, EURKRW: 1556, JPYKRW: 9.33, GBPKRW: 1750, CNYKRW: 194.44,
  });
  assert.deepEqual(b.unavailable, []);
  assert.equal(b.message, undefined, '정상인데 사유를 적었다');
});

test('1차가 실패하면 2차로 넘어간다 (failover 유지)', async () => {
  let n = 0;
  const res = await call(async () => {
    n += 1;
    if (n === 1) throw new Error('first down');
    return { ok: true, json: async () => ({ rates: { KRW: 1410 } }) };
  });
  assert.equal(n, 2, '2차를 부르지 않았다');
  assert.equal(res.__json.ok, true);
  assert.equal(res.__json.source, 'open-er-api');
  assert.equal(res.__json.rates.USDKRW, 1410);
});

test('실패 응답도 HTTP 200 이다 — api() 가 null 로 접지 않게', () => {
  // `src/lib/api.ts` 의 `api()` 는 `!r.ok` 면 null 을 돌려준다. 502 로 답하면
  // 호출자가 "응답을 못 받았다"와 "환율을 못 읽었다"를 구분할 수 없다.
  // 형제 `/api/fx/usd` 도 200 + ok:false 로 답한다.
  const sibling = readFileSync(resolve(root, 'src/app/api/fx/usd/route.ts'), 'utf8');
  assert.ok(/ok: false, fx: null/.test(sibling), '형제 라우트의 실패 모양이 바뀌었다');
  assert.ok(!/status:\s*5\d\d/.test(code), '실패에 5xx 를 쓰고 있다');
});

test('기존 소비자의 계약이 깨지지 않는다', () => {
  // `AutoTradeEngine.tsx` 는 `fxd?.rates?.USDKRW && > 500` 로 읽는다.
  // `rates: null` 이면 그 조건이 거짓이 되어 **자기 기본값을 쓴다** —
  // 동작은 그대로이고, 달라지는 것은 서버가 거짓을 말하지 않는 것이다.
  const consumer = readFileSync(resolve(root, 'src/components/AutoTradeEngine.tsx'), 'utf8');
  assert.ok(/fxd\?\.rates\?\.USDKRW/.test(consumer), '소비자가 읽는 자리가 바뀌었다');
});
