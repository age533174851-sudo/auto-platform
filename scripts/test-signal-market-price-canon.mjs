// scripts/test-signal-market-price-canon.mjs
//
// **수가 아니었던 값이 방송자 신뢰 등급을 두 단계 올렸다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `/api/signals` 가 신호를 저장할 때 `market_price` 를 `Number()` 로 읽었다.
// `Number(true)` 와 `Number([1])` 은 **1** 이고, 1 은 그 자리의
// `> 0` 검사를 지나므로 **가격으로 저장됐다.**
//
// 그 한 칸이 성적을 뒤집는다. `scoreTrader` 에 끝난 신호 22건(11승 11패)을
// 넣고 직접 재 본 값:
//
//   정상 진입가      → 손익비 1.02  · 누적 +0.22%   → 등급 **paper**
//                                                    "모의로 더 지켜보세요"
//   그중 한 건이 1   → 손익비 909.93 · 누적 +9899%  → 등급 **semi_auto**
//                                                    "확인 후 수동 주문까지"
//   그 한 건이 null  → 손익비 0.93  · 누적 -0.79%   → 등급 **notify**
//                                                    "따라가면 잃습니다"
//
// 표시만 틀리는 것이 아니다. 등급은 **그 방송자의 신호를 어디까지
// 허용하는가**를 정한다 — "따라가면 잃습니다"가 "수동 주문까지"가 된다.
//
// `scoreTrader` 는 `entryPrice <= 0` 과 비유한만 걸러낸다. **1 은 그 관문을
// 통과한다** — 그래서 막아야 하는 곳은 읽어서 저장하는 자리다.
//
// 1 자체를 거부하지는 않는다. 1원짜리 종목이 실제로 있고, 그것을 막으면
// 정상 신호가 채점에서 빠진다. 거부하는 것은 **수가 아니었던 것**뿐이다.
//
// 순수 판정(`scoreTrader` · `trustTier`)은 `traderScore.test.ts` 가 덮는다.
// 여기서 보는 것은 **배선**이다 — 라우트가 DB 에 무엇을 적는가.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/signals/route.ts';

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

/** 이 호출에서 DB 에 적힌 신호 줄 */
function recorder() {
  const rows = [];
  const chain = () => {
    const o = {};
    const self = () => o;
    for (const k of ['select', 'eq', 'in', 'is', 'gte', 'lte', 'order', 'limit', 'not']) o[k] = self;
    o.maybeSingle = async () => ({ data: { id: 'ch1', name: 'A', user_id: 'u1' }, error: null });
    o.single = async () => ({ data: { id: 'ch1', name: 'A', user_id: 'u1' }, error: null });
    o.then = r => Promise.resolve({ data: [], error: null, count: 0 }).then(r);
    o.insert = row => { rows.push(row); return { then: r => Promise.resolve({ data: null, error: null }).then(r) }; };
    o.update = () => { const u = {}; for (const k of ['eq', 'in', 'select']) u[k] = () => u; u.then = r => Promise.resolve({ data: [], error: null }).then(r); return u; };
    return o;
  };
  const sb = { from: () => chain() };
  return { rows, sb };
}

async function post(body) {
  const { rows, sb } = recorder();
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
  return { status: res.status, json, rows };
}

/** 신호 한 건을 넣는 본문. 파싱이 되는 문구를 쓴다 */
const TEXT = '비트 롱 118,400에 잡았습니다';
const body = extra => ({ action: 'add_signal', channelId: 'ch1', text: TEXT, screenMatches: true, ...extra });

// ── 저장되는 값 ─────────────────────────────────────────

test('대조군 — 읽을 수 있는 시장가는 그대로 저장된다', async () => {
  const r = await post(body({ marketPrice: 118400 }));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.rows.length, 1, JSON.stringify(r.rows));
  assert.equal(r.rows[0].market_price, 118400);
});

test("대조군 — 글자로 온 수도 그대로다 ('118400')", async () => {
  const r = await post(body({ marketPrice: '118400' }));
  assert.equal(r.rows[0].market_price, 118400);
});

