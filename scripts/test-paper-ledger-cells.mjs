// 모의 장부의 깨진 칸을 수로 적지 않는다.
//
// `/api/paper/positions` 는 같은 응답 안에서 한쪽은 정본으로 "모르면 null +
// 사유"를 내보내면서(available · usedMargin · returnPct · liquidationPrice),
// 바로 옆 칸들은 `Number()` 였다. 실행으로 확인한 모양:
//
//   account.availableUnknownReason: "열린 포지션 1건의 증거금을 읽지 못했습니다"
//   account.balance: 16        ← 칸이 '0x10'
//   openPositions[0].margin: 0 ← 칸이 ''      (바로 그 증거금)
//
// 한 응답이 "증거금을 못 읽었다"와 "증거금 0"을 동시에 적고 있었다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function resolveId(id, fromDir) {
  let p;
  if (id.startsWith('@/')) p = path.join(ROOT, 'src', id.slice(2));
  else if (id.startsWith('.')) p = path.resolve(fromDir, id);
  else return null;
  for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx', '']) {
    const c = p + ext;
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function makeEnv() {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, jsx: ts.JsxEmit.React },
      fileName: file,
    }).outputText;
    const mod = { exports: {} };
    cache.set(file, mod);
    const dir = path.dirname(file);
    const req = (id) => { const r = resolveId(id, dir); return r ? load(r) : require(id); };
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
      req, mod, mod.exports, file, dir);
    return mod.exports;
  }
  const seed = (rel, exports) => cache.set(path.join(ROOT, rel), { exports });
  return { load, seed };
}

function chain(rows) {
  const o = {
    select: () => o, eq: () => o, order: () => o, limit: () => o,
    maybeSingle: async () => ({ data: Array.isArray(rows) ? rows[0] : rows, error: null }),
    then: (res) => res({ data: rows, error: null }),
  };
  return o;
}

async function callRoute(account, open) {
  const { load, seed } = makeEnv();
  seed('src/lib/supabase/admin.ts', {
    getSupabaseAdmin: () => ({
      from: (t) => {
        if (t === 'paper_accounts') return chain(account);
        if (t === 'paper_positions') {
          let status = null;
          const o = {
            select: () => o,
            eq: (k, v) => { if (k === 'status') status = v; return o; },
            order: () => o, limit: () => o,
            maybeSingle: async () => ({ data: null, error: null }),
            then: (res) => res({ data: status === 'open' ? open : [], error: null }),
          };
          return o;
        }
        return chain([]);
      },
    }),
    resolveUserId: async () => 'u1',
  });
  seed('src/lib/engine/paperScope.ts', {
    resolvePaperScope: async () => ({ ok: true, accountId: 'acc1' }),
    paperScopeFailed: (s) => !s || s.ok !== true,
  });
  seed('src/lib/engine/paperChallengeScope.ts', {
    resolveChallengeScope: async () => ({ ok: true, accountId: 'acc1' }),
    challengeScopeFailed: (s) => !s || s.ok !== true,
  });
  const { NextRequest } = require('next/server');
  const route = load(path.join(ROOT, 'src/app/api/paper/positions/route.ts'));
  const res = await route.GET(new NextRequest('http://x/api/paper/positions', {
    headers: { 'x-user-id': 'u1' },
  }));
  return { status: res.status, body: await res.json() };
}

const BROKEN_ACCOUNT = {
  id: 'acc1', user_id: 'u1',
  balance: '0x10', initial_balance: 'abc', total_pnl: true,
  total_fees: '', trade_count: 'abc',
};
const BROKEN_OPEN = [{
  id: 'p1', symbol: 'BTCUSDT', side: 'LONG', bucket: 'A',
  fill_price: '0x64', quantity: true, notional: 'abc',
  leverage: 'abc', margin: '', stop_loss: 'abc', take_profit: '0x10',
  opened_at: '2026-12-18T00:00:00.000Z',
}];

test('깨진 잔고 칸을 수로 적지 않고 사유를 붙인다', async () => {
  const { status, body } = await callRoute(BROKEN_ACCOUNT, BROKEN_OPEN);
  assert.equal(status, 200);
  assert.equal(body.account.balance, null, `balance=${body.account.balance} — '0x10' 을 16 으로 적는다`);
  assert.match(String(body.account.balanceUnknownReason), /읽지 못했습니다/);
  assert.match(String(body.account.balanceUnknownReason), /0이라는 뜻이 아닙니다/);
});

