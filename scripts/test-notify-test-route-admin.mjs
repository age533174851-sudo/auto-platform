// scripts/test-notify-test-route-admin.mjs
//
// `/api/notify/test`는 **관리자만** 부를 수 있다.
//
// 왜 시험이 필요한가
// ──────────────────
// 이 라우트는 GET 한 번마다 운영 텔레그램 방(`TELEGRAM_CHAT_ID`)으로
// **실제 메시지를 보낸다.** 그런데 확인하는 코드가 없었다 — 주소만 알면
// 누구든, 링크 미리보기·크롤러까지도 운영자 휴대폰을 울리고 봇의 전송
// 한도를 태울 수 있었다. 그 봇은 진입·청산·손절 알림과 [전량청산] 버튼을
// 보내는 **같은 봇**이다. 한도가 막히면 정작 필요한 알림이 늦는다.
//
// **행동으로 확인한다.** 라우트를 실제로 호출하고, 바깥으로 나간 텔레그램
// 요청 수를 `fetch`를 가로채 센다. 글자(`requireAdmin`)만 보면 `if (false)`로
// 죽여도 통과한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = process.cwd();

const ADMIN_TOKEN = 'token-of-an-admin';
const ADMIN_ID = '11111111-2222-3333-4444-555555555555';
// 가짜 값이다. 실제 비밀이 아니다.
const FAKE_BOT = 'fake-bot-token-for-offline-test';
const FAKE_CHAT = 'fake-chat-id';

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

/** 텔레그램으로 나간 요청을 센다. 바깥 네트워크에는 아무것도 나가지 않는다 */
async function withTelegram(fn) {
  const sent = [];
  const realFetch = globalThis.fetch;
  const saved = { t: process.env.TELEGRAM_BOT_TOKEN, c: process.env.TELEGRAM_CHAT_ID };
  process.env.TELEGRAM_BOT_TOKEN = FAKE_BOT;
  process.env.TELEGRAM_CHAT_ID = FAKE_CHAT;
  globalThis.fetch = async (url) => {
    sent.push(String(url));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    return await fn(sent);
  } finally {
    globalThis.fetch = realFetch;
    if (saved.t === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = saved.t;
    if (saved.c === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = saved.c;
  }
}

function route(role) {
  return makeLoader(fakeSupabase(role))('src/app/api/notify/test/route.ts');
}

const call = (r, auth) => r.GET(new Request('http://x/api/notify/test',
  auth != null ? { headers: { authorization: auth } } : undefined));

test('인증 헤더가 없으면 403 이고 텔레그램으로 한 건도 나가지 않는다', async () => {
  await withTelegram(async (sent) => {
    const res = await call(route('admin'), null);
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, 'FORBIDDEN');
    assert.equal(sent.length, 0, '인증 없이 텔레그램 전송이 나갔다');
    // 설정 여부도 알려 주지 않는다
    assert.equal(body.configured, undefined);
    assert.equal(body.hasToken, undefined);
    assert.equal(body.hasChat, undefined);
  });
});

test('Bearer 가 아니거나 위조된 토큰은 403, 전송 0건', async () => {
  await withTelegram(async (sent) => {
    for (const h of ['', 'Basic abc', ADMIN_TOKEN, `bearer ${ADMIN_TOKEN}`, 'Bearer forged-token']) {
      const res = await call(route('admin'), h);
      assert.equal(res.status, 403, `헤더 ${JSON.stringify(h)} 가 통과했다`);
    }
    assert.equal(sent.length, 0);
  });
});

test('관리자가 아닌 역할은 403 — 역할은 DB 에서만 온다', async () => {
  await withTelegram(async (sent) => {
    for (const role of ['user', 'vip', 'lifetime', 'founder', null]) {
      const res = await call(route(role), `Bearer ${ADMIN_TOKEN}`);
      assert.equal(res.status, 403, `역할 ${role} 이 통과했다`);
    }
    assert.equal(sent.length, 0);
  });
});

test('관리자 역할은 통과하고 정확히 한 건 보낸다 — 과도 차단도 아니다', async () => {
  for (const role of ['admin', 'developer', 'super_admin']) {
    await withTelegram(async (sent) => {
      const res = await call(route(role), `Bearer ${ADMIN_TOKEN}`);
      assert.equal(res.status, 200, `역할 ${role} 이 막혔다`);
      const body = await res.json();
      assert.equal(body.configured, true);
      assert.equal(body.sent, true);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /api\.telegram\.org/);
      // 응답에 봇 토큰이 실리지 않는다
      assert.doesNotMatch(JSON.stringify(body), new RegExp(FAKE_BOT));
    });
  }
});

test('관문이 전송보다 먼저 있다 — 주석을 걷어내고 본다', () => {
  const src = readFileSync(path.join(ROOT, 'src/app/api/notify/test/route.ts'), 'utf8')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  const gate = src.indexOf('requireAdmin(');
  const send = src.indexOf('sendTelegram(');
  const env = src.indexOf('process.env.TELEGRAM');
  assert.ok(gate > 0, '관리자 관문 호출이 없다');
  assert.ok(send > 0, 'sendTelegram 호출이 없다');
  assert.ok(gate < send, '관문이 전송보다 뒤에 있다');
  assert.ok(env < 0 || gate < env, '관문이 설정 조회보다 뒤에 있다');
  assert.match(src, /guard instanceof Response\)\s*return guard/);
});