test('대조군 — 1원짜리 종목의 1 은 거부하지 않는다', async () => {
  const r = await post(body({ marketPrice: 1 }));
  assert.equal(r.rows[0].market_price, 1);
});

test('대조군 — 미전달이면 null 이다', async () => {
  const r = await post(body({}));
  assert.equal(r.rows[0].market_price, null);
});

test('★ marketPrice: true 가 가격 1 로 저장되던 것', async () => {
  const r = await post(body({ marketPrice: true }));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].market_price, null,
    '수가 아니었던 값이 가격으로 저장됐다');
});

test('★ marketPrice: [1] · [118400] 같은 한 칸 배열도 가격이 되던 것', async () => {
  for (const v of [[1], [118400], ['118400'], [[1]]]) {
    const r = await post(body({ marketPrice: v }));
    assert.equal(r.rows[0].market_price, null,
      `marketPrice ${JSON.stringify(v)} 가 가격으로 저장됐다`);
  }
});

test("전에도 막혔던 값들은 그대로 null 이다", async () => {
  for (const v of ['abc', false, [], 0, -5, {}, '1,0', '118400원']) {
    const r = await post(body({ marketPrice: v }));
    assert.equal(r.rows[0].market_price, null, `marketPrice ${JSON.stringify(v)}`);
  }
});

// ── 왜 중요한가: 그 값이 등급을 바꾼다 ──────────────────

test('★ 가격 1 한 건이 신뢰 등급을 paper → semi_auto 로 올린다', () => {
  const { scoreTrader, trustTier } = loadModule('src/lib/signals/traderScore.ts');
  const H = 3_600_000;
  const sig = entryPrice => ({
    trader: 'A', symbol: 'BTCUSDT', side: 'LONG', confidence: 0.8,
    detectedAtMs: 0, entryPrice, exitPrice: 100, exitAtMs: H,
  });
  // 끝난 신호 22건: 11승(99→100) 11패(101→100)
  const base = [
    ...Array.from({ length: 11 }, () => sig(99)),
    ...Array.from({ length: 11 }, () => sig(101)),
  ];
  const clean = trustTier(scoreTrader('A', base));
  assert.equal(clean.tier, 'paper', JSON.stringify(clean));

  const poisoned = [...base];
  poisoned[0] = sig(1);                       // marketPrice: true 로 저장됐던 값
  const bad = trustTier(scoreTrader('A', poisoned));
  assert.equal(bad.tier, 'semi_auto', JSON.stringify(bad));

  const honest = [...base];
  honest[0] = sig(null);                      // 정본이 읽지 못한 것
  const ok = trustTier(scoreTrader('A', honest));
  assert.equal(ok.tier, 'notify', JSON.stringify(ok));

  // 세 등급이 모두 다르다 — 그래서 이 한 칸이 판정을 바꾼다
  assert.equal(new Set([clean.tier, bad.tier, ok.tier]).size, 3);
});

test('채점하지 못한 건은 note 에 적힌다 — 0으로 세지 않는다', () => {
  const { scoreTrader } = loadModule('src/lib/signals/traderScore.ts');
  const H = 3_600_000;
  const sig = entryPrice => ({
    trader: 'A', symbol: 'BTCUSDT', side: 'LONG', confidence: 0.8,
    detectedAtMs: 0, entryPrice, exitPrice: 100, exitAtMs: H,
  });
  const st = scoreTrader('A', [sig(99), sig(101), sig(null)]);
  assert.equal(st.unscorable, 1);
  assert.match(st.note, /채점하지 못했습니다/);
});

// ── 정본을 쓰는지 ───────────────────────────────────────

test('이 라우트는 수 읽기 정본을 쓰고 본문을 Number() 로 직접 읽지 않는다', () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  assert.match(src, /positionAmountOrNull/);
  const raw = src.match(/Number\(body[?.]/g) || [];
  assert.deepEqual(raw, [], `본문을 Number() 로 읽는 자리가 남았다: ${raw.join(', ')}`);
});

