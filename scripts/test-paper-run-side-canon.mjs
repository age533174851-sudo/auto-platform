// scripts/test-paper-run-side-canon.mjs
//
// **모의 러너가 방향을 못 읽은 포지션을 롱으로 지어내 닫지 않는다.**
//
// `/api/paper/run` 의 `toOpenPos` 가 방향을
// `String(r.side).toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG'` 으로 읽었다.
// `'SHORT'` 가 아닌 **모든 것**(null · '' · 'BUY' · ' short ')이 롱이 되어,
// 정본 `exitRules.exitOnBar` 의 「방향을 모르면 닫지 않는다」 관문에
// 닿기도 전에 지어낸 방향이 들어갔다. `paper_positions.side` 에는 CHECK 가
// 없다(010).
//
// 수정 전 main `9ba32c72` 에서 실제로 돌려 잰 값 (진입 100 · 손절 110 · 마크 95):
//   side ' short ' (정본은 숏) → 롱으로 읽어 「손절 110 도달」로 **이익 중인 숏을 닫았다**
//   side null                  → 롱으로 읽어 「손절 110 도달」로 닫았다
// 같은 줄을 exit-monitor(`paperExitSweep`)는 정본 `exitSide` 로 읽어 숏으로
// 보거나 미뤄 둔다 — **같은 포지션에 두 경로가 다른 답을 냈다.**
//
// 실행: node --test scripts/test-paper-run-side-canon.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import Module from 'node:module';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const pick = b => existsSync(b + '.ts') ? b + '.ts' : (existsSync(b + '.tsx') ? b + '.tsx' : b + '/index.ts');

// ── 바깥 경계만 바꿔 끼운다. 판정(paperRunner · exitRules)은 진짜다 ──
const closeCalls = [];
let ROWS = [];
let BLOCK_ENTRIES = true;
let CLOSE_OK = true;
let LOSS_ERROR = false;
const STUBS = {
  'next/server': {
    NextResponse: { json: (body, init) => ({ status: init?.status ?? 200, body }) },
    NextRequest: class {},
  },
  '@/lib/supabase/admin': {
    resolveUserId: async () => 'u-1',
    getSupabaseAdmin: () => {
      const q = {
        select: () => q, eq: () => q,
        then: (ok, bad) => Promise.resolve({ data: ROWS, error: null }).then(ok, bad),
      };
      return { from: () => q };
    },
  },
  '@/lib/engine/paperScope': {
    resolvePaperScope: async () => ({ ok: true, accountId: 'acct-1' }),
    paperScopeFailed: () => false,
  },
  '@/lib/exchanges/binanceFutures': {
    getPremiumIndex: async () => ({ markPrice: '95' }),
  },
  '@/lib/engine/paperStore': {
    closePaperPosition: async (_sb, id, price, reason) => {
      closeCalls.push({ id, price, reason });
      return { ok: CLOSE_OK, realizedPnl: 0, pnlPct: 0,
        ...(CLOSE_OK ? {} : { error: 'synthetic settlement failure' }) };
    },
    getPaperAccount: async () => ({ balance: 10_000 }),
  },
  // 진입은 기본으로 한도로 막아 청산 판정만 본다. 자리 시험만 연다.
  '@/lib/risk/dailyLossCheck': {
    collectPaperDailyLoss: async () => {
      if (LOSS_ERROR) throw new Error('synthetic loss read failure');
      return { verdict: { blockEntries: BLOCK_ENTRIES, reason: 'test' } };
    },
  },
};

const cache = new Map();
function load(p) {
  if (cache.has(p)) return cache.get(p);
  const js = ts.transpileModule(readFileSync(p, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
  }).outputText;
  const mod = { exports: {} };
  cache.set(p, mod.exports);
  const req = s => {
    if (STUBS[s]) return STUBS[s];
    if (s.startsWith('@/')) return load(pick(resolve(ROOT, 'src', s.slice(2))));
    if (s.startsWith('.')) return load(pick(resolve(dirname(p), s).replace(/\.(ts|tsx)$/, '')));
    return Module.createRequire(p)(s);
  };
  new Function('require', 'module', 'exports', '__dirname', js)(req, mod, mod.exports, dirname(p));
  cache.set(p, mod.exports);
  return mod.exports;
}

const ROUTE = 'src/app/api/paper/run/route.ts';
const { POST } = load(resolve(ROOT, ROUTE));

const row = (id, side, o = {}) => ({
  id, symbol: 'BTCUSDT', side, fill_price: 100, entry_price: 100, quantity: 1,
  stop_loss: 110, take_profit: null, liquidation_price: null,
  opened_at: new Date().toISOString(), margin: 10, ...o,
});
const fakeReq = () => ({
  url: 'http://localhost/api/paper/run',
  headers: { get: () => null },
  json: async () => ({ symbols: 'BTCUSDT' }),
  nextUrl: { searchParams: new URLSearchParams() },
});
async function run(rows) {
  ROWS = rows;
  closeCalls.length = 0;
  const r = await POST(fakeReq());
  return { ...r, closes: closeCalls.slice() };
}

