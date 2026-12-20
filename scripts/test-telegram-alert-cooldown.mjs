// scripts/test-telegram-alert-cooldown.mjs
//
// **보내지 못한 비상 알림이 3분짜리 침묵을 걸어 둔다.**
//
// `worker/src/telegram.ts` 의 쿨다운은 같은 알림을 도배하지 않으려고 있다.
// 그런데 그 표시를 **보내기 전에** 찍는다:
//
//     if (lastSent.has(key) && now - lastSent.get(key) < cd) return { throttled };
//     lastSent.set(key, now);          // ← 여기
//     ...
//     if (!token || !chat) return { ok: false };     // 못 보냄
//     const r = await fetch(...);                    // 실패할 수 있음
//     return { ok: r.ok };
//
// 그래서 **첫 발송이 실패해도 쿨다운은 걸린다.** `critical` 이면 180초다.
// 네트워크가 한 번 끊기거나 Telegram 이 5xx 를 주면, 그 뒤 3분 동안 같은
// 비상 알림은 **시도조차 하지 않고** `throttled` 로 끝난다. 쿨다운은
// "이미 **전달된** 것을 또 보내지 않는다"는 장치지, "전달 못 한 것을
// 조용히 묻는다"는 장치가 아니다.
//
// 호출부(worker/src/index.ts)의 critical 두 자리가 바로 킬스위치다:
//   :249 'Kill Switch 완료 (Worker)'
//   :258 'Kill Switch 잔여 — 거래소 직접 확인'
//
// 이 시험은 모듈을 실제로 불러 `fetch` 를 가로채고, **시도 횟수**를 센다
// (문자열 모양이 아니라 동작). 모듈 수준 `lastSent` 는 불러올 때마다 새로
// 생기므로 경우마다 다시 불러 격리한다.
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const SRC = 'worker/src/telegram.ts';

/** 모듈을 새로 불러 쿨다운 표를 비운다 */
function loadTelegram() {
  const code = readFileSync(resolve(ROOT, SRC), 'utf8');
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    require, mod, mod.exports, resolve(ROOT, SRC), resolve(ROOT, 'worker/src'),
  );
  return mod.exports;
}

