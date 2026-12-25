// scripts/test-paper-run-side-unreadable.mjs
//
// **데모 사이클(`/api/paper/run`)이 방향을 못 읽은 포지션을 롱으로 닫았다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 무엇이 있었나
// ─────────────
// 청산 판정 정본 `exitRules.exitOnBar` 는 방향을 모르면 닫지 않는다
// (`exitSide` → null → 판정 없음). 청산 감시(`paperExitSweep`)도 그런 줄을
// 묶기 전에 빼고 「방향을 읽지 못해 판단하지 않았습니다」로 센다.
//
// 그런데 데모 사이클 라우트의 `toOpenPos` 는 DB 줄을 옮기며
// `side === 'SHORT' ? 'SHORT' : 'LONG'` 으로 **모르는 방향을 롱으로 바꿔**
// 넘겼다. 정본의 관문에 닿기 전에 이미 「롱」이라 관문이 일하지 못한다.
// 숏의 손절은 진입가 위에 있으므로, 롱으로 읽으면 지금 가격은 언제나
// 「손절 아래」다 — 아무것도 닿지 않은 숏이 그 자리에서 손절로 닫힌다.
//
// 같은 판정이 두 곳(청산 감시 · 데모 사이클)에 있고 한쪽만 고쳐진 상태였다
// (`CLAUDE.md` "경로가 둘인데 한쪽만 고침").
//
// 이 시험은 라우트를 그 자리에서 컴파일해 **GET(실행하지 않는 판정)** 으로
// 부른다. 가로채는 것은 DB·계좌 범위·시세·손실 한도뿐이고, 청산 판정
// (`paperRunner.planExits` → `exitRules.exitOnMark`)은 실제 모듈이 돈다.
// 거래소·DB 로 나가는 요청은 없다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/paper/run/route.ts';
const MARK = 100;

function loadRoute(rows) {
  const cache = new Map();
  const fakeDb = {
    from: () => {
      const q = {
        select: () => q,
        eq: () => q,
        then: (res, rej) => Promise.resolve({ data: rows, error: null }).then(res, rej),
      };
      return q;
    },
  };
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
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name === '@/lib/supabase/admin') {
        return { getSupabaseAdmin: () => fakeDb, resolveUserId: async () => 'u-1' };
      }
      if (name === '@/lib/engine/paperScope') {
        return {
          resolvePaperScope: async () => ({ ok: true, accountId: 'acct-1', source: 'DEFAULT' }),
          paperScopeFailed: s => !s.ok,
        };
      }
      if (name === '@/lib/exchanges/binanceFutures') {
        return { getPremiumIndex: async () => ({ markPrice: String(MARK) }) };
      }
      // 청산 판정 뒤의 진입 단계는 이 시험의 대상이 아니다. 손실 한도 확인
      // 실패로 진입 전에 멈추게 한다 — 라우트의 기존 계약(진입하지 않는다).
      if (name === '@/lib/risk/dailyLossCheck') {
        return { collectPaperDailyLoss: async () => { throw new Error('offline'); } };
      }
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

async function dryRun(rows) {
  const { GET } = loadRoute(rows);
  const res = await GET({
    headers: { get: () => null },
    nextUrl: { searchParams: new URLSearchParams('symbols=BTCUSDT') },
  });
  return { status: res.status, json: await res.json() };
}

// 진입가 100 의 **숏** 모양 숫자: 손절은 위(110), 익절은 아래(90).
// 지금 가격 100 은 숏에게는 아무것도 닿지 않은 자리다.
const shortShaped = (side, id = 'p-1') => ({
  id, symbol: 'BTCUSDT', side, fill_price: 100, entry_price: 100, quantity: 1,
  stop_loss: 110, take_profit: 90, liquidation_price: null,
  opened_at: new Date().toISOString(), margin: 20,
});

for (const side of [null, undefined, '', 'SELL', 'BUY', 'flat', 7]) {
  test(`★ 방향 ${JSON.stringify(side) ?? 'undefined'} 인 포지션을 롱으로 읽어 손절로 닫지 않는다`, async () => {
    const r = await dryRun([shortShaped(side)]);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.closed, [],
      `방향을 모르는 포지션을 닫는 판정을 냈다: ${JSON.stringify(r.json.closed)}`);
    // 미룬 것은 미뤘다고 센다 — 「닫을 것이 없었다」와 같은 모양이면 안 된다.
    const why = (r.json.steps ?? []).find(s => s?.step === 'exit' && Array.isArray(s?.unreadableSideIds));
    assert.ok(why, `방향을 못 읽어 판정을 건너뛴 사실이 기록에 없다: ${JSON.stringify(r.json.steps)}`);
    assert.deepEqual(why.unreadableSideIds, ['p-1']);
  });
}

test('대조군 — 같은 숫자의 진짜 숏은 닫지 않고, 건너뛴 줄도 없다', async () => {
  const r = await dryRun([shortShaped('SHORT')]);
  assert.deepEqual(r.json.closed, [], JSON.stringify(r.json.closed));
  assert.ok(!(r.json.steps ?? []).some(s => Array.isArray(s?.unreadableSideIds)),
    JSON.stringify(r.json.steps));
});

test("대조군 — 표기 차이 ' short ' 도 숏으로 읽는다 (정본 exitSide 와 같은 판정)", async () => {
  const r = await dryRun([shortShaped(' short ')]);
  assert.deepEqual(r.json.closed, [], JSON.stringify(r.json.closed));
});

test('대조군 — 손절(110) 아래에 있는 진짜 롱은 그대로 손절로 닫는다', async () => {
  const r = await dryRun([shortShaped('LONG')]);
  assert.equal(r.json.closed.length, 1, JSON.stringify(r.json.closed));
  assert.equal(r.json.closed[0].exitReason, 'SL');
  assert.equal(r.json.closed[0].positionId, 'p-1');
  assert.equal(r.json.closed[0].dryRun, true);
});

test('대조군 — 방향을 못 읽은 줄이 섞여도 읽은 롱은 그대로 판정한다', async () => {
  const r = await dryRun([shortShaped(null, 'p-x'), shortShaped('LONG', 'p-long')]);
  assert.deepEqual(r.json.closed.map(c => c.positionId), ['p-long'], JSON.stringify(r.json.closed));
  const why = (r.json.steps ?? []).find(s => Array.isArray(s?.unreadableSideIds));
  assert.deepEqual(why?.unreadableSideIds, ['p-x']);
});
