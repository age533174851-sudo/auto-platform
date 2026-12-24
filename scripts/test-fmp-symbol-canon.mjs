// /api/fmp/quote 가 티커가 될 수 없는 글자를 바깥 요청에 붙이지 않는다.
//
// 이 라우트는 symbol 을 **경로 자리**(`/quote/${symbol}`)에 끼워 넣고 그 뒤에
// 계정 FMP 키를 붙인다. 그래서 `?` 하나만 섞여도 질의 시작점이 앞으로 당겨져
// 호출자가 보낸 값이 apikey 앞에 놓이고, `..` 를 섞으면 같은 호스트의 다른
// 엔드포인트를 계정 키로 호출하게 된다. 미들웨어는 /admin · /developer 만
// 막으므로 이 라우트는 공개 엔드포인트다.
//
// 앵커가 아니라 **라우트를 실제로 실행해서** 바깥 URL 을 읽는다.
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

/** 라우트를 돌리고 {status, body, urls} 를 돌려준다. key 가 false 면 키 없는 가지. */
async function call(rawQuery, { withKey = true } = {}) {
  const urls = [];
  const realFetch = globalThis.fetch;
  const realKey = process.env.FMP_API_KEY;
  if (withKey) process.env.FMP_API_KEY = KEY; else delete process.env.FMP_API_KEY;
  globalThis.fetch = async (u) => { urls.push(String(u)); return { ok: false }; };
  try {
    const res = await route.GET({ url: `https://app.example/api/fmp/quote?${rawQuery}` });
    return { status: res.status, body: res.__json, urls };
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.FMP_API_KEY;
    else process.env.FMP_API_KEY = realKey;
  }
}

// ── 거절해야 하는 것: 바깥 요청이 0건이어야 한다 ───────────────────────────
const REJECT = [
  ['symbol=.', '단일 점 경로 구간'],
  ['symbol=..', '상위 디렉터리 경로 구간'],
  ['symbol=AAPL%3Fapikey%3DSTOLEN%26x%3D', '물음표 — 질의 시작점을 앞으로 당긴다'],
  ['symbol=AAPL%2F..%2F..%2Fv3%2Fprofile%2FTSLA', '슬래시·점점 — 같은 호스트의 다른 엔드포인트'],
  ['symbol=AAPL%23frag', '우물정 — apikey 가 조각 안으로 들어간다'],
  ['symbol=AAPL%20TSLA', '공백'],
  ['symbol=AAPL%26limit%3D1', '앰퍼샌드'],
  ['symbol=%20%20', '공백만'],
  ['symbol=ABCDEFGHIJKLM', '13자 — 길이 상한 초과'],
  ['symbol=AA%0APL', '가운데 끼어든 줄바꿈'],
  ['symbol=AA%09PL', '가운데 끼어든 탭'],
  ['symbol=%ED%95%9C%EA%B8%80', '한글'],
];

for (const [q, label] of REJECT) {
  test(`거절: ${label}`, async () => {
    const r = await call(q);
    assert.equal(r.status, 400, '400 으로 거절해야 한다');
    assert.equal(r.body.ok, false);
    assert.equal(r.body.code, 'BAD_SYMBOL');
    assert.deepEqual(r.urls, [], '바깥 요청을 한 건도 보내지 않아야 한다');
  });
}

test('거절한 응답은 0원 시세를 지어내지 않는다', async () => {
  const r = await call('symbol=AAPL%3Fx%3D1');
  assert.equal(r.body.data, undefined, 'data 칸 자체가 없어야 한다');
  assert.notEqual(r.body.ok, true);
});

test('거절 응답에 키가 들어가지 않는다', async () => {
  const r = await call('symbol=AAPL%3Fapikey%3DSTOLEN');
  assert.ok(!JSON.stringify(r.body).includes(KEY), '응답 본문에 키가 없어야 한다');
});

test('키가 없는 가지에서도 모양이 틀리면 거절한다 (관문이 키 분기보다 앞이다)', async () => {
  const r = await call('symbol=AAPL%3Fx%3D1', { withKey: false });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'BAD_SYMBOL');
});

