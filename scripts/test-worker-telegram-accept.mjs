// 워커가 「보냈다」를 Telegram 의 거절에도 적고, 쿨다운까지 걸던 것
//
// Telegram 은 `200 {"ok":false,"description":"chat not found"}` 로 거절한다.
// 워커의 `alert()` 는 `r.ok` 만 봤기 때문에 그 응답을 성공으로 적고
// `lastSent` 쿨다운까지 걸었다 — **가지 않은 경고가 다음 5분(critical 3분)
// 동안 재시도조차 못 한다.** 파일 자신의 주석이 "이 응답만으로 실제 수신을
// 확인한 것은 아니다" 라고 적어 두고도 코드가 안 지키고 있었다.
//
// main c4c1ae1e 에서 실제로 잰 값 (fetch 를 세는 스텁 · 네트워크 0):
//
//   사례                          | 1차 반환    | 2차 시도 | 쿨다운
//   ------------------------------|-------------|----------|-------
//   200 {"ok":true}  정상         | {"ok":true} | 0        | 걸림   ← 옳다
//   200 {"ok":false} 텔레그램 거절 | {"ok":true} | 0        | 걸림⚠
//   200 {} ok 칸 없음             | {"ok":true} | 0        | 걸림⚠
//   200 {"ok":"true"} 글자 true   | {"ok":true} | 0        | 걸림⚠
//   200 본문 파싱 실패            | {"ok":true} | 0        | 걸림⚠
//   500 HTTP 실패                 | {"ok":false}| 1        | 안걸림 ← 이미 옳았다
//
// 같은 판정을 앱 쪽 `src/lib/notify/alerts.ts:rawSend` 가 이미 한다.
// 「경로가 둘인데 한쪽만 고침」을 메운다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

/** 모듈을 매번 새로 평가한다 — `lastSent` 쿨다운 Map 이 사례마다 비어야 한다 */
function freshAlert() {
  const abs = path.join(ROOT, 'worker/src/telegram.ts');
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    require, mod, mod.exports, abs, path.dirname(abs));
  return mod.exports.alert;
}

/** fetch 를 세는 스텁으로 바꾼다 — 실제 Telegram 으로 나가지 않는다 */
async function withStub(httpOk, body, fn) {
  const real = global.fetch;
  const calls = [];
  global.fetch = async () => {
    calls.push(1);
    return { ok: httpOk, status: httpOk ? 200 : 500, json: async () => body };
  };
  try { return await fn(calls); } finally { global.fetch = real; }
}

function creds() {
  process.env.TELEGRAM_SYSTEM_BOT_TOKEN = 'dummy';
  process.env.TELEGRAM_SYSTEM_CHAT_ID = '-100';
  process.env.TELEGRAM_MONEY_BOT_TOKEN = 'dummy';
  process.env.TELEGRAM_MONEY_CHAT_ID = '-200';
}

const SEND = ['system', 'warning', '테스트 경고', { a: 1 }, 'dedup-key'];

// ── 접수하지 않은 응답은 성공도 쿨다운도 아니다 ────────────────
for (const [label, body] of [
  ['{"ok":false} (거절)', { ok: false, description: 'chat not found' }],
  ['{} (ok 칸 없음)', {}],
  ['{"ok":"true"} (글자)', { ok: 'true' }],
  ['{"ok":1} (수 1)', { ok: 1 }],
  ['본문 파싱 실패', null],
]) {
  test(`200 이어도 ${label} 는 보냈다고 적지 않는다`, async () => {
    creds();
    const alert = freshAlert();
    await withStub(true, body, async () => {
      const r = await alert(...SEND);
      assert.equal(r.ok, false, '접수 안 된 것을 ok:true 로 적으면 안 된다');
    });
  });

  test(`200 이어도 ${label} 는 쿨다운을 남기지 않는다 (재시도가 막히면 안 된다)`, async () => {
    creds();
    const alert = freshAlert();
    await withStub(true, body, async (calls) => {
      await alert(...SEND);
      const before = calls.length;
      const r2 = await alert(...SEND);          // 같은 dedup 키로 즉시 재시도
      assert.notEqual(r2.throttled, true, '쿨다운이 걸리면 안 된다');
      assert.equal(calls.length - before, 1, '두 번째도 실제로 보내야 한다');
    });
  });
}

// ── 정상 접수는 그대로 (기존 동작) ──────────────────────────
test('200 {"ok":true} 는 보냈다고 적고 쿨다운을 건다 (기존 동작)', async () => {
  creds();
  const alert = freshAlert();
  await withStub(true, { ok: true, result: { message_id: 7 } }, async (calls) => {
    const r1 = await alert(...SEND);
    assert.equal(r1.ok, true);
    assert.equal(calls.length, 1);
    const r2 = await alert(...SEND);
    assert.equal(r2.throttled, true, '정상 발송 뒤에는 쿨다운이 걸려야 한다');
    assert.equal(calls.length, 1, '쿨다운 중에는 보내지 않는다');
  });
});

test('HTTP 실패는 전과 같이 실패이고 쿨다운도 없다 (기존 동작)', async () => {
  creds();
  const alert = freshAlert();
  await withStub(false, { ok: false }, async (calls) => {
    const r1 = await alert(...SEND);
    assert.equal(r1.ok, false);
    const r2 = await alert(...SEND);
    assert.notEqual(r2.throttled, true);
    assert.equal(calls.length, 2, 'HTTP 실패는 다시 시도한다');
  });
});

test('자격이 없으면 보내지 않고 실패로 적는다 (기존 동작)', async () => {
  for (const k of ['TELEGRAM_SYSTEM_BOT_TOKEN','TELEGRAM_SYSTEM_CHAT_ID','TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID']) delete process.env[k];
  const alert = freshAlert();
  await withStub(true, { ok: true }, async (calls) => {
    const r = await alert(...SEND);
    assert.equal(r.ok, false);
    assert.equal(calls.length, 0, '자격이 없으면 fetch 자체를 하지 않는다');
  });
});

test('info 는 전과 같이 실시간 발송하지 않는다 (기존 동작)', async () => {
  creds();
  const alert = freshAlert();
  await withStub(true, { ok: true }, async (calls) => {
    const r = await alert('system', 'info', '안내', {}, 'k2');
    assert.equal(r.ok, true);
    assert.equal(calls.length, 0);
  });
});

test('명시적 ok:true 를 요구한다 — truthy 검사로 되돌아가지 않는다', () => {
  // 앱 쪽(`src/lib/notify/alerts.ts:rawSend`)은 #1123 이 같은 판정을 넣는다.
  // 그 PR 과 순서가 엮이지 않도록 여기서는 **이 파일만** 본다.
  const w = fs.readFileSync(path.join(ROOT, 'worker/src/telegram.ts'), 'utf8');
  assert.match(w, /\?\.ok === true/, '명시적 ok:true 를 요구해야 한다');
  assert.doesNotMatch(w, /return \{ ok: r\.ok \}/, 'HTTP 상태만으로 성공을 적지 않는다');
});
