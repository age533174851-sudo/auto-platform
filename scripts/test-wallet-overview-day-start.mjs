// scripts/test-wallet-overview-day-start.mjs
//
// **같은 「모의 오늘 손익」이 지갑 화면과 모의투자 화면에서 달랐다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 「오늘」의 시작을 서버가 두 가지로 잡고 있었다.
//
//   /api/paper/account   dayStart.setUTCHours(0, 0, 0, 0)   ← UTC 0시
//   /api/wallets/overview d.setHours(0, 0, 0, 0)            ← **서버 시간대** 0시
//
// 일일 손실 한도(`utcDayStart`)도 UTC 0시다. 그 함수 주석이 이유를 적어
// 두었다 — 거래소 income·펀딩 정산이 UTC 기준이라, 다른 경계로 자르면
// 같은 펀딩이 두 번 세지거나 빠진다.
//
// 지갑 개요만 **실행 환경의 시간대**를 따랐다. 서버가 UTC 가 아닌 곳
// (예: KST 로 띄운 개발 서버)에서 돌면, 같은 스냅샷으로
//
//   모의투자 화면  오늘 +500   (UTC 0시 이후 첫 기록 기준)
//   지갑 화면      오늘 +1000  (KST 0시 이후 첫 기록 기준)
//
// 이 된다. 장부(ledger_events)의 「오늘」 구간도 같은 자리에서 잘려,
// UTC 로 쌓인 income 과 다른 하루를 대조했다.
//
// 이 시험은 라우트를 **실제로 돌린다**. DB·지갑 조회만 가로채고, 오늘 손익
// 판정(`paperTodayPnl`)·장부 구간(`ledgerWindowOf`)은 실제 함수다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/wallets/overview/route.ts';

// ── 시각을 고정한다: 2026-12-12 03:00Z = KST 12:00 ──
//   UTC 0시  = 12-12 00:00Z
//   KST 0시  = 12-11 15:00Z
const NOW = Date.UTC(2026, 11, 12, 3, 0, 0);
const UTC_DAY_START = Date.UTC(2026, 11, 12);
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
}

// 스냅샷 두 개 — KST 0시와 UTC 0시 **사이에** 하나, UTC 0시 뒤에 하나.
const SNAPS = [
  { taken_at: new RealDate(Date.UTC(2026, 11, 12, 1, 0)).toISOString(), total_equity: 10500 },
  { taken_at: new RealDate(Date.UTC(2026, 11, 11, 20, 0)).toISOString(), total_equity: 10000 },
];
const TOTAL_EQUITY = 11000;

/** 가짜 DB. 표마다 답하고, 장부 조회의 시작 시각을 적어 둔다 */
const calls = { ledgerFrom: [] };
function fakeSb() {
  return {
    from(table) {
      const q = { table, gte: [] };
      const chain = {
        select: () => chain, eq: () => chain, order: () => chain, limit: () => chain,
        lte: () => chain, in: () => chain,
        gte: (col, v) => { q.gte.push([col, v]); return chain; },
        then(ok, bad) {
          let data = [];
          if (table === 'account_equity_snapshots') data = SNAPS;
          if (table === 'ledger_ingest_state') {
            data = [{ connection_id: 'c1',
              covered_from: new RealDate(Date.UTC(2026, 11, 10)).toISOString(),
              covered_to: new RealDate(NOW - 60_000).toISOString() }];
          }
          if (table === 'ledger_events') {
            const g = q.gte.find(([c]) => c === 'occurred_at');
            if (g) calls.ledgerFrom.push(Date.parse(g[1]));
          }
          return Promise.resolve({ data, error: null }).then(ok, bad);
        },
      };
      return chain;
    },
  };
}

