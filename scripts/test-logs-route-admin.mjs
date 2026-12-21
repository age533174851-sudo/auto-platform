// scripts/test-logs-route-admin.mjs
//
// `/api/logs`는 **관리자만** 읽는다.
//
// 왜 시험이 필요한가
// ──────────────────
// 이 라우트의 머리글에는 처음부터 "관리자/디버깅용"이라고 적혀 있었지만
// 확인하는 코드가 없었다. 글로 적은 용도는 관문이 아니다 — 시험으로
// 묶어 두지 않으면 다음 사람이 관문을 지워도 아무것도 빨개지지 않는다.
//
// **행동으로 확인한다.** 소스에 `requireAdmin`이라는 글자가 있는지만 보면
// `if (false)`로 죽여도 통과한다(이 저장소에서 실제로 겪은 고장이다).
// 그래서 라우트를 실제로 호출해 ①막히는지 ②막히면 내용이 안 나가는지
// ③관리자에게는 나오는지 셋을 전부 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = process.cwd();

/** 관리자 토큰 하나만 통과시키는 가짜 Supabase */
const ADMIN_TOKEN = 'token-of-an-admin';
const ADMIN_ID = '11111111-2222-3333-4444-555555555555';
function fakeSupabase(role) {
  return {
    auth: {
      async getUser(token) {
        return token === ADMIN_TOKEN
          ? { data: { user: { id: ADMIN_ID } }, error: null }
          : { data: null, error: { message: 'invalid token' } };
      },
    },
    from() {
      const q = {
        select: () => q,
        eq: () => q,
        async single() { return { data: role == null ? null : { role }, error: null }; },
      };
      return q;
    },
  };
}

/** `@/lib/supabase/server`만 가짜로 바꿔 끼운 로더 */
function makeLoader(sb) {
  const cache = new Map();
  cache.set(path.join(ROOT, 'src/lib/supabase/server.ts'), {
    getSupabaseAdmin: () => sb,
  });
  function load(file) {
    const abs = path.resolve(file);
    if (cache.has(abs)) return cache.get(abs);
    const js = ts.transpileModule(readFileSync(abs, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const mod = { exports: {} };
    cache.set(abs, mod.exports);
    const req = (spec) => {
      if (spec.startsWith('@/')) return load(path.join(ROOT, 'src', spec.slice(2) + '.ts'));
      if (spec.startsWith('.')) {
        const base = path.resolve(path.dirname(abs), spec);
        for (const c of [base + '.ts', base + '.tsx', path.join(base, 'index.ts')]) {
          try { readFileSync(c); return load(c); } catch { /* 다음 후보 */ }
        }
      }
      return require(spec);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
      req, mod, mod.exports, abs, path.dirname(abs));
    cache.set(abs, mod.exports);
    return mod.exports;
  }
  return load;
}

/** 운영 코드가 실제로 적는 모양 그대로 버퍼를 채운다 */
function seed(log) {
  log.info('webhook', '주문 실행',
    { symbol: 'BTCUSDT', side: 'BUY', mode: 'LIVE_SMALL',
      clientOrderId: 'traigo-7f3c9a21', status: 'FILLED' });
  log.fatal('webhook', '실전 주문 처리 실패: insufficient margin',
    { symbol: 'ETHUSDT', connectionId: '3f2a8c10-9b4d-4e55-a1f7-6c2e0d81b934', mode: 'LIVE_SMALL' });
  log.fatal('telegram', '전량청산 완료',
    { connectionId: '3f2a8c10-9b4d-4e55-a1f7-6c2e0d81b934', detail: 'BTCUSDT 0.013 청산' });
}

function setup(role) {
  const load = makeLoader(fakeSupabase(role));
  const { log, clearLogs } = load('src/lib/log/logger.ts');
  const route = load('src/app/api/logs/route.ts');
  clearLogs();
  seed(log);
  return route;
}

const call = (route, auth) => route.GET(new Request('http://x/api/logs?limit=300',
  auth ? { headers: { authorization: auth } } : undefined));

test('인증 헤더가 없으면 403 이고 로그가 한 줄도 나가지 않는다', async () => {
  const res = await call(setup('admin'), null);
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.code, 'FORBIDDEN');
  assert.equal(body.logs, undefined);
  assert.equal(body.count, undefined);
  assert.equal(body.counts, undefined);
  // 응답 본문 어디에도 연결 id·주문 번호가 없어야 한다
  const raw = JSON.stringify(body);
  assert.doesNotMatch(raw, /3f2a8c10/);
  assert.doesNotMatch(raw, /traigo-7f3c9a21/);
  assert.doesNotMatch(raw, /BTCUSDT/);
});

test('Bearer 가 아닌 헤더도 403', async () => {
  for (const h of ['', 'Basic abc', 'token-of-an-admin', 'bearer token-of-an-admin']) {
    const res = await call(setup('admin'), h);
    assert.equal(res.status, 403, `헤더 ${JSON.stringify(h)} 가 통과했다`);
  }
});

test('위조·만료 토큰은 403', async () => {
  const res = await call(setup('admin'), 'Bearer forged-token');
  assert.equal(res.status, 403);
  assert.doesNotMatch(JSON.stringify(await res.json()), /3f2a8c10/);
});

test('관리자가 아닌 역할은 403 — 역할은 DB 에서만 온다', async () => {
  for (const role of ['user', 'vip', 'lifetime', 'founder', null]) {
    const res = await call(setup(role), `Bearer ${ADMIN_TOKEN}`);
    assert.equal(res.status, 403, `역할 ${role} 이 통과했다`);
  }
});

test('관리자 역할 셋은 통과하고 로그를 받는다 — 과도 차단도 아니다', async () => {
  for (const role of ['admin', 'developer', 'super_admin']) {
    const res = await call(setup(role), `Bearer ${ADMIN_TOKEN}`);
    assert.equal(res.status, 200, `역할 ${role} 이 막혔다`);
    const body = await res.json();
    assert.equal(body.count, 3);
    assert.equal(body.counts.fatal, 2);
    assert.equal(body.counts.info, 1);
    assert.match(JSON.stringify(body.logs), /3f2a8c10/);
  }
});

test('관문이 버퍼 읽기보다 먼저 있다 — 주석을 걷어내고 본다', () => {
  const src = readFileSync(path.join(ROOT, 'src/app/api/logs/route.ts'), 'utf8')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  const gate = src.indexOf('requireAdmin(');
  const read = src.indexOf('getRecentLogs(');
  assert.ok(gate > 0, 'requireDamin 호출이 없다'.replace('Damin', 'Admin'));
  assert.ok(read > 0, 'getRecentLogs 호출이 없다');
  assert.ok(gate < read, '관문이 버퍼 읽기보다 뒤에 있다');
  // 관문 결과를 실제로 반환하는지 (판정만 하고 버리면 안 된다)
  assert.match(src, /guard instanceof Response\)\s*return guard/);
});
