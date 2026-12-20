// scripts/test-kill-switch-update-input.mjs
//
// **못 읽은 한도가 「저장됨」으로 답하고, 저장된 자리에서 한도가 풀렸다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `POST /api/risk/kill-switch/update` 는 한도를
// `Math.max(0.1, Number(body.dailyLimitPct))` ·
// `Math.max(0, Number(body.absLimitUsdt))` 로 읽었다.
// `Number('abc')` 는 NaN 이고 `Math.max(0, NaN)` 도 **NaN** 이다.
// NaN 은 JSON 으로 나가며 `null` 이 되고(`kill_switch_state` 의 칸은 nullable
// numeric), 다음에 읽을 때 `rowToState` 가 `?? 기본값` 으로 채운다:
//
//   absLimitUsdt: 'abc'     → 저장 null → 읽기 0   → **절대 손실 한도 꺼짐**
//   dailyLimitPct: 'abc'    → 저장 null → 읽기 5   → 사용자가 둔 2% 가 5% 로 풀림
//   응답은 둘 다 `{ ok: true }` 이고 화면은 「리스크 설정 저장됨」을 띄운다.
//
// 수가 아닌 것도 수가 됐다: `true` → 1 · `''`·`[]` → 0 → 0.1 · `'0x10'` → 16 ·
// `[3]` → 3. 어느 것도 사용자가 적은 한도가 아니다.
//
// 여기서 보는 것은 **경계**다 — 라우트가 무엇을 저장하는가. 킬스위치의
// 발동 판정(`evaluate`)·기본값·하한(0.1%)은 그대로다. 읽히는 수(문자열
// 십진수 포함)는 전과 같이 저장된다 — 유효한 설정을 더 막지 않는다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/risk/kill-switch/update/route.ts';

// ── 가짜 DB — supabase-js 처럼 본문을 JSON 으로 왕복시킨다 ─────────────
//
// 왕복이 핵심이다. NaN 은 JSON 에서 null 이 된다 — 실제 DB 에 남는 값과
// 같은 것을 읽어야 「저장됐다」가 무엇이었는지 보인다.
const db = { row: null, upserts: 0 };
function fakeSb() {
  return {
    from(table) {
      const q = {
        select: () => q, eq: () => q,
        single: async () => (table === 'exchange_connections'
          ? { data: { id: 'c1' }, error: null } : { data: null, error: null }),
        maybeSingle: async () => ({ data: db.row ? JSON.parse(JSON.stringify(db.row)) : null, error: null }),
        upsert: async row => {
          db.upserts++;
          db.row = JSON.parse(JSON.stringify(row));
          return { error: null };
        },
      };
      return q;
    },
  };
}

function loadRoute() {
  const cache = new Map();
  const pick = base => (existsSync(base + '.ts') ? base + '.ts' : base + '/index.ts');
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name === '@/lib/supabase/admin') {
        return { getSupabaseAdmin: () => fakeSb(), resolveUserId: async () => 'u1' };
      }
      if (name.startsWith('@/')) return load(pick(resolve(ROOT, 'src', name.slice(2))));
      if (name.startsWith('.')) return load(pick(resolve(dirname(file), name)));
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return {
    route: load(resolve(ROOT, ROUTE)),
    // 라우트가 쓰는 것과 같은 모듈 — 저장된 줄을 **앱이 읽는 방식으로** 읽는다.
    ks: load(resolve(ROOT, 'src/lib/risk/killSwitch.ts')),
  };
}

const { route: { POST }, ks } = loadRoute();

/** 사용자가 이미 둔 한도: 일일 2% · 주간 6% · 월간 12% · 절대 100 USDT */
function seed() {
  db.upserts = 0;
  db.row = {
    user_id: 'u1', connection_id: 'c1', enabled: true,
    daily_limit_pct: 2, weekly_limit_pct: 6, monthly_limit_pct: 12,
    abs_limit_usdt: 100, action_mode: 'BC', active: false,
  };
}
const call = async body => {
  const res = await POST({
    headers: { get: () => null },
    json: async () => ({ connectionId: 'c1', ...body }),
  });
  return { status: res.status, json: await res.json() };
};
/** 앱이 다음에 읽을 킬스위치 상태 */
const stored = () => ks.loadKillSwitch(fakeSb(), 'u1', 'c1');

