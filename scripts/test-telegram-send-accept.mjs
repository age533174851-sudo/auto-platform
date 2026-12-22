// Telegram 이 거절한 발송을 「전송 성공」으로 적던 것 — sendTelegram
//
// `src/lib/notify/telegram.ts:sendTelegram` 은 HTTP 2xx 만으로 성공을 적었다.
// Telegram Bot API 는 **거절도 200 으로 돌려주고** 본문에 사유를 적는다:
//
//   200 {"ok":false,"description":"chat not found"}
//   200 {"ok":false,"description":"bot was blocked by the user"}
//
// 제품 호출부 5곳 중 하나가 「텔레그램 연결 테스트」(`/api/notify/test:19`) 라서,
// 메시지가 한 건도 닿지 않는데 화면에 **「✅ 텔레그램 전송 성공 — 폰을 확인하세요」**
// 가 뜬다. 나머지 넷은 웹훅 진입 카드·웹훅 오류·FATAL 로그·`sendTelegramAlert` 다.
//
// main c4c1ae1e 에서 실제로 잰 값 (7건 중 5건이 거짓 초록):
//
//   사례                       | sendTelegram 반환 | 연결테스트 화면 문구
//   ---------------------------|-------------------|---------------------------
//   200 {"ok":true}  정상       | {"ok":true}       | ✅ 전송 성공  ← 옳다
//   200 {"ok":false} 대화방 없음 | {"ok":true}       | ✅ 전송 성공 ⚠
//   200 {"ok":false} 봇 차단됨   | {"ok":true}       | ✅ 전송 성공 ⚠
//   200 {} ok 칸 없음           | {"ok":true}       | ✅ 전송 성공 ⚠
//   200 {"ok":"true"} 글자 true | {"ok":true}       | ✅ 전송 성공 ⚠
//   200 본문 파싱 실패           | {"ok":true}       | ✅ 전송 성공 ⚠
//   400 HTTP 실패               | {"ok":false,…}    | ⚠️ 전송 실패  ← 이미 옳았다
//
// 접수 판정은 같은 저장소의 `notify/alerts.ts:rawSend` 가 쓰는 것과 **같은 모양**
// (`body?.ok !== true`) 을 쓴다 — 판정을 또 한 벌 만들지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function load(abs, cache = new Map()) {
  if (cache.has(abs)) return cache.get(abs).exports;
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  cache.set(abs, mod);
  const req = (spec) => {
    if (!spec.startsWith('@/') && !spec.startsWith('.')) return require(spec);
    const base = spec.startsWith('@/')
      ? path.join(ROOT, 'src', spec.slice(2))
      : path.resolve(path.dirname(abs), spec);
    for (const ext of ['', '.ts', '.tsx', '/index.ts']) {
      const c = base + ext;
      if (cache.has(c)) return cache.get(c).exports;
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return load(c, cache);
    }
    throw new Error('cannot resolve ' + spec);
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    req, mod, mod.exports, abs, path.dirname(abs));
  return mod.exports;
}

const { sendTelegram } = load(path.join(ROOT, 'src/lib/notify/telegram.ts'));

/** 거래소 대신 Telegram 응답을 흉내 낸다. body 가 '__THROW__' 면 본문 파싱이 실패한다. */
function stubFetch(status, body) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        if (body === '__THROW__') throw new Error('invalid json');
        return body;
      },
    };
  };
  return calls;
}

/** /api/notify/test/route.ts:19 가 적는 문구 그대로 */
const screen = (r) => (r.ok ? '✅ 텔레그램 전송 성공 — 폰을 확인하세요' : `⚠️ 전송 실패: ${r.error}`);

