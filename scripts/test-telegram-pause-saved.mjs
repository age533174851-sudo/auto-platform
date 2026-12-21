// 텔레그램 「일시정지」 버튼은 저장을 확인한 뒤에만 "차단됩니다"라고 답한다.
//
// 예전에는 `{ connection_id, active: true }` 를 `onConflict: 'connection_id'`
// 로 upsert 하고 error 를 보지 않았다. PK 는 (user_id, connection_id) 이고
// connection_id 에는 비유니크 인덱스뿐이라 PostgreSQL 이 42P10 으로 거절하며,
// `user_id` 는 not null 인데 보내지도 않았다. 그래서 아무것도 저장되지 않은
// 채 "⏸ 일시정지됨 — 신규 진입이 차단됩니다" 가 갔다.
//
// 이 시험은 실제 라우트를 불러 돌린다. 네트워크 0 · DB 0 · 주문 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// ── 호출 기록 ──
const calls = { answers: [], tg: [], upserts: [], logs: [] };
let connRow = { data: { user_id: 'u-1' }, error: null };
let ksRow = { data: null, error: null };
let upsertResult = { error: null };

function resolveTs(base) {
  for (const e of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const p = base + e;
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

const cache = new Map();
function compile(abs) {
  if (cache.has(abs)) return cache.get(abs).exports;
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    fileName: abs,
  }).outputText;
  const mod = { exports: {} };
  cache.set(abs, mod);
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    (spec) => local(spec, abs), mod, mod.exports, abs, path.dirname(abs),
  );
  return mod.exports;
}

function table(name) {
  return {
    select: () => {
      const chain = { eq: () => chain, maybeSingle: async () => (name === 'exchange_connections' ? connRow : ksRow) };
      return chain;
    },
    upsert: async (row, opts) => { calls.upserts.push({ table: name, row, opts }); return upsertResult; },
  };
}

function local(spec, from) {
  if (spec === 'next/server') return { NextResponse: { json: (b, i) => ({ __json: b, status: i?.status ?? 200 }) } };
  if (spec === '@/lib/log/logger') {
    return { log: new Proxy({}, { get: (_t, lvl) => (...a) => calls.logs.push({ level: String(lvl), msg: String(a[1] ?? '') }) }) };
  }
  if (spec === '@/lib/supabase/admin') return { getSupabaseAdmin: () => ({ from: table }) };
  if (spec.startsWith('@/')) {
    const p = resolveTs(path.join(ROOT, 'src', spec.slice(2)));
    if (p) return compile(p);
    throw new Error('못 찾음: ' + spec);
  }
  if (spec.startsWith('.')) {
    const p = resolveTs(path.resolve(path.dirname(from), spec));
    if (p) return compile(p);
    throw new Error('못 찾음: ' + spec);
  }
  return require(spec);
}

globalThis.fetch = async (url, init) => {
  const body = init?.body ? JSON.parse(init.body) : null;
  if (String(url).endsWith('/answerCallbackQuery')) calls.answers.push(String(body?.text ?? ''));
  else calls.tg.push(String(body?.text ?? ''));
  return { ok: true, json: async () => ({ ok: true }) };
};

delete process.env.TELEGRAM_WEBHOOK_SECRET;
delete process.env.TELEGRAM_CHAT_ID;
process.env.TELEGRAM_BOT_TOKEN = 'x';

const route = compile(path.join(ROOT, 'src/app/api/telegram/callback/route.ts'));

async function pressPause(opts = {}) {
  calls.answers = []; calls.tg = []; calls.upserts = []; calls.logs = [];
  connRow = 'conn' in opts ? opts.conn : { data: { user_id: 'u-1' }, error: null };
  ksRow = 'ks' in opts ? opts.ks : { data: null, error: null };
  upsertResult = 'save' in opts ? opts.save : { error: null };
  const data = 'data' in opts ? opts.data : 'pause:conn-1';
  const req = {
    headers: { get: () => null },
    json: async () => ({ callback_query: { id: 'cb1', data, message: { chat: { id: 7 } } } }),
  };
  const res = await route.POST(req);
  return { res, answer: calls.answers[0] ?? '', message: calls.tg[0] ?? '', upserts: calls.upserts.slice(), logs: calls.logs.slice() };
}

const SAVED_ROW = {
  user_id: 'u-1', connection_id: 'conn-1',
  enabled: true, daily_limit_pct: 7, weekly_limit_pct: 11, monthly_limit_pct: 21,
  abs_limit_usdt: 300, action_mode: 'BC', active: false,
  effective_action_mode: null, targeted_pending: null,
  triggered_at: null, trigger_reason: null,
  daily_start_equity: 1000, daily_start_at: null,
  weekly_start_equity: null, weekly_start_at: null,
  monthly_start_equity: null, monthly_start_at: null,
};

// ── 1. 저장이 실제로 되는 모양으로 나간다 ──
test('일시정지는 user_id 와 PK 충돌 대상으로 저장한다', async () => {
  const r = await pressPause();
  const up = r.upserts.find((u) => u.table === 'kill_switch_state');
  assert.ok(up, 'kill_switch_state 에 쓰지 않았다');
  assert.equal(up.row.user_id, 'u-1', 'user_id 를 보내지 않았다 — 그 칸은 not null 이다');
  assert.equal(up.opts?.onConflict, 'user_id,connection_id',
    'connection_id 단독에는 유니크 제약이 없다 — PostgreSQL 이 42P10 으로 거절한다');
  assert.equal(up.row.active, true);
  assert.equal(up.row.connection_id, 'conn-1');
});

