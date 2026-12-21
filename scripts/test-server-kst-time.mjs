// 서버가 적는 "한국 시각"이 정말 한국 시각인가
//
// 배포 런타임의 기본 시간대는 **UTC** 다 — 저장소 어디에도 `TZ` 가 없다
// (next.config · vercel.json · fly.toml · Dockerfile · 워크플로 전부 확인).
// 그래서 서버에서 `new Date(t).toLocaleString('ko-KR')` 를 부르면 로케일만
// 한국이고 **시계는 UTC** 다. 사용자는 그것을 한국 시각으로 읽는다.
//
// main 9ba32c72 에서 실제로 잰 값:
//   저장된 occurred_at   2026-12-18T22:30:00.000Z
//   라우트가 적은 detail  마지막 발동 2026. 12. 18. 오후 10:30:00
//   같은 순간의 한국 시각  2026. 12. 19. 오전 7:30     ← 날짜까지 다르다
//
// 포맷 정본은 이미 있다 — `nextRun.fmtKst` 다. `dueDiagView.ts` 가
// "시각은 KST로 적는다 — 포맷은 `nextRun.fmtKst` 하나를 쓴다" 라고 적어 뒀다.
// 이 시험은 서버 라우트들도 그 정본을 쓰는지 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function makeLoader(stubs = {}) {
  const cache = new Map();
  for (const [rel, exports] of Object.entries(stubs)) {
    cache.set(path.join(ROOT, rel), { exports });
  }
  function load(abs) {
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
        if (fs.existsSync(c) && fs.statSync(c).isFile()) return load(c);
      }
      throw new Error('cannot resolve ' + spec);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
      req, mod, mod.exports, abs, path.dirname(abs));
    return mod.exports;
  }
  return load;
}

const { NextRequest } = require('next/server');
const KST = 'Asia/Seoul';

/** 그 순간의 한국 시계(시·분) — 표시 문자열이 아니라 숫자로 비교한다 */
function kstHHMM(ms) {
  const f = new Intl.DateTimeFormat('en-US',
    { timeZone: KST, hour12: false, hour: '2-digit', minute: '2-digit' });
  const got = {};
  for (const p of f.formatToParts(new Date(ms))) got[p.type] = p.value;
  return { hh: Number(got.hour) % 24, mm: Number(got.minute) };
}
/** 런타임 기본 시간대의 시계 */
function localHHMM(ms) {
  const d = new Date(ms);
  return { hh: d.getHours(), mm: d.getMinutes() };
}
/** 문자열에서 시(hour)를 뽑는다 — 'ko-KR' 은 '오후 10:30' 꼴이다 */
function hourIn(text) {
  const m = /(오전|오후)\s*(\d{1,2}):(\d{2})/.exec(String(text));
  if (!m) return null;
  let h = Number(m[2]) % 12;
  if (m[1] === '오후') h += 12;
  return h;
}

/**
 * `text` 가 적은 시(hour)가 **그 순간의 한국 시계**와 같은가.
 *
 * `new Date()` 는 시스템 시계를 직접 읽어 얼릴 수 없으므로, 고정 시각 대신
 * 호출 전후의 KST 시와 대조한다. UTC 시계로 적었다면 9시간 어긋나므로
 * 전후 어느 쪽과도 맞지 않는다 (경계에서 분이 넘어가도 시는 둘 중 하나다).
 */
function assertKstHour(text, beforeMs, afterMs) {
  const got = hourIn(text);
  assert.notEqual(got, null, `시각을 읽지 못했다 — ${text}`);
  const want = [kstHHMM(beforeMs).hh, kstHHMM(afterMs).hh];
  assert.ok(want.includes(got),
    `UTC 시계를 한국 시각으로 적었다 — ${text} (적힌 시 ${got}, 한국 시 ${want.join(' 또는 ')})`);
  // UTC 시계로 적었을 때의 시도 함께 적어 둔다 — 우연히 같으면 증거가 아니다
  const utcH = [localHHMM(beforeMs).hh, localHHMM(afterMs).hh];
  if (utcH.every((h) => want.includes(h))) {
    assert.fail('이 환경에서는 UTC 시와 KST 시가 같아 이 시험이 증거가 되지 않는다');
  }
}

// UTC 와 KST 가 다른 시각을 고른다 (22:30Z → KST 07:30 다음날)
const AT = Date.parse('2026-12-18T22:30:00.000Z');