for (const symbol of ['.', '..']) {
  test(`거절: 키가 없어도 경로 구간 ${symbol}은 티커가 아니다`, async () => {
    const r = await call('symbol=' + encodeURIComponent(symbol), { withKey: false });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'BAD_SYMBOL');
    assert.deepEqual(r.urls, []);
  });
}

// ── 통과해야 하는 것: 진짜 티커는 하나도 막히지 않는다 ─────────────────────
const ACCEPT = [
  ['symbol=AAPL',  'AAPL',   '평범한 티커'],
  ['symbol=aapl',  'AAPL',   '소문자는 대문자로'],
  ['symbol=BRK.B', 'BRK.B',  '점이 들어간 티커 (크립토 정본은 이것을 거부한다)'],
  ['symbol=BRK-B', 'BRK-B',  '하이픈이 들어간 티커'],
  ['symbol=F',     'F',      '한 글자 티커'],
  ['symbol=ABCDEFGHIJKL', 'ABCDEFGHIJKL', '12자 — 상한 경계'],
  ['',             'AAPL',   'symbol 을 안 보내면 기본값'],
  ['symbol=AAPL%0A', 'AAPL', '앞뒤 공백·줄바꿈은 trim 이 떼고 통과시킨다'],
  ['symbol=%20AAPL%20', 'AAPL', '앞뒤 공백'],
];

for (const [q, want, label] of ACCEPT) {
  test(`통과: ${label} → ${want}`, async () => {
    const r = await call(q);
    assert.notEqual(r.status, 400, '진짜 티커를 막으면 안 된다');
    assert.equal(r.urls.length, 2, 'quote · profile 두 건을 보내야 한다');
    assert.equal(r.urls[0], `https://financialmodelingprep.com/api/v3/quote/${want}?apikey=${KEY}`);
    assert.equal(r.urls[1], `https://financialmodelingprep.com/api/v3/profile/${want}?apikey=${KEY}`);
  });
}

test('통과한 티커의 바깥 URL 은 고정 호스트·고정 경로만 쓴다', async () => {
  const r = await call('symbol=BRK.B');
  for (const u of r.urls) {
    const parsed = new URL(u);
    assert.equal(parsed.host, 'financialmodelingprep.com');
    assert.equal(parsed.hash, '', '조각이 생기면 apikey 가 전송되지 않는다');
    assert.deepEqual([...parsed.searchParams.keys()], ['apikey'], '질의는 apikey 하나뿐이어야 한다');
    assert.ok(!parsed.pathname.includes('..'), '경로를 거슬러 올라가면 안 된다');
  }
});

test('대문자화가 원형 접근을 막는다 — __proto__ 는 MOCK 표에 닿지 않는다', async () => {
  const r = await call('symbol=__proto__', { withKey: false });
  // __PROTO__ 는 [A-Z0-9.-] 밖의 밑줄을 가지므로 거절된다.
  assert.equal(r.status, 400);
  assert.equal(r.body.symbol, '__PROTO__');
});

// ── 소스 앵커 (주석은 빼고 본다) ───────────────────────────────────────────
test('두 fetch 자리 모두 encodeURIComponent 를 쓴다', () => {
  const src = fs.readFileSync(path.join(ROOT, ROUTE), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  const n = (code.match(/encodeURIComponent\(symbol\)/g) || []).length;
  assert.equal(n, 2, `경로 보간 두 자리 모두 인코딩해야 한다 (지금 ${n})`);
  assert.ok(!/\/quote\/\$\{symbol\}/.test(code), '날 symbol 보간이 남아 있으면 안 된다');
  assert.ok(!/\/profile\/\$\{symbol\}/.test(code), '날 symbol 보간이 남아 있으면 안 된다');
});

test('크립토용 정본을 재사용하지 않는다 — 점·하이픈을 허용해야 한다', () => {
  const src = fs.readFileSync(path.join(ROOT, ROUTE), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.ok(/US_TICKER_SHAPE\s*=\s*\/\^\[A-Z0-9\.\-\]\{1,12\}\$\//.test(code),
    '미국 티커 모양 관문이 있어야 한다');
});
