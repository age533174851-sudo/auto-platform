// WARNING 경고가 "버퍼에 넣었다"고 말하고 사라지던 것
//
// `dispatchAlert`의 WARNING 가지는 Upstash Redis에 5분 버퍼를 쌓고, 1시간에
// 10회면 critical로 격상한다. 그런데 **Redis가 없으면** `src/lib/redis.ts`의
// 모든 명령이 null을 돌려준다(그 파일 머리말이 "미설정 시 모든 명령
// no-op(null)"이라고 적어 뒀다). 그러면:
//
//   rpush  → null  (버퍼에 아무것도 안 들어간다)
//   incr   → null  (격상 카운트가 오르지 않는다 → 10회 격상이 영영 안 온다)
//   get    → null  (`started`가 없으니 매번 "버퍼 시작"으로 되돌아간다)
//
// 그래서 WARNING은 **한 건도 발송되지 않는데 호출부에는
// `{ ok: true, buffered: true }`가 돌아간다.** 묶어 뒀다고 말하지만 묶은 것이
// 없고 flush도 오지 않는다.
//
// main c4c1ae1e에서 실제로 잰 값 — Redis 미설정, 텔레그램 자격은 있음:
//   WARNING 12회 → 전송 시도 0건, 매번 {"ok":true,"buffered":true}
//   CRITICAL 1회 → 전송 시도 1건, {"ok":true,"sent":true}
//
// critical 쪽은 같은 상황을 이미 fail-open으로 적어 뒀다
// (`alerts.ts`: "Redis 없으면 set===null → 쿨다운 못 걸지만 그래도 즉시 발송").
// WARNING에만 그 분기가 없었다.
//
// 도달 경로: `webhook/tradingview/route.ts`가 `level:'warning',
// eventType:'signal_dropped'`로 부른다 — 신호가 버려졌다는 경고다.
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

/** Redis가 아예 없는 상태 — 모든 명령이 null (src/lib/redis.ts의 실제 동작) */
function deadRedis() {
  const nul = async () => null;
  return {
    redisAvailable: () => false,
    redis: {
      available: () => false, ping: nul, get: nul, setEx: nul, setNxEx: nul,
      incr: nul, expire: nul, ttl: nul, del: nul, rpush: nul, lrange: nul, llen: nul,
    },
  };
}

/** Redis가 살아 있는 상태 — 버퍼가 실제로 쌓인다 */
function liveRedis(opts = {}) {
  const store = new Map(Object.entries(opts.seed || {}));
  const list = [];
  return {
    redisAvailable: () => true,
    redis: {
      available: () => true,
      ping: async () => 'PONG',
      get: async (k) => (store.has(k) ? store.get(k) : null),
      setEx: async (k, v) => { store.set(k, v); return 'OK'; },
      setNxEx: async (k, v) => { if (store.has(k)) return null; store.set(k, v); return 'OK'; },
      incr: async (k) => { const n = Number(store.get(k) || 0) + 1; store.set(k, String(n)); return n; },
      expire: async () => 1,
      ttl: async () => 60,
      del: async (k) => { store.delete(k); return 1; },
      rpush: async (k, v) => { list.push(v); return list.length; },
      lrange: async () => list.slice(),
      llen: async () => list.length,
    },
  };
}

/** 실제 전송 시도를 센다 — 네트워크로 나가지 않는다 */
function withCountedFetch(fn) {
  const real = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return Promise.resolve(fn(calls)).finally(() => { global.fetch = real; });
}

function loadDispatch(redisStub) {
  process.env.TELEGRAM_SYSTEM_BOT_TOKEN = 'dummy';
  process.env.TELEGRAM_SYSTEM_CHAT_ID = '-100';
  process.env.TELEGRAM_MONEY_BOT_TOKEN = 'dummy';
  process.env.TELEGRAM_MONEY_CHAT_ID = '-200';
  const load = makeLoader({ 'src/lib/redis.ts': redisStub });
  return load(path.join(ROOT, 'src/lib/notify/alerts.ts')).dispatchAlert;
}

const WARN = {
  severity: 'warning', eventType: 'signal_dropped', channel: 'system',
  exchange: 'Binance', symbol: 'BTCUSDT', title: '신호 누락',
};