// ── 대조군: 읽히는 수는 전과 같이 저장된다 ─────────────────────────

test('대조군 — 수로 적은 한도는 그대로 저장된다', async () => {
  seed();
  const { status, json } = await call({ dailyLimitPct: 3, absLimitUsdt: 250 });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.ok, true);
  const s = await stored();
  assert.equal(s.dailyLimitPct, 3);
  assert.equal(s.absLimitUsdt, 250);
  assert.equal(s.weeklyLimitPct, 6, '보내지 않은 칸은 그대로');
});

test('대조군 — 십진 문자열도 전과 같이 읽는다', async () => {
  seed();
  const { status } = await call({ weeklyLimitPct: '7.5', absLimitUsdt: ' 40 ' });
  assert.equal(status, 200);
  const s = await stored();
  assert.equal(s.weeklyLimitPct, 7.5);
  assert.equal(s.absLimitUsdt, 40);
});

test('대조군 — 절대 한도 0 은 「미사용」으로 저장된다 (정책 그대로)', async () => {
  seed();
  const { status } = await call({ absLimitUsdt: 0 });
  assert.equal(status, 200);
  assert.equal((await stored()).absLimitUsdt, 0);
});

test('대조군 — 0.1% 하한은 그대로다', async () => {
  seed();
  const { status } = await call({ monthlyLimitPct: 0 });
  assert.equal(status, 200);
  assert.equal((await stored()).monthlyLimitPct, 0.1);
});

test('대조군 — 한도 칸 없이 켜고 끄는 요청은 그대로다', async () => {
  seed();
  const { status } = await call({ enabled: false });
  assert.equal(status, 200);
  const s = await stored();
  assert.equal(s.enabled, false);
  assert.equal(s.dailyLimitPct, 2);
  assert.equal(s.absLimitUsdt, 100);
});

// ── 결함 ─────────────────────────────────────────────────────────

test('★ absLimitUsdt: "abc" 가 「저장됨」으로 답하고 절대 손실 한도를 껐다', async () => {
  seed();
  const { status, json } = await call({ absLimitUsdt: 'abc' });
  assert.equal(status, 400, JSON.stringify(json));
  assert.equal(json.ok, undefined);
  assert.equal(json.error, 'limit_unreadable');
  assert.match(json.message, /absLimitUsdt/);
  assert.equal(db.upserts, 0, '못 읽은 요청은 저장하지 않는다');
  assert.equal((await stored()).absLimitUsdt, 100, '사용자가 둔 100 USDT 가 남아야 한다');
});

test('★ dailyLimitPct: "abc" 가 사용자의 2% 를 기본 5% 로 풀었다', async () => {
  seed();
  const { status, json } = await call({ dailyLimitPct: 'abc' });
  assert.equal(status, 400, JSON.stringify(json));
  assert.equal(db.upserts, 0);
  assert.equal((await stored()).dailyLimitPct, 2);
});

test('★ 수가 아닌 한도 전부 — 지어낸 수로 저장하지 않는다', async () => {
  const bad = [true, false, {}, [], [3], '', '   ', 'abc', '0x10', '1,0', 'NaN', 'Infinity', '5%'];
  for (const key of ['dailyLimitPct', 'weeklyLimitPct', 'monthlyLimitPct', 'absLimitUsdt']) {
    for (const v of bad) {
      seed();
      const before = JSON.stringify(db.row);
      const { status, json } = await call({ [key]: v });
      const label = `${key}: ${JSON.stringify(v)}`;
      assert.equal(status, 400, `${label} → ${JSON.stringify(json)}`);
      assert.equal(json.error, 'limit_unreadable', label);
      assert.equal(db.upserts, 0, `${label} 는 저장되면 안 된다`);
      assert.equal(JSON.stringify(db.row), before, label);
    }
  }
});

test('★ 한 칸이라도 못 읽으면 나머지 칸도 저장하지 않는다 (반쯤 저장 금지)', async () => {
  seed();
  const { status } = await call({ dailyLimitPct: 1, absLimitUsdt: '100 USDT' });
  assert.equal(status, 400);
  assert.equal(db.upserts, 0);
  const s = await stored();
  assert.equal(s.dailyLimitPct, 2);
  assert.equal(s.absLimitUsdt, 100);
});