// 읽기 경계도 같은 가격 계약이다. 22건은 전부 합성 장부이고 DB는 부르지 않는다.
async function readScore(first = {}) {
  const start = Date.now() - 2 * 3_600_000;
  const rows = Array.from({ length: 22 }, (_, i) => ({
    id: `s${i}`, channel_id: 'ch1', symbol: 'BTCUSDT', side: 'LONG', action: 'ENTRY',
    confidence: 0.8, detected_at: new Date(start).toISOString(),
    market_price: i < 11 ? 99 : 101, exit_price: 100,
    exit_at: new Date(start + 3_600_000).toISOString(),
  }));
  Object.assign(rows[0], first);
  const queries = [];
  const sb = { from: table => {
    const q = { table, filters: [] }; queries.push(q);
    const chain = {};
    for (const method of ['select', 'order', 'gte', 'limit']) chain[method] = () => chain;
    chain.eq = (field, value) => { q.filters.push([field, value]); return chain; };
    chain.then = resolve => Promise.resolve({ error: null, data: table === 'trader_channels'
      ? [{ id: 'ch1', name: 'A', user_id: 'u1' }] : rows }).then(resolve);
    return chain;
  } };
  const { GET } = loadModule(ROUTE, {
    '@/lib/supabase/admin': { getSupabaseAdmin: () => sb, resolveUserId: async () => 'u1' },
  });
  const res = await GET({ headers: { get: () => null } });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.ok, true);
  assert.equal(json.traders.length, 1);
  for (const q of queries) assert.deepEqual(q.filters, [['user_id', 'u1']]);
  return json.traders[0];
}

for (const [name, first, unscorable, tier, open = 0] of [
  ['숫자 대조군', {}, 0, 'paper'],
  ['십진 문자열 진입가', { market_price: '99' }, 0, 'paper'],
  ['지수 문자열 진입가', { market_price: '9.9e1' }, 0, 'paper'],
  ['실제 숫자 1 진입가는 보존', { market_price: 1 }, 0, 'semi_auto'],
  ['boolean 진입가', { market_price: true }, 1, 'notify'],
  ['배열 진입가', { market_price: [99] }, 1, 'notify'],
  ['중첩 배열 진입가', { market_price: [[99]] }, 1, 'notify'],
  ['객체 진입가', { market_price: { value: 99 } }, 1, 'notify'],
  ['boolean 종료가', { exit_price: true }, 0, 'notify', 1],
  ['배열 종료가', { exit_price: [100] }, 0, 'notify', 1],
  ['중첩 배열 종료가', { exit_price: [[100]] }, 0, 'notify', 1],
  ['객체 종료가', { exit_price: { value: 100 } }, 0, 'notify', 1],
  ['십진 문자열 종료가', { exit_price: '100' }, 0, 'paper'],
  ['지수 문자열 종료가', { exit_price: '1e2' }, 0, 'paper'],
  ['실제 숫자 1 종료가는 보존', { exit_price: 1 }, 0, 'notify'],
  ['결측 진입가', { market_price: null }, 1, 'notify'],
  ['결측 종료가', { exit_price: null }, 0, 'notify', 1],
  ['0 진입가', { market_price: 0 }, 1, 'notify'],
  ['미전달 종료가', { exit_price: undefined }, 0, 'notify', 1],
  ['음수 진입가', { market_price: -5 }, 1, 'notify'],
  ['음수 종료가', { exit_price: -5 }, 0, 'notify', 1],
  ['읽기 불가 문자열 진입가', { market_price: 'abc' }, 1, 'notify'],
]) {
  test(`GET ${name} — 못 읽은 가격은 채점에서 구분한다`, async () => {
    const trader = await readScore(first);
    assert.equal(trader.stats.unscorable, unscorable, JSON.stringify(trader.stats));
    assert.equal(trader.stats.open, open, JSON.stringify(trader.stats));
    assert.equal(trader.stats.closed, 22 - unscorable - open);
    assert.equal(trader.tier, tier, JSON.stringify(trader));
    if (unscorable) assert.match(trader.stats.note, /채점하지 못했습니다/);
    if (open) assert.match(trader.stats.note, /아직 청산 신호가 없어/);
  });
}