function withEnv(fn) {
  const t = process.env.TELEGRAM_BOT_TOKEN, c = process.env.TELEGRAM_CHAT_ID, f = global.fetch;
  process.env.TELEGRAM_BOT_TOKEN = 'T';
  process.env.TELEGRAM_CHAT_ID = 'C';
  return (async () => { try { return await fn(); } finally {
    if (t === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = t;
    if (c === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = c;
    global.fetch = f;
  } })();
}

test('200 + {"ok":true} 는 접수된 것이다', () => withEnv(async () => {
  stubFetch(200, { ok: true, result: { message_id: 1 } });
  const r = await sendTelegram('테스트');
  assert.equal(r.ok, true);
  assert.equal(r.error, undefined);
  assert.equal(screen(r), '✅ 텔레그램 전송 성공 — 폰을 확인하세요');
}));

test('200 + {"ok":false} 대화방 없음 은 전송 성공이 아니다', () => withEnv(async () => {
  stubFetch(200, { ok: false, description: 'chat not found' });
  const r = await sendTelegram('테스트');
  assert.equal(r.ok, false, '200 이어도 Telegram 이 거절하면 실패다');
  assert.equal(r.error, 'chat not found', '거절 사유를 그대로 올린다');
  assert.match(screen(r), /전송 실패/);
}));

test('200 + {"ok":false} 봇 차단됨 도 전송 성공이 아니다', () => withEnv(async () => {
  stubFetch(200, { ok: false, description: 'bot was blocked by the user' });
  const r = await sendTelegram('테스트');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'bot was blocked by the user');
}));

test('ok 칸이 아예 없는 본문은 접수로 세지 않는다', () => withEnv(async () => {
  stubFetch(200, {});
  const r = await sendTelegram('테스트');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'telegram_unconfirmed', '사유가 없으면 「확인 못 했다」로 적는다');
}));

test('글자 "true" 는 boolean true 가 아니다', () => withEnv(async () => {
  stubFetch(200, { ok: 'true' });
  const r = await sendTelegram('테스트');
  assert.equal(r.ok, false, 'ok === true 로만 접수를 센다');
}));

test('본문 파싱이 실패하면 접수를 확인하지 못한 것이다', () => withEnv(async () => {
  stubFetch(200, '__THROW__');
  const r = await sendTelegram('테스트');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'telegram_unconfirmed');
}));

test('HTTP 실패는 전과 같이 사유를 올린다 (회귀 방지)', () => withEnv(async () => {
  stubFetch(400, { ok: false, description: 'Bad Request: message text is empty' });
  const r = await sendTelegram('');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Bad Request: message text is empty');
}));

test('HTTP 실패이고 본문도 못 읽으면 상태 코드를 적는다', () => withEnv(async () => {
  stubFetch(502, '__THROW__');
  const r = await sendTelegram('테스트');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'HTTP 502', '사유를 모르면 지어내지 않고 상태 코드를 적는다');
}));

test('토큰·대화방이 없으면 네트워크를 건드리지 않는다 (회귀 방지)', async () => {
  const t = process.env.TELEGRAM_BOT_TOKEN, f = global.fetch;
  delete process.env.TELEGRAM_BOT_TOKEN;
  try {
    const calls = stubFetch(200, { ok: true });
    const r = await sendTelegram('테스트');
    assert.equal(r.ok, false);
    assert.equal(r.error, 'no_telegram_config');
    assert.equal(calls.length, 0, '설정이 없으면 보내지 않는다');
  } finally {
    if (t === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = t;
    global.fetch = f;
  }
});

test('fetch 자체가 던지면 그 사유를 올린다 (회귀 방지)', () => withEnv(async () => {
  global.fetch = async () => { throw new Error('TimeoutError'); };
  const r = await sendTelegram('테스트');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'TimeoutError');
}));

test('접수된 호출만 Telegram sendMessage 로 간다 (경로 회귀 방지)', () => withEnv(async () => {
  const calls = stubFetch(200, { ok: true });
  await sendTelegram('테스트');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/api\.telegram\.org\/botT\/sendMessage$/);
  assert.equal(calls[0].init.method, 'POST');
}));
