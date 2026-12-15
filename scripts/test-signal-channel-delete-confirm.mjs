// scripts/test-signal-channel-delete-confirm.mjs
//
// **「삭제」 한 번에 발언 이력과 성적 장부가 통째로 사라졌다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `/api/signals` 의 `remove_channel` 은 `trader_channels` 한 줄을 지운다.
// 그런데 DB 가 그 줄에 걸린 것을 함께 지운다 —
//
//   030_trader_signals.sql:45   channel_id REFERENCES trader_channels(id) ON DELETE CASCADE
//   037_creator_ledger.sql:70   signal_id  REFERENCES trader_signals(id)  ON DELETE CASCADE
//
// 격리한 PostgreSQL 17 에 그 두 마이그레이션을 그대로 적용하고 재 본 값:
//
//   삭제 전   채널 1건 · 발언 이력 3건 · 성적 장부 3건
//   DELETE FROM trader_channels WHERE id=... AND user_id=...
//   삭제 후   채널 0건 · 발언 이력 0건 · 성적 장부 0건
//
// 즉 이건 「채널 삭제」가 아니라 **기록 삭제**다. 그런데 화면의 버튼
// (`TraderSignalPanel.tsx`)에는 확인창이 없었고, 라우트는 `{ok:true}` 만
// 돌려줘 **몇 건이 사라졌는지 어디에도 남지 않았다.**
//
// 저장소 절대 규칙: 「사용자 확인 없이 포지션·체결 이력을 지우지 않는다」.
//
// 세지 못하면 지우지 않는다
// ─────────────────────────
// 개수를 못 읽은 채로 지우면 사용자에게 **무엇을 승인시키는지 말할 수
// 없다.** 그래서 count 조회가 실패하면 삭제하지 않고 503 으로 끝낸다 —
// 「0건」으로 적고 지나가지 않는다.
//
// 이력이 0건이면 확인을 요구하지 않는다. 잃을 것이 없는 삭제까지
// 한 번 더 묻게 하면, 정작 물어야 할 때의 확인창이 무시당한다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/signals/route.ts';
const PANEL = resolve(ROOT, 'src/components/terminal/TraderSignalPanel.tsx');

function loadModule(rel, overrides = {}) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
      },
      fileName: file,
    }).outputText;
    const local = name => {
      if (overrides[name]) return overrides[name];
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return load(resolve(ROOT, rel));
}

/**
 * 표별로 count 를 정해 주고, 실제로 나간 delete 를 기록한다.
 *
 * `signalCount: null` 은 「거래소/DB 가 개수를 주지 않았다」이고
 * `signalError` 는 조회 자체가 실패한 경우다. 둘을 구분해서 본다.
 */
function recorder(opts = {}) {
  // **기본값 문법을 쓰지 않는다.** `{ signalCount = 0 }` 는
  // `signalCount: undefined` 를 0 으로 바꿔 버려서, 정작 재야 할
  // 「개수를 안 줬다」를 「0건이다」로 만든다 — 시험이 거짓 통과한다.
  const signalCount = 'signalCount' in opts ? opts.signalCount : 0;
  const signalError = opts.signalError ?? null;
  const deletes = [];
  const chain = table => {
    const o = { _table: table, _filters: {} };
    const self = () => o;
    for (const k of ['in', 'is', 'gte', 'lte', 'order', 'limit', 'not']) o[k] = self;
    o.eq = (col, val) => { o._filters[col] = val; return o; };
    o.select = () => o;
    o.maybeSingle = async () => ({ data: null, error: null });
    o.single = async () => ({ data: { id: 'ch1' }, error: null });
    o.then = r => Promise.resolve(
      table === 'trader_signals'
        ? { data: [], error: signalError, count: signalCount }
        : { data: [], error: null, count: 0 },
    ).then(r);
    o.delete = () => {
      const d = { _table: table, _filters: {} };
      d.eq = (col, val) => { d._filters[col] = val; return d; };
      d.then = r => { deletes.push({ table, filters: d._filters }); return Promise.resolve({ data: null, error: null }).then(r); };
      return d;
    };
    o.insert = () => ({ then: r => Promise.resolve({ data: null, error: null }).then(r) });
    o.update = () => { const u = {}; for (const k of ['eq', 'in', 'select']) u[k] = () => u; u.then = r => Promise.resolve({ data: [], error: null }).then(r); return u; };
    return o;
  };
  const sb = { from: t => chain(t) };
  return { deletes, sb };
}