/** fetch 를 가로채고 환경변수를 세운 채 돌린다 */
async function withStub(opts, fn) {
  const { ok = true, throws = false, creds = true } = opts;
  const prevFetch = globalThis.fetch;
  // `creds()` 가 보는 이름 전부. money 쪽만 세우면 system 경로가 자격
  // 없음으로 빠져 요청이 0건이 되고, 그러면 쿨다운이 아니라 자격을 재는
  // 시험이 된다 — 처음에 그렇게 틀렸다.
  const KEYS = [
    'TELEGRAM_MONEY_BOT_TOKEN', 'TELEGRAM_MONEY_CHAT_ID',
    'TELEGRAM_SYSTEM_BOT_TOKEN', 'TELEGRAM_SYSTEM_CHAT_ID',
    'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID',
  ];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  if (creds) {
    process.env.TELEGRAM_MONEY_BOT_TOKEN = 'probe-token';
    process.env.TELEGRAM_MONEY_CHAT_ID = 'probe-chat';
    process.env.TELEGRAM_SYSTEM_BOT_TOKEN = 'probe-token';
    process.env.TELEGRAM_SYSTEM_CHAT_ID = 'probe-chat';
  }
  const tries = [];
  // **진짜 Response 처럼 `json()` 을 준다.** `alert()` 는 이제 HTTP 상태만이
  // 아니라 Telegram 본문의 `ok:true` 까지 확인한다 — 200 {"ok":false} 거절을
  // 성공으로 적고 쿨다운까지 걸던 것을 막기 위해서다. 이 스텁의 `ok` 는
  // 「접수됐다」는 뜻이므로 상태와 본문 양쪽에 같은 값을 싣는다.
  globalThis.fetch = async (u) => {
    tries.push(String(u).replace(/bot[^/]*/, 'bot<redacted>'));
    if (throws) throw new Error('network down');
    return { ok, json: async () => ({ ok }) };
  };
  try {
    return await fn(tries);
  } finally {
    globalThis.fetch = prevFetch;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

test('발송이 실패하면 다음 비상 알림을 다시 시도한다', async () => {
  const tg = loadTelegram();
  await withStub({ ok: false }, async (tries) => {
    const a = await tg.alert('money', 'critical', 'Kill Switch 잔여');
    assert.equal(a.ok, false, '첫 발송은 실패해야 한다 (스텁이 ok:false)');
    assert.equal(tries.length, 1, '첫 시도는 나가야 한다');

    const b = await tg.alert('money', 'critical', 'Kill Switch 잔여');
    assert.notEqual(b.throttled, true,
      '보내지 못한 알림이 쿨다운을 걸었다 — 3분간 비상 알림이 묻힌다');
    assert.equal(tries.length, 2, '두 번째 시도가 나가야 한다');
  });
});

test('예외로 실패해도 다시 시도한다', async () => {
  const tg = loadTelegram();
  await withStub({ throws: true }, async (tries) => {
    const a = await tg.alert('money', 'critical', '거래소 직접 확인');
    assert.equal(a.ok, false);
    assert.equal(tries.length, 1);
    await tg.alert('money', 'critical', '거래소 직접 확인');
    assert.equal(tries.length, 2, '예외 뒤에도 다시 시도해야 한다');
  });
});

test('토큰·대화방이 없어 못 보낸 것도 쿨다운을 걸지 않는다', async () => {
  const tg = loadTelegram();
  await withStub({ creds: false }, async (tries) => {
    const a = await tg.alert('money', 'critical', '자격 없음');
    assert.equal(a.ok, false);
    assert.equal(tries.length, 0, '자격이 없으면 요청 자체가 없다');
  });
  // 같은 모듈 인스턴스에 자격이 생기면 바로 보내야 한다
  await withStub({ ok: true }, async (tries) => {
    const b = await tg.alert('money', 'critical', '자격 없음');
    assert.equal(b.throttled, undefined, '못 보낸 것이 침묵을 걸어선 안 된다');
    assert.equal(b.ok, true);
    assert.equal(tries.length, 1);
  });
});

test('보낸 뒤에는 쿨다운이 걸린다 (도배 방지 · 회귀)', async () => {
  const tg = loadTelegram();
  await withStub({ ok: true }, async (tries) => {
    const a = await tg.alert('money', 'critical', '같은 비상');
    assert.equal(a.ok, true);
    assert.equal(tries.length, 1);

    const b = await tg.alert('money', 'critical', '같은 비상');
    assert.equal(b.throttled, true, '전달된 알림은 쿨다운이 걸려야 한다');
    assert.equal(tries.length, 1, '쿨다운 중에는 요청이 더 나가면 안 된다');
  });
});

test('warning 도 같은 규칙이다', async () => {
  const tg = loadTelegram();
  await withStub({ ok: false }, async (tries) => {
    await tg.alert('system', 'warning', '워커 자가복구');
    await tg.alert('system', 'warning', '워커 자가복구');
    assert.equal(tries.length, 2, '실패한 경고도 다시 시도해야 한다');
  });
  const tg2 = loadTelegram();
  await withStub({ ok: true }, async (tries) => {
    await tg2.alert('system', 'warning', '워커 자가복구');
    await tg2.alert('system', 'warning', '워커 자가복구');
    assert.equal(tries.length, 1, '전달된 경고는 쿨다운이 걸려야 한다');
  });
});

test('dedup 키를 주면 그 키로 묶인다 (회귀)', async () => {
  const tg = loadTelegram();
  await withStub({ ok: true }, async (tries) => {
    await tg.alert('system', 'warning', '제목 A', undefined, 'job_fail:1');
    await tg.alert('system', 'warning', '제목 B', undefined, 'job_fail:1');
    assert.equal(tries.length, 1, '같은 dedup 키는 제목이 달라도 묶인다');
  });
});

test('info 는 보내지 않는다 (회귀)', async () => {
  const tg = loadTelegram();
  await withStub({ ok: true }, async (tries) => {
    const a = await tg.alert('system', 'info', '그냥 알림');
    assert.equal(a.ok, true);
    assert.equal(tries.length, 0);
  });
});

for (const outcome of ['success', 'failure', 'throw']) {
  test(`동시 같은 키는 한 번만 보내고 완료 뒤 잠금을 푼다 (${outcome})`, async () => {
    const tg = loadTelegram();
    await withStub({ ok: true }, async () => {
      let release;
      let calls = 0;
      const pending = new Promise(resolve => { release = resolve; });
      globalThis.fetch = async () => {
        calls++;
        if (calls === 1) {
          await pending;
          if (outcome === 'throw') throw new Error('network down');
          const accepted = outcome === 'success';
          return { ok: accepted, json: async () => ({ ok: accepted }) };
        }
        return { ok: true, json: async () => ({ ok: true }) };
      };
      const first = tg.alert('money', 'critical', '동시 발송');
      let during;
      try {
        during = await tg.alert('money', 'critical', '동시 발송');
      } finally {
        release();
      }
      const done = await first;
      assert.equal(calls, 1, '첫 발송이 끝나기 전에 같은 알림을 또 보냈다');
      assert.equal(during.throttled, true);
      assert.equal(done.ok, outcome === 'success');
      const next = await tg.alert('money', 'critical', '동시 발송');
      assert.equal(calls, outcome === 'success' ? 1 : 2);
      assert.equal(next.ok, outcome !== 'success');
    });
  });
}