// ── ① 지어낸 롱으로 닫지 않는다 ──
for (const side of [null, '', 'BUY', 'abc', 1]) {
  test(`★ 방향을 못 읽은 포지션(${JSON.stringify(side)})을 롱으로 지어내 닫지 않는다`, async () => {
    const r = await run([row('p-x', side)]);
    assert.equal(r.closes.length, 0, `지어낸 방향으로 닫았다: ${JSON.stringify(r.closes)}`);
  });
}

test('★ 공백 낀 숏(" short ")은 정본처럼 숏이다 — 이익 중인 숏을 손절로 닫지 않는다', async () => {
  const r = await run([row('p-s', ' short ')]);
  assert.equal(r.closes.length, 0, `숏을 롱으로 읽어 닫았다: ${JSON.stringify(r.closes)}`);
});

test('★ 못 읽은 방향은 「닫을 것 없음」과 구별되게 센다', async () => {
  const r = await run([row('p-x', null)]);
  const s = r.body.steps.find(x => x.step === 'exit' && x.unreadableSides != null);
  assert.ok(s, `미룬 포지션을 steps 에 적지 않았다: ${JSON.stringify(r.body.steps)}`);
  assert.equal(s.unreadableSides, 1);
  assert.deepEqual(s.unreadableSideIds, ['p-x']);
});

test('★ 방향을 못 읽은 포지션도 여전히 열린 자리다 — 같은 종목에 또 들어가지 않는다', async () => {
  BLOCK_ENTRIES = false;
  try {
    const r = await run([row('p-x', null)]);
    const entry = r.body.steps.find(x => x.step === 'entry');
    assert.ok(entry, JSON.stringify(r.body));
    assert.equal(entry.entered, null, `미룬 포지션 위에 또 진입했다: ${JSON.stringify(entry)}`);
    // 기본 자리 수(1)가 먼저 걸리든, 같은 종목 관문이 걸리든 — 둘 다 이 포지션을
    // 열린 것으로 셌다는 뜻이다. 빼먹으면 둘 다 지나 국면 판정까지 간다.
    assert.match(String(entry.tried[0]?.reason), /^(이미 1개 열려 있습니다|이 종목은 이미 열려 있습니다)/,
      JSON.stringify(entry.tried));
  } finally { BLOCK_ENTRIES = true; }
});

// ── ② 대조군 — 읽히는 방향은 전과 같이 닫는다 ──
test('[대조군] 롱 손절 110 · 마크 95 → 닫는다', async () => {
  const r = await run([row('p-l', 'LONG')]);
  assert.equal(r.closes.length, 1);
  assert.equal(r.closes[0].reason, 'SL');
});
test('[대조군] 숏 손절 90 · 마크 95 → 닫는다 (소문자도)', async () => {
  for (const side of ['SHORT', 'short']) {
    const r = await run([row('p-s', side, { stop_loss: 90 })]);
    assert.equal(r.closes.length, 1, side);
    assert.equal(r.closes[0].reason, 'SL', side);
  }
});
test('[대조군] 숏 손절 110 · 마크 95 → 닫지 않는다', async () => {
  const r = await run([row('p-s', 'SHORT')]);
  assert.equal(r.closes.length, 0);
});

// ── ③ 판정은 정본 하나 ──
for (const lossError of [false, true]) {
  test(`정산 실패는 청산 성공 건수가 아니다 (손실 한도 조회 실패=${lossError})`, async () => {
    CLOSE_OK = false; LOSS_ERROR = lossError;
    try {
      const r = await run([row('p-l', 'LONG')]);
      assert.equal(r.closes.length, 1, '청산 시도 자체는 남긴다');
      assert.equal(r.body.closed[0].ok, false);
      assert.equal(r.body.closed[0].error, 'synthetic settlement failure');
      assert.equal(r.body.steps.find(x => x.step === 'exit' && x.checked != null).closed, 0);
      assert.match(r.body.message, /^청산 0건 · 진입 없음/);
    } finally { CLOSE_OK = true; LOSS_ERROR = false; }
  });
}

test('★ 라우트가 방향을 직접 비교하지 않고 정본 exitSide 를 쓴다', () => {
  const code = readFileSync(resolve(ROOT, ROUTE), 'utf8')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.match(code, /exitSide\(/);
  assert.doesNotMatch(code, /===\s*'SHORT'\s*\?\s*'SHORT'\s*:\s*'LONG'/);
});