test('Redis 없음 — 묶지 못한 WARNING 은 지금 보낸다', async () => {
  const dispatchAlert = loadDispatch(deadRedis());
  await withCountedFetch(async (calls) => {
    const r = await dispatchAlert({ ...WARN });
    assert.equal(calls.length, 1, '전송 시도가 있어야 한다');
    assert.equal(r.sent, true);
    assert.equal(r.ok, true);
    assert.notEqual(r.buffered, true, '넣은 것이 없는데 buffered 라고 적으면 안 된다');
  });
});

test('Redis 없음 — WARNING 12건이 한 건도 사라지지 않는다', async () => {
  const dispatchAlert = loadDispatch(deadRedis());
  await withCountedFetch(async (calls) => {
    for (let i = 0; i < 12; i++) await dispatchAlert({ ...WARN, title: `신호 누락 #${i}` });
    assert.equal(calls.length, 12, `12건 중 ${calls.length}건만 나갔다`);
  });
});

test('Redis 있음 — 첫 WARNING 은 버퍼에 들어가고 보내지 않는다 (기존 동작)', async () => {
  const dispatchAlert = loadDispatch(liveRedis());
  await withCountedFetch(async (calls) => {
    const r = await dispatchAlert({ ...WARN });
    assert.equal(calls.length, 0, '버퍼링 중에는 보내지 않는다');
    assert.equal(r.buffered, true);
  });
});

test('Redis 있음 — 버퍼 5분이 지나면 묶어서 보낸다 (기존 동작)', async () => {
  const dedup = 'alert:warning:binance:signal_dropped:BTCUSDT';
  const old = String(Date.now() - 6 * 60 * 1000);
  const dispatchAlert = loadDispatch(liveRedis({ seed: { [`${dedup}:bufstart`]: old } }));
  await withCountedFetch(async (calls) => {
    const r = await dispatchAlert({ ...WARN });
    assert.equal(calls.length, 1, '5분 지나면 flush 한다');
    assert.equal(r.sent, true);
  });
});

test('대조 — CRITICAL 은 Redis 없어도 즉시 보낸다 (바뀌지 않았다)', async () => {
  const dispatchAlert = loadDispatch(deadRedis());
  await withCountedFetch(async (calls) => {
    const r = await dispatchAlert({ ...WARN, severity: 'critical', eventType: 'kill_switch' });
    assert.equal(calls.length, 1);
    assert.equal(r.sent, true);
  });
});

test('대조 — INFO 는 여전히 실시간 발송하지 않는다 (바뀌지 않았다)', async () => {
  const dispatchAlert = loadDispatch(deadRedis());
  await withCountedFetch(async (calls) => {
    const r = await dispatchAlert({ ...WARN, severity: 'info' });
    assert.equal(calls.length, 0);
    assert.equal(r.sent, false);
  });
});

for (const severity of ['warning', 'critical']) {
  for (const reply of [
    { name: 'application rejection', status: 200, body: { ok: false, description: 'fixture rejection' }, error: 'fixture rejection' },
    { name: 'nonboolean acceptance', status: 200, body: { ok: 'true' }, error: 'telegram_unconfirmed' },
    { name: 'missing acceptance', status: 200, body: {}, error: 'telegram_unconfirmed' },
    { name: 'unreadable JSON', status: 200, raw: '{', error: 'telegram_unconfirmed' },
    { name: 'HTTP rejection', status: 503, body: { ok: false, description: 'fixture unavailable' }, error: 'fixture unavailable' },
  ]) {
    test(`${severity}: ${reply.name} cannot be recorded as sent`, async () => {
      const dispatchAlert = loadDispatch(deadRedis());
      const rows = [], requests = [];
      const sb = { from(table) {
        assert.equal(table, 'telegram_alert_log');
        return { insert: async row => { rows.push(row); return { error: null }; } };
      } };
      const real = global.fetch;
      global.fetch = async (url) => {
        requests.push(String(url));
        return new Response(reply.raw ?? JSON.stringify(reply.body), { status: reply.status });
      };
      try {
        const r = await dispatchAlert({ ...WARN, severity }, sb);
        assert.equal(requests.length, 1);
        assert.equal(r.ok, false);
        assert.equal(r.sent, false);
        assert.notEqual(r.buffered, true);
        // Critical's public result historically omits the optional error;
        // its audit row must still preserve the failure reason.
        if (severity === 'warning') assert.equal(r.error, reply.error);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].sent, false);
        assert.equal(rows[0].error, reply.error);
      } finally { global.fetch = real; }
    });
  }
}