test('줄일 것이 없는 발동이므로 targeted_pending 을 false 로 남긴다', async () => {
  const r = await pressPause();
  const up = r.upserts.find((u) => u.table === 'kill_switch_state');
  assert.equal(up.row.targeted_pending, false,
    'null 로 두면 읽는 쪽이 「끝났는지 모른다」로 보고 리셋을 영원히 막는다');
  assert.equal(up.row.effective_action_mode, 'A', 'PAUSE_ENTRIES 는 신규차단(A) 하나다');
});

test('저장이 확인되면 기존 문구 그대로 답한다', async () => {
  const r = await pressPause();
  assert.match(r.answer, /일시정지됨/);
  assert.match(r.message, /신규 진입이 차단되었습니다/);
  assert.ok(r.logs.some((l) => /저장 확인/.test(l.msg)), '저장 확인 로그가 없다');
});

// ── 2. 저장이 안 되면 차단됐다고 적지 않는다 ──
test('저장 실패(42P10)면 차단됐다고 적지 않는다', async () => {
  const r = await pressPause({ save: { error: { code: '42P10', message: 'no unique or exclusion constraint matching the ON CONFLICT specification' } } });
  assert.doesNotMatch(r.answer, /일시정지됨/, '저장이 안 됐는데 일시정지됐다고 답했다');
  assert.match(r.answer, /하지 못했습니다/);
  assert.match(r.message, /아직 차단되지 않았습니다/);
  assert.ok(r.logs.some((l) => l.level === 'error'), '실패를 error 로 남기지 않았다');
});

test('저장 실패(23502 not null)면 차단됐다고 적지 않는다', async () => {
  const r = await pressPause({ save: { error: { code: '23502', message: 'null value in column "user_id" violates not-null constraint' } } });
  assert.doesNotMatch(r.answer, /일시정지됨/);
  assert.match(r.message, /아직 차단되지 않았습니다/);
});

test('연결 소유자를 못 읽으면 차단됐다고 적지 않는다', async () => {
  const r = await pressPause({ conn: { data: null, error: { message: 'statement timeout' } } });
  assert.doesNotMatch(r.answer, /일시정지됨/);
  assert.match(r.answer, /소유자/);
  assert.equal(r.upserts.length, 0, '소유자를 모르는 채로 썼다');
});

test('연결 행이 없으면 차단됐다고 적지 않는다', async () => {
  const r = await pressPause({ conn: { data: null, error: null } });
  assert.doesNotMatch(r.answer, /일시정지됨/);
  assert.equal(r.upserts.length, 0);
});

// ── 3. 못 읽었으면 쓰지 않는다 — 사용자 한도를 기본값으로 덮지 않는다 ──
test('킬스위치 상태를 못 읽으면 아예 쓰지 않는다', async () => {
  const r = await pressPause({ ks: { data: null, error: { message: 'statement timeout' } } });
  assert.equal(r.upserts.filter((u) => u.table === 'kill_switch_state').length, 0,
    '읽지 못한 채로 쓰면 사용자가 설정한 손실 한도가 기본값으로 덮인다');
  assert.doesNotMatch(r.answer, /일시정지됨/);
  assert.match(r.message, /아직 차단되지 않았습니다/);
});

test('저장된 손실 한도는 그대로 보존된다', async () => {
  const r = await pressPause({ ks: { data: SAVED_ROW, error: null } });
  const up = r.upserts.find((u) => u.table === 'kill_switch_state');
  assert.equal(Number(up.row.daily_limit_pct), 7, '사용자 한도가 기본값 5 로 덮였다');
  assert.equal(Number(up.row.weekly_limit_pct), 11);
  assert.equal(Number(up.row.monthly_limit_pct), 21);
  assert.equal(Number(up.row.abs_limit_usdt), 300);
  assert.equal(up.row.action_mode, 'BC', '사용자 설정 조합을 바꿨다');
  assert.equal(up.row.active, true);
});

// ── 4. 경계 ──
test('연결 번호가 없으면 예전처럼 안내만 한다', async () => {
  const r = await pressPause({ data: 'pause:' });
  assert.equal(r.answer, '연결 정보 없음');
  assert.equal(r.upserts.length, 0);
});

test('일시정지는 포지션을 닫지 않는다 — 보유는 유지한다', async () => {
  const r = await pressPause();
  assert.doesNotMatch(r.message, /청산|종료/, '일시정지가 청산을 말하면 안 된다');
  const up = r.upserts.find((u) => u.table === 'kill_switch_state');
  assert.equal(up.row.effective_action_mode, 'A', 'A(신규차단) 외의 동작이 섞였다');
});

// A second pause cannot complete or replace an incident already in progress.
for (const [mode, pending] of [['ABC', true], ['ABC', null], ['ABCD', true], ['A', false]]) {
  test(`기존 active 발동 ${mode}/${pending}는 다시 일시정지해도 저장하지 않는다`, async () => {
    const r = await pressPause({ ks: { data: { ...SAVED_ROW, active: true,
      effective_action_mode: mode, targeted_pending: pending,
      triggered_at: '2026-12-15T12:00:00Z', trigger_reason: 'existing incident' }, error: null } });
    assert.equal(r.upserts.length, 0, '기존 발동의 조합/미완료 상태를 덮는 저장을 보냈다');
    assert.match(r.answer, /이미/);
    assert.match(r.answer, /유지/);
  });
}