test('계좌 요약의 나머지 칸도 깨지면 null 이다', async () => {
  const { body } = await callRoute(BROKEN_ACCOUNT, BROKEN_OPEN);
  for (const k of ['initialBalance', 'totalPnl', 'totalFees', 'tradeCount']) {
    assert.equal(body.account[k], null, `${k}=${body.account[k]} 로 지어낸다`);
  }
});

test('포지션 줄의 수량·진입가·증거금을 지어내지 않는다', async () => {
  const { body } = await callRoute(BROKEN_ACCOUNT, BROKEN_OPEN);
  const p = body.openPositions[0];
  for (const k of ['fillPrice', 'quantity', 'notional', 'leverage', 'margin', 'stopLoss', 'takeProfit']) {
    assert.equal(p[k], null, `${k}=${p[k]} 로 지어낸다`);
  }
});

test('한 응답이 「증거금을 못 읽었다」와 「증거금 0」을 동시에 적지 않는다', async () => {
  const { body } = await callRoute(BROKEN_ACCOUNT, BROKEN_OPEN);
  if (/증거금을 읽지 못했습니다/.test(String(body.account.availableUnknownReason))) {
    assert.equal(body.openPositions[0].margin, null,
      '가용은 "증거금을 못 읽었다"는데 포지션 줄은 증거금을 수로 적는다');
  }
});

test('멀쩡한 칸은 그대로 수로 나간다 (화면 계약 유지)', async () => {
  const { status, body } = await callRoute(
    { id: 'acc1', user_id: 'u1', balance: '10000', initial_balance: 10000,
      total_pnl: '250.5', total_fees: '1.25', trade_count: 7 },
    [{ id: 'p1', symbol: 'BTCUSDT', side: 'LONG', bucket: 'A',
       fill_price: '60000', quantity: '0.5', notional: '30000',
       leverage: 10, margin: '3000', stop_loss: '59000', take_profit: null,
       opened_at: '2026-12-18T00:00:00.000Z' }],
  );
  assert.equal(status, 200);
  assert.equal(body.account.balance, 10000);
  assert.equal(body.account.balanceUnknownReason, null);
  assert.equal(body.account.totalPnl, 250.5);
  assert.equal(body.account.tradeCount, 7);
  const p = body.openPositions[0];
  assert.equal(p.fillPrice, 60000);
  assert.equal(p.quantity, 0.5);
  assert.equal(p.margin, 3000);
  assert.equal(p.takeProfit, null, 'null 칸은 그대로 null');
});

test('지수 표기는 **옳게 읽는다** — 지어내기가 아니다', async () => {
  const { body } = await callRoute(
    { id: 'acc1', user_id: 'u1', balance: '1e3', initial_balance: '1e3',
      total_pnl: '0', total_fees: '0', trade_count: '1e2' },
    [],
  );
  assert.equal(body.account.balance, 1000);
  assert.equal(body.account.tradeCount, 100);
  assert.equal(body.account.balanceUnknownReason, null);
});

test('화면의 num() 도 같은 정본을 쓴다 — 16진 글자를 16.00 으로 그리지 않는다', () => {
  const live = fs.readFileSync(path.join(ROOT, 'src/components/trading/PositionList.tsx'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  assert.match(live, /positionAmountOrNull\(v\)/, '지역 판정을 복제한 채로 남아 있다');
  assert.equal(/Number\.isFinite\(n\)/.test(live), false, '옛 본문이 남아 있다');
});

test('훅도 같은 정본을 쓴다 — `== null` 가드만으로 끝내지 않는다', () => {
  const live = fs.readFileSync(path.join(ROOT, 'src/lib/trading/usePaperLedger.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  assert.match(live, /setBalance\(positionAmountOrNull\(/);
  assert.equal(/Number\(acct\.balance\)/.test(live), false, '옛 Number() 가 남아 있다');
  assert.match(live, /balanceUnknownReason/, '사유를 화면으로 넘기지 않는다');
});