function loadRoute() {
  const cache = new Map();
  const pick = b => (existsSync(b + '.ts') ? b + '.ts' : existsSync(b + '.tsx') ? b + '.tsx' : b + '/index.ts');
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const m = { exports: {} };
    cache.set(file, m);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = n => {
      if (n === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (n === '@/lib/supabase/admin') {
        return { resolveUserId: async () => 'u1', getSupabaseAdmin: () => fakeSb() };
      }
      if (n === '@/lib/portfolio/walletRead') {
        return {
          readUserWallets: async () => ({
            ok: true, reads: [], detail: [], envs: [],
            connectionIdsByEnv: { LIVE: ['c1'], TESTNET: [] },
          }),
        };
      }
      if (n === '@/lib/portfolio/paperRead') {
        return {
          readPaperEquity: async () => ({
            ok: true, code: 'OK', account: {}, positions: [], schema: { startedAt: null },
            equity: { state: 'READY', code: 'OK', cash: TOTAL_EQUITY, usedMargin: 0, unrealizedPnl: 0,
              totalEquity: TOTAL_EQUITY, knownCash: TOTAL_EQUITY, initialBalance: 10000,
              realizedPnl: 0, totalFees: 0, tradeCount: 0, winCount: 0, returnPct: null, note: '' },
          }),
        };
      }
      if (n.startsWith('@/')) return load(pick(resolve(ROOT, 'src', n.slice(2))));
      if (n.startsWith('.')) return load(pick(resolve(dirname(file), n)));
      return require(n);
    };
    new Function('require', 'module', 'exports', js)(local, m, m.exports);
    return m.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

const { GET } = loadRoute();

async function askIn(tz) {
  const prevTz = process.env.TZ;
  process.env.TZ = tz;
  globalThis.Date = FixedDate;
  calls.ledgerFrom.length = 0;
  try {
    const res = await GET({ headers: { get: () => null } });
    return { status: res.status, json: await res.json(), ledgerFrom: calls.ledgerFrom.slice() };
  } finally {
    globalThis.Date = RealDate;
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  }
}

// 기준: UTC 0시 이후 첫 스냅샷(10500) → 오늘 +500.
// `/api/paper/account` 가 같은 스냅샷으로 내는 값이다.
const EXPECTED_TODAY = TOTAL_EQUITY - 10500;

test('대조군 — UTC 서버에서는 오늘 손익이 UTC 0시 기준 +500', async () => {
  const r = await askIn('UTC');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.paper.today.pnl, EXPECTED_TODAY, JSON.stringify(r.json.paper.today));
});

test('★ KST 서버에서도 모의 오늘 손익은 UTC 0시 기준 — 모의투자 화면과 같은 값', async () => {
  const r = await askIn('Asia/Seoul');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.paper.today.pnl, EXPECTED_TODAY,
    `서버 시간대에 따라 「오늘」이 바뀌었다: ${JSON.stringify(r.json.paper.today)}`);
});

test('★ 다른 시간대(뉴욕)에서도 같은 값', async () => {
  const r = await askIn('America/New_York');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.paper.today.pnl, EXPECTED_TODAY, JSON.stringify(r.json.paper.today));
});

test('★ 장부의 「오늘」 구간도 UTC 0시에서 시작한다 (거래소 income 과 같은 하루)', async () => {
  for (const tz of ['UTC', 'Asia/Seoul', 'America/New_York']) {
    const r = await askIn(tz);
    assert.equal(r.status, 200, `${tz}: ${JSON.stringify(r.json)}`);
    assert.ok(r.ledgerFrom.length >= 1, `${tz}: 장부를 조회하지 않았다 — ${JSON.stringify(r.json.ledger)}`);
    for (const from of r.ledgerFrom) {
      assert.equal(new RealDate(from).toISOString(), new RealDate(UTC_DAY_START).toISOString(), tz);
    }
  }
});

test('하루 경계를 서버 시간대로 다시 잡는 줄이 남지 않았다', () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.deepEqual(code.match(/\.setHours\(/g) || [], [], '서버 시간대 0시가 남았다');
  assert.ok(code.includes('utcDayStart('), '일일 손실 한도와 같은 경계 함수를 쓴다');
});

// Future observations cannot be historical baselines.

for (const [label, at] of [['later-today', NOW + 60_000], ['next-day', UTC_DAY_START + 86400_000]]) {
  test('future-only snapshot must not become today baseline: '+label, async () => {
    const saved=SNAPS.slice();
    SNAPS.splice(0,SNAPS.length,{taken_at:new RealDate(at).toISOString(),total_equity:12000});
    try {
      const r=await askIn('UTC');
      console.log('FUTURE_EVIDENCE '+JSON.stringify({label,now:NOW,snapshot:at,today:r.json.paper.today}));
      assert.equal(r.status,200);
      assert.equal(r.json.paper.today.pnl,null,'future observation is not a historical baseline');
    } finally { SNAPS.splice(0,SNAPS.length,...saved); }
  });
}

test('snapshot exactly at observation time remains valid', async () => {
  const saved=SNAPS.slice();
  SNAPS.splice(0,SNAPS.length,{taken_at:new RealDate(NOW).toISOString(),total_equity:12000});
  try { const r=await askIn('UTC'); assert.equal(r.status,200); assert.equal(r.json.paper.today.pnl,-1000); }
  finally { SNAPS.splice(0,SNAPS.length,...saved); }
});
