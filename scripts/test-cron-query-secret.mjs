// `/api/cron/*` 다섯 라우트가 URL 쿼리 `?secret=` 로 크론 인증을 통과시키던 자리.
//
// #509 는 `cron/reconcile` 에서 같은 폴백을 지웠다(#517 · 통합 시험
// `reconcileCronAuthIntegration.test.ts`). 쿼리 문자열은 프록시·접근 로그·
// 브라우저 기록·공유 링크에 남는다 — 헤더보다 비밀이 새기 쉽다.
// **그 수정이 형제 라우트 다섯 개에는 오지 않았다:**
//
//   news-sync · calendar-sync · ai-enrichment · ai-scoring · cleanup
//
// cleanup 은 행을 지우고, ai-* 는 유료 API 를 부르고, news/calendar 는
// 외부 공급원 한도를 쓴다.
//
// 호출자는 전부 헤더다 — Vercel 크론(`Authorization: Bearer CRON_SECRET`),
// `news-pipeline.yml`(`-H "Authorization: Bearer ..."`), 화면의 수동 동기화
// 버튼(POST · 로그인 토큰). 쿼리로 부르는 호출자는 저장소에 없다.
//
// 이 시험은 **실제 GET 핸들러**를 불러서 본다. DB(getSupabaseAdmin)와
// 바깥 요청(fetch)은 가짜로 바꿔 몇 번 불렸는지만 센다 — 인증에 실패한
// 요청은 둘 다 0 이어야 한다.
//
// 범위 밖 (승인 사항으로 남김 — `check-cron-auth-contract.mjs` 가 값으로 적어 둠):
// CRON_SECRET 이 비어 있으면 열리는 FAIL_OPEN 동작은 여기서 바꾸지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('module');
const root = resolve(import.meta.dirname, '..');

const SECRET = 'fake-cron-secret-for-tests-only-0123456789';
const counters = { admin: 0, fetch: 0 };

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
STUBS.set('@/lib/supabase/server', {
  getSupabaseAdmin: () => { counters.admin++; return null; },
  resolveUserId: async () => null,
});

globalThis.fetch = async () => { counters.fetch++; throw new Error('offline test — no network'); };

const ROUTES = ['news-sync', 'calendar-sync', 'ai-enrichment', 'ai-scoring', 'cleanup'];

function request(route, { authorization = null, querySecret = null } = {}) {
  const url = new URL(`https://example.test/api/cron/${route}`);
  if (querySecret != null) url.searchParams.set('secret', querySecret);
  return {
    nextUrl: url,
    url: url.toString(),
    headers: {
      get(name) {
        return name.toLowerCase() === 'authorization' ? authorization : null;
      },
    },
  };
}

async function hit(route, opts) {
  const old = process.env.CRON_SECRET;
  process.env.CRON_SECRET = SECRET;
  counters.admin = 0; counters.fetch = 0;
  try {
    const { GET } = require(resolve(root, `src/app/api/cron/${route}/route.ts`));
    const res = await GET(request(route, opts));
    return { status: res.status, body: res.__json, admin: counters.admin, fetch: counters.fetch };
  } finally {
    if (old === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = old;
  }
}

const REJECT = [
  ['쿼리 secret 만', { querySecret: SECRET }],
  ['빈 Authorization + 올바른 쿼리', { authorization: '', querySecret: SECRET }],
  ['틀린 Bearer + 올바른 쿼리', { authorization: 'Bearer wrong', querySecret: SECRET }],
  ['아무것도 없음', {}],
];

for (const route of ROUTES) {
  for (const [label, opts] of REJECT) {
    test(`${route}: ${label} → 401 · DB·외부 요청 0건`, async () => {
      const got = await hit(route, opts);
      assert.equal(got.status, 401, `${route} 가 ${label} 요청을 인증으로 받았다`);
      assert.equal(got.admin, 0, '인증 전에 DB 경계에 닿았다');
      assert.equal(got.fetch, 0, '인증 전에 바깥으로 요청을 보냈다');
      assert.ok(!JSON.stringify(got.body ?? {}).includes(SECRET), '응답에 비밀이 실렸다');
    });
  }

  test(`${route}: 올바른 Bearer 는 여전히 인증을 통과한다`, async () => {
    const got = await hit(route, { authorization: `Bearer ${SECRET}`, querySecret: 'wrong' });
    assert.notEqual(got.status, 401, `${route} 가 올바른 헤더를 거절했다`);
    assert.ok(!JSON.stringify(got.body ?? {}).includes(SECRET), '응답에 비밀이 실렸다');
  });
}

test('cron 라우트 어디에도 쿼리 secret 을 읽는 자리가 없다', () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');
  for (const route of [...ROUTES, 'reconcile']) {
    const code = strip(readFileSync(resolve(root, `src/app/api/cron/${route}/route.ts`), 'utf8'));
    assert.ok(!/searchParams\.get\(\s*['"]secret['"]\s*\)/.test(code),
      `${route}: searchParams.get('secret') 가 남아 있다`);
  }
});
