// scripts/test-paper-deposit-amount-canon.mjs
//
// **수가 아니었던 값이 실제 모의 충전이 됐다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `/api/paper/account` 의 `action=deposit` 은 금액을
// `Number(body?.amount)` 로 읽었다. 바로 아래 관문이
// `!Number.isFinite(amount) || amount <= 0` 이므로 **수가 아닌데 수로
// 접힌 값은 그 관문을 지나간다.** 이 라우트를 실제로 돌려 잰 값
// (거래소·DB 없이, 충전 실행기를 가로채 넘어온 값을 읽었다):
//
//   amount: true      → 1 USDT 충전      · 초기자본 10,000 → 10,001
//   amount: [50000]   → 50,000 USDT 충전 · 초기자본 10,000 → 60,000
//   amount: [[250]]   → 250 USDT 충전
//   amount: ['1000']  → 1,000 USDT 충전
//
// 잔고만 틀리는 것이 아니다. 라우트 주석이 적어 둔 대로 충전은
// **초기자본도 같이 올린다** — 그러면 **수익률의 분모**가 바뀐다.
// 한 번 올라간 초기자본은 그 계좌의 이후 성적을 전부 다르게 만든다.
//
// 보내는 화면(`PaperWallet.tsx`)은 `Number(amount)` 로 수를 보내므로
// 화면에서는 이 값이 나오지 않는다. 라우트를 직접 부르는 경로에서 도달한다.
//
// 금액 한도·시작 여부·동시성(증가 연산)·반환 모양 판정은 **바꾸지
// 않았다.** 반환 모양은 `applyPaperDeposit` 한 곳에 있고
// `scripts/check-paper-deposit-contract.mjs` 가 그것을 지킨다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/paper/account/route.ts';

/** 충전 실행기에 **실제로 넘어간 금액**을 기록한다. */
const sent = [];

function loadRoute() {
  const cache = new Map();
  const pick = b => (existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts');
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
      if (n === '@/lib/supabase/admin') return { getSupabaseAdmin: () => ({}), resolveUserId: async () => 'u1' };
      // 계좌는 **시작된 상태**로 둔다 — 보는 것은 금액 경계뿐이다.
      if (n === '@/lib/portfolio/paperRead') return { readPaperEquity: async () => ({ ok: true, code: 'READY' }) };
      if (n === '@/lib/engine/paperDeposit') return {
        applyPaperDeposit: async (_sb, _uid, amount) => {
          sent.push(amount);
          return { code: 'APPLIED', balance: 10_000 + amount, initialBalance: 10_000 + amount };
        },
      };
      if (n.startsWith('@/')) return load(pick(resolve(ROOT, 'src', n.slice(2))));
      if (n.startsWith('.')) return load(pick(resolve(dirname(file), n)));
      return require(n);
    };
    new Function('require', 'module', 'exports', js)(local, m, m.exports);
    return m.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

const { POST } = loadRoute();

async function deposit(amount) {
  sent.length = 0;
  const body = { action: 'deposit', amount };
  const res = await POST({ headers: { get: () => null }, json: async () => body });
  return { status: res.status, json: await res.json(), sent: sent.slice() };
}

// ── 대조군: 수정이 정상 충전의 판정을 바꾸지 않는다 ────────────────

test('대조군 — 숫자 금액은 그대로 충전된다', async () => {
  const r = await deposit(500);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.sent, [500], '실행기에 500 이 넘어가야 한다');
  assert.equal(r.json.initialBalance, 10_500);
});

test('대조군 — 읽히는 글자 금액도 그대로 충전된다', async () => {
  for (const [v, want] of [['500', 500], ['5e2', 500], ['0.5', 0.5], ['.5', 0.5], [' 500 ', 500]]) {
    const r = await deposit(v);
    const label = `amount: ${JSON.stringify(v)}`;
    assert.equal(r.status, 200, `${label} → ${JSON.stringify(r.json)}`);
    assert.deepEqual(r.sent, [want], label);
  }
});

test('대조군 — 금액이 될 수 없는 값은 예전과 똑같이 막힌다', async () => {
  for (const v of [false, 'abc', {}, null, undefined, 0, -5, '', '-0.5']) {
    const r = await deposit(v);
    const label = `amount: ${String(v)}`;
    assert.equal(r.status, 400, `${label} → ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'invalid_amount', label);
    assert.deepEqual(r.sent, [], `${label}: 실행기를 부르지 않는다`);
  }
});

test('대조군 — 한 번 상한(MAX_DEPOSIT)은 그대로다', async () => {
  const r = await deposit(1_000_001);
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'amount_too_large');
  assert.deepEqual(r.sent, []);
  const ok = await deposit(1_000_000);
  assert.equal(ok.status, 200, '상한 값 자체는 통과한다');
  assert.deepEqual(ok.sent, [1_000_000]);
});

// ── 결함: 수가 아니었던 값이 실제 충전이 됐다 ──────────────────────

test('★ amount: true 가 1 USDT 충전이 되던 것', async () => {
  const r = await deposit(true);
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'invalid_amount');
  assert.deepEqual(r.sent, [], '실행기를 부르지 않는다');
  assert.equal(r.json.ok, false);
  assert.equal(r.json.initialBalance, undefined, '거절한 요청에 초기자본을 적지 않는다');
});

test('★ amount: [50000] 이 50,000 USDT 충전이 되던 것', async () => {
  for (const v of [[50_000], [[250]], ['1000'], [0.5]]) {
    const r = await deposit(v);
    const label = `amount: ${JSON.stringify(v)}`;
    assert.equal(r.status, 400, `${label} → ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'invalid_amount', label);
    assert.deepEqual(r.sent, [], `${label}: 실행기를 부르지 않는다`);
  }
});

test('★ 수로 접히는 다른 모양도 전부 막는다', async () => {
  for (const v of [[], '1,000', '500원', '1e999', 'Infinity', 'NaN']) {
    const r = await deposit(v);
    const label = `amount: ${JSON.stringify(v)}`;
    assert.equal(r.status, 400, `${label} → ${JSON.stringify(r.json)}`);
    assert.deepEqual(r.sent, [], `${label}: 실행기를 부르지 않는다`);
  }
});

test('★ 초기자본은 읽은 금액으로만 움직인다', async () => {
  // 수익률의 분모다. 거절한 요청은 분모를 건드리지 않아야 한다.
  const bad = await deposit([50_000]);
  assert.deepEqual(bad.sent, []);
  const good = await deposit(50_000);
  assert.deepEqual(good.sent, [50_000]);
  assert.equal(good.json.initialBalance, 60_000);
});

// ── 판단을 두 벌로 만들지 않는다 ────────────────────────────────────

test('금액 읽기는 정본 하나를 쓰고 한도·반환 판정은 그대로 둔다', async () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  // 주석에는 **예전 코드가 인용돼 있다.** 보는 것은 실제로 도는 줄이다.
  const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.ok(code.includes('positionAmountOrNull(body?.amount)'), '수 읽기 정본을 쓴다');
  assert.deepEqual(code.match(/Number\(body\??\.?/g) || [], [], '본문을 Number() 로 읽는 자리가 남았다');
  // 반환 모양을 읽는 판단은 실행기 한 곳에 있다 (check-paper-deposit-contract).
  assert.ok(code.includes('applyPaperDeposit'), '충전 실행기를 그대로 쓴다');
  assert.ok(!/row\.applied/.test(code), '라우트가 반환 모양을 다시 판정하지 않는다');
});