// 런타임의 기본 시간대 **이름** 은 고정하지 않는다. 고정하면 러너가
// 바뀌는 날 시험이 환경 때문에 빨개진다. 필요한 전제는 하나뿐이다 —
// 기본 시계가 한국 시계와 달라야 이 시험이 무언가를 증명한다.
// (main 9ba32c72 를 돌린 이 컨테이너와 CI 러너는 둘 다 UTC 였다.)
test('기본 시계가 한국 시계와 다르다 (이 시험의 전제)', () => {
  assert.deepEqual(kstHHMM(AT), { hh: 7, mm: 30 }, 'KST 계산이 틀렸다');
  assert.notDeepEqual(localHHMM(AT), kstHHMM(AT),
    `런타임이 한국 시간대라 이 시험은 UTC 시계를 구별하지 못한다`
    + ` (tz=${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
});

test('정본 fmtKst 는 한국 시계를 적는다', () => {
  const { fmtKst } = makeLoader()(path.join(ROOT, 'src/lib/autotrade/nextRun.ts'));
  assert.equal(hourIn(fmtKst(AT)), 7, 'fmtKst 가 한국 시각을 적지 않았다');
  assert.equal(fmtKst(null), '—');
  assert.equal(fmtKst(NaN), '—');
});

test('/api/system/status 의 「마지막 발동」은 한국 시각이다', async () => {
  const q = () => {
    const o = {
      eq: () => o, order: () => o, gte: () => o, lte: () => o, in: () => o,
      limit: async () => ({ data: [{ occurred_at: new Date(AT).toISOString() }], error: null }),
      single: async () => ({ data: null, error: null }),
      maybeSingle: async () => ({ data: null, error: null }),
      then: (r) => r({ data: [{ occurred_at: new Date(AT).toISOString() }], error: null }),
    };
    return o;
  };
  const load = makeLoader({
    'src/lib/supabase/admin.ts': {
      resolveUserId: async () => 'u1',
      getSupabaseAdmin: () => ({ from: () => ({ select: q }) }),
    },
  });
  const route = load(path.join(ROOT, 'src/app/api/system/status/route.ts'));
  const res = await route.GET(new NextRequest('https://x/api/system/status',
    { headers: { authorization: 'Bearer t' } }));
  const body = await res.json();
  const safety = (body.items || []).find((i) => i.id === 'safety');
  assert.ok(safety, 'safety 항목이 없다');
  assert.match(safety.detail, /마지막 발동/);
  assert.equal(hourIn(safety.detail), 7,
    `UTC 시계를 한국 시각으로 적었다 — ${safety.detail}`);
});

test('/api/alert/telegram 테스트 알림의 Time 은 한국 시각이다', async () => {
  let sent = null;
  const load = makeLoader({
    'src/lib/supabase/admin.ts': {
      resolveUserId: async () => 'u1',
      getSupabaseAdmin: () => ({ from: () => ({}) }),
    },
    'src/lib/notify/telegram.ts': {
      sendTelegramAlert: async (a) => { sent = a; return { ok: true, throttled: false }; },
    },
  });
  const prevT = process.env.TELEGRAM_BOT_TOKEN, prevC = process.env.TELEGRAM_CHAT_ID;
  process.env.TELEGRAM_BOT_TOKEN = 't'; process.env.TELEGRAM_CHAT_ID = 'c';
  const before = Date.now();
  try {
    const route = load(path.join(ROOT, 'src/app/api/alert/telegram/route.ts'));
    await route.POST(new NextRequest('https://x/api/alert/telegram', {
      method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ test: true }),
    }));
  } finally {
    if (prevT === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prevT;
    if (prevC === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = prevC;
  }
  const after = Date.now();
  assert.ok(sent, '알림이 발송되지 않았다');
  assertKstHour(sent.fields.Time, before, after);
});

test('/api/telegram/test 의 Time 은 한국 시각이다', async () => {
  let sent = null;
  const load = makeLoader({
    'src/lib/supabase/admin.ts': {
      resolveUserId: async () => 'u1',
      getSupabaseAdmin: () => ({ from: () => ({}) }),
    },
    'src/lib/notify/alerts.ts': {
      dispatchAlert: async (a) => { sent = a; return { ok: true, sent: true, throttled: false, buffered: false }; },
    },
    'src/lib/redis.ts': { redisAvailable: async () => false },
  });
  const before = Date.now();
  const route = load(path.join(ROOT, 'src/app/api/telegram/test/route.ts'));
  await route.POST(new NextRequest('https://x/api/telegram/test', {
    method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }));
  const after = Date.now();
  assert.ok(sent, '알림이 발송되지 않았다');
  assertKstHour(sent.fields.Time, before, after);
});

test('서버 라우트가 시간대 없는 toLocale* 로 시각을 적지 않는다 (앵커)', () => {
  for (const rel of [
    'src/app/api/system/status/route.ts',
    'src/app/api/alert/telegram/route.ts',
    'src/app/api/telegram/test/route.ts',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    // 시각을 적는 toLocale* 는 timeZone 없이는 서버에서 UTC 시계가 된다
    const bad = /new Date\([^)]*\)\s*\.toLocale(String|TimeString|DateString)\(/.exec(src);
    assert.equal(bad, null, `${rel} 가 시간대 없이 시각을 적는다: ${bad && bad[0]}`);
    assert.match(src, /fmtKst/, `${rel} 가 KST 정본을 쓰지 않는다`);
  }
});