async function post(body, opts) {
  const { deletes, sb } = recorder(opts);
  const { POST } = loadModule(ROUTE, {
    '@/lib/supabase/admin': { getSupabaseAdmin: () => sb, resolveUserId: async () => 'u1' },
  });
  const res = await POST({
    json: async () => body,
    headers: { get: () => null },
    url: 'http://x/api/signals',
    method: 'POST',
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, deletes };
}

const removed = r => r.deletes.filter(d => d.table === 'trader_channels').length;

// ── 대조군 ──────────────────────────────────────────────

test('대조군 — 이력이 0건이면 확인 없이 지운다', async () => {
  const r = await post({ action: 'remove_channel', id: 'ch1' }, { signalCount: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(removed(r), 1, '잃을 것이 없는 삭제까지 막으면 안 된다');
});

test('대조군 — id 가 없으면 400 이고 아무것도 지우지 않는다', async () => {
  const r = await post({ action: 'remove_channel' }, { signalCount: 7 });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(removed(r), 0);
});

test('대조군 — 확인을 보내면 이력이 있어도 지운다', async () => {
  const r = await post({ action: 'remove_channel', id: 'ch1', confirmDeleteHistory: true }, { signalCount: 7 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(removed(r), 1);
});

test('대조군 — 채널 삭제는 user_id 로도 거른다 (남의 채널을 지우지 않는다)', async () => {
  const r = await post({ action: 'remove_channel', id: 'ch1' }, { signalCount: 0 });
  const d = r.deletes.find(x => x.table === 'trader_channels');
  assert.equal(d.filters.id, 'ch1');
  assert.equal(d.filters.user_id, 'u1');
});

// ── ★ 고친 것 ───────────────────────────────────────────

test('★ 발언 이력이 있는데 확인 없이 지워지던 것', async () => {
  const r = await post({ action: 'remove_channel', id: 'ch1' }, { signalCount: 3 });
  assert.equal(removed(r), 0,
    '확인 없이 발언 이력 3건과 성적 장부가 cascade 로 사라졌다');
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.error, 'history_confirm_required');
});

test('★ 사라질 개수를 응답이 말해 준다 — 화면이 숫자로 물을 수 있게', async () => {
  const r = await post({ action: 'remove_channel', id: 'ch1' }, { signalCount: 12 });
  assert.equal(r.json.signals, 12, '몇 건이 사라지는지 모르면 승인시킬 수 없다');
  assert.match(String(r.json.message || ''), /12/);
});

test('★ 개수를 못 읽으면 지우지 않는다 (조회 오류) + 왜 못 읽었는지 함께 적는다', async () => {
  const r = await post({ action: 'remove_channel', id: 'ch1' },
    { signalCount: null, signalError: { message: 'statement timeout' } });
  assert.equal(removed(r), 0, '몇 건이 사라질지 모르는 채로 지웠다');
  assert.equal(r.status, 503, JSON.stringify(r.json));
  assert.equal(r.json.error, 'history_count_unreadable');
  // 사유를 버리면 사용자는 「다시 누르면 되는지」를 알 수 없다.
  assert.match(String(r.json.message || ''), /statement timeout/,
    'DB 가 준 실패 사유가 응답에서 사라졌다');
});

test('★ 개수가 수가 아니면 지우지 않는다 (count 미제공)', async () => {
  for (const c of [null, undefined, 'abc', true]) {
    const r = await post({ action: 'remove_channel', id: 'ch1' }, { signalCount: c });
    assert.equal(removed(r), 0, `count=${JSON.stringify(c)} 인데 지웠다`);
    assert.equal(r.json.error, 'history_count_unreadable', JSON.stringify(r.json));
  }
});

test('★ 확인값이 true 가 아니면 확인으로 치지 않는다', async () => {
  for (const v of ['true', 1, 'yes', {}, []]) {
    const r = await post({ action: 'remove_channel', id: 'ch1', confirmDeleteHistory: v }, { signalCount: 3 });
    assert.equal(removed(r), 0, `confirmDeleteHistory=${JSON.stringify(v)} 로 지워졌다`);
  }
});

test('★ 지운 뒤 몇 건이 사라졌는지 응답에 남는다', async () => {
  const r = await post({ action: 'remove_channel', id: 'ch1', confirmDeleteHistory: true }, { signalCount: 5 });
  assert.equal(r.json.removedSignals, 5,
    '지워진 개수가 응답에 없으면 사용자는 무엇이 사라졌는지 모른다');
});

// ── 배선 ────────────────────────────────────────────────
//
// 라우트만 고치면 화면은 409 를 받고 그냥 실패로 적는다. 사용자는
// 「삭제가 안 된다」고만 보게 된다 — 물어보는 쪽이 없으면 관문이 벽이다.

test('★ 배선 — 화면이 409 를 받아 개수를 넣어 되묻는다', () => {
  const src = readFileSync(PANEL, 'utf8');
  assert.match(src, /history_confirm_required/,
    '화면이 확인 필요 응답을 알아보지 못한다');
  assert.match(src, /confirmDeleteHistory/,
    '화면이 확인을 다시 보내지 못한다');
  assert.match(src, /confirm\(/,
    '화면이 사용자에게 묻지 않는다');
});

// Invalid cardinalities cannot authorize irreversible history deletion.
for (const count of [-1, -0.5, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`잘못된 이력 개수 ${count}는 확인 유무와 관계없이 삭제를 허용하지 않는다`, async () => {
    for (const confirmDeleteHistory of [false, true]) {
      const r = await post({ action: 'remove_channel', id: 'ch1', confirmDeleteHistory }, { signalCount: count });
      assert.equal(removed(r), 0, `count=${count}, confirmed=${confirmDeleteHistory}`);
      assert.equal(r.status, 503, JSON.stringify(r.json));
      assert.equal(r.json.error, 'history_count_unreadable');
    }
  });
}
