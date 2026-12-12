// `/api/portfolio/sub-accounts` POST 가 서브계좌 개수를 **못 셌을 때도**
// 하나 더 만들던 자리.
//
// 이 표의 값은 주문을 실제로 막는다(체크리스트 SUBACCOUNT_LIMIT). 그래서
// 몇 개인지 모르는 상태에서 하나 더 만들면 그 한도가 무르게 바뀐다.
//
// `count: 'exact', head: true` 는 개수를 **응답 헤더**로 받는다. 프록시가
// 그 헤더를 지우면 `error` 없이 `count: null` 이 온다. 옛 식
// `(count ?? 0) >= MAX_ACCOUNTS` 는 그것을 **0 으로 읽어 통과**시켰다.
//
// main b1032e91 에서 이 라우트를 직접 불러 잰 값:
//   count=3         → 200 ok=true  · insert 1   (정상)
//   count=20        → 400 too_many · insert 0   (세어지면 막는다 — 대조군)
//   count=null      → 200 ok=true  · **insert 1**
//   count=undefined → 200 ok=true  · **insert 1**
//   count='abc'     → 200 ok=true  · **insert 1**
//
// 같은 저장소의 선례: `/api/paper/account` 는 열린 포지션 수를 못 세면
// 503 으로 멈추고 "0건이라는 뜻이 아닙니다" 를 적는다. 여기도 같은 모양이다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('module');
const root = resolve(import.meta.dirname, '..');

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
    mod._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
      fileName: filename,
    }).outputText, filename);
  };
}
STUBS.set('next/server', {
  NextResponse: { json: (body, init) => ({ __json: body, status: init?.status ?? 200 }) },
});

let inserted = 0;
let sb = null;
STUBS.set('@/lib/supabase/admin', {
  resolveUserId: async () => 'u-test',
  getSupabaseAdmin: () => sb,
});

const ROUTE = 'src/app/api/portfolio/sub-accounts/route.ts';
const { POST } = require(resolve(root, ROUTE));
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');
const code = stripComments(readFileSync(resolve(root, ROUTE), 'utf8'));

/** 개수 조회가 이렇게 답했을 때 */
function withCount(countResult) {
  inserted = 0;
  const q = {
    eq: () => q, order: () => q,
    then: (res, rej) => Promise.resolve(countResult).then(res, rej),
  };
  sb = {
    from: () => ({
      select: () => q,
      insert: () => { inserted += 1; return {
        select: () => ({ single: async () => ({ data: { id: 'new', name: '성장', sort_order: 1 }, error: null }) }),
      }; },
    }),
  };
}

const BODY = { name: '성장', allocatedUsd: 600, markets: ['SPOT'], sortOrder: 1 };
const req = (body = BODY) => ({
  headers: { get: (k) => (k === 'authorization' ? 'Bearer t' : null) },
  json: async () => body,
  nextUrl: { searchParams: new URLSearchParams('') },
  url: 'http://x/api/portfolio/sub-accounts',
});

/** 개수를 읽지 못한 모양들 */
const UNREADABLE = [null, undefined, 'abc', '3', true, {}, [], NaN];

test('개수를 못 세면 만들지 않는다 — 503 account_count_unreadable', async () => {
  for (const c of UNREADABLE) {
    withCount({ count: c, error: null });
    const res = await POST(req());
    assert.equal(res.status, 503, `count=${JSON.stringify(c)}`);
    assert.equal(res.__json.ok, false, `count=${JSON.stringify(c)} — ok 가 참이다`);
    assert.equal(res.__json.error, 'account_count_unreadable', `count=${JSON.stringify(c)}`);
    assert.match(res.__json.message, /0개라는 뜻이 아닙니다/);
    assert.equal(inserted, 0, `count=${JSON.stringify(c)} 인데 insert 를 불렀다`);
  }
});

for (const count of [-1, 0.5]) {
  test(`개수 ${count} — 음수·분수는 개수가 아니므로 만들지 않는다`, async () => {
    withCount({ count, error: null });
    const res = await POST(req());
    assert.equal(res.status, 503);
    assert.equal(res.__json.ok, false);
    assert.equal(res.__json.error, 'account_count_unreadable');
    assert.match(res.__json.message, /0개라는 뜻이 아닙니다/);
    assert.equal(inserted, 0, '유한한 수여도 유효한 개수가 아니면 insert를 부르지 않는다');
  });
}

test('전제: 옛 식 `(count ?? 0) >= 20` 은 그 값들을 전부 통과시킨다', () => {
  for (const c of [null, undefined]) {
    assert.equal((c ?? 0) >= 20, false, `count=${JSON.stringify(c)}`);
  }
  // 문자·boolean·객체는 `??` 를 지나 그대로 비교되어 false 가 된다
  for (const c of ['abc', true, {}, []]) {
    assert.equal((c ?? 0) >= 20, false, `count=${JSON.stringify(c)}`);
  }
});

test('세어졌고 상한 미만이면 만든다', async () => {
  for (const c of [0, 3, 19]) {
    withCount({ count: c, error: null });
    const res = await POST(req());
    assert.equal(res.status, 200, `count=${c}`);
    assert.equal(res.__json.ok, true, `count=${c}`);
    assert.equal(inserted, 1, `count=${c}`);
  }
});

test('세어졌고 상한 이상이면 막는다 (대조군)', async () => {
  for (const c of [20, 21, 100]) {
    withCount({ count: c, error: null });
    const res = await POST(req());
    assert.equal(res.status, 400, `count=${c}`);
    assert.equal(res.__json.error, 'too_many', `count=${c}`);
    assert.equal(inserted, 0, `count=${c}`);
  }
});

test('개수 조회가 오류면 기존대로 db_error 로 둔다 (동작 안 바꿈)', async () => {
  withCount({ count: null, error: { message: 'boom' } });
  const res = await POST(req());
  assert.equal(res.status, 500);
  assert.equal(res.__json.error, 'db_error');
  assert.equal(inserted, 0);
});

test('개수 관문이 `count ?? 0` 으로 돌아가지 않는다', () => {
  assert.ok(!/count\s*\?\?\s*0/.test(code),
    '`count ?? 0` 이 남아 있다 — 못 센 것을 0 으로 읽어 한도가 열린다');
  assert.ok(/typeof count !== 'number'/.test(code), '개수 타입 관문이 없다');
  assert.ok(/Number\.isFinite\(count\)/.test(code), 'NaN 을 수로 통과시킨다');
});

test('선례와 같은 모양이다 — paper/account 도 못 세면 멈춘다', () => {
  const sibling = readFileSync(resolve(root, 'src/app/api/paper/account/route.ts'), 'utf8');
  assert.ok(/typeof count !== 'number'/.test(sibling), '선례의 관문 모양이 바뀌었다');
  assert.ok(/0건이라는 뜻이 아닙니다/.test(sibling), '선례의 문장이 바뀌었다');
});
