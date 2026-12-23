// Real POST / hook, synthetic RPC responses. No operating DB or venue access.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dirname, '..');
const ROW = { out_status: 'SOLD', out_sell_id: 'fixture-event', out_sold_qty: '1',
  out_remaining: '99', out_gross: '-2', out_exit_fee: '0.05', out_realized: '-2.05', out_lots: 1 };

function fixture(rows = [ROW]) {
  const calls = [], requests = [], cache = new Map();
  const states = ['READY', [{ symbol: 'BTCUSDT', market: 'SPOT', quantity: 100, avgPrice: 100 }],
    null, 0, 'PERCENT', 25, '', false, null], refs = [];
  let si = 0, ri = 0, soldCallbacks = 0;
  const sb = {
    async rpc(name, args) {
      assert.equal(name, 'paper_sell_holding'); calls.push(structuredClone(args));
      const row = rows[Math.min(calls.length - 1, rows.length - 1)];
      if (row instanceof Error) throw row;
      return { data: row == null ? null : [row], error: null };
    },
    from(name) {
      assert.equal(name, 'paper_sell_events');
      return { select() { return this; }, eq() { return this; },
        maybeSingle: async () => ({ data: { exit_price: '99' }, error: null }) };
    },
  };
  const react = {
    useState: () => { const i = si++; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
    useRef: initial => { const i = ri++; return refs[i] ??= { current: initial }; },
    useMemo: fn => fn(), useCallback: fn => fn, useEffect() {},
  };
  const mocks = {
    react,
    'next/server': { NextResponse: { json: (body, opts) => new Response(JSON.stringify(body), opts) } },
    '@/lib/supabase/admin': { getSupabaseAdmin: () => sb, resolveUserId: async () => 'fixture-user' },
    '@/lib/supabase/client': { getSupabaseClient: () => ({ auth: {
      getSession: async () => ({ data: { session: { access_token: 'fixture-no-authority' } } }),
    } }) },
    '@/lib/engine/paperHoldingScope': {
      resolveHoldingScope: async () => ({ accountId: 'fixture-account', challengeId: null }),
      holdingScopeFailed: () => false,
    },
    '@/lib/engine/paperPriceSource': {
      readPaperMarkPrice: async () => ({ price: 101, source: 'fixture' }), paperPriceFailed: () => false,
    },
    '@/lib/engine/paperEventTime': { paperEventTimeNow: () => '2026-12-12T00:00:00Z' },
  };
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} }; cache.set(file, mod);
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const req = name => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (!name.startsWith('.') && !name.startsWith('@/')) return createRequire(file)(name);
      const base = name.startsWith('@/') ? path.join(ROOT, 'src', name.slice(2)) : path.resolve(path.dirname(file), name);
      const resolved = [base + '.ts', base + '.tsx', path.join(base, 'index.ts')].find(fs.existsSync);
      assert.ok(resolved, 'Missing source ' + name); return load(resolved);
    };
    new Function('require', 'module', 'exports', 'fetch', js)(req, mod, mod.exports,
      async (url, init) => {
        assert.equal(url, '/api/paper/sell'); assert.equal(init.method, 'POST');
        const body = JSON.parse(init.body); requests.push(body); return callRoute(body);
      });
    return mod.exports;
  }
  const route = load(path.join(ROOT, 'src/app/api/paper/sell/route.ts'));
  const callRoute = body => route.POST({ headers: new Headers(), json: async () => body });
  const post = (extra = {}) => callRoute({
    symbol: 'BTCUSDT', clientSellId: 'fixture-request', quantity: 1, ...extra,
  });
  const { useSellForm } = load(path.join(ROOT, 'src/lib/trading/useSellForm.ts'));
  const render = () => {
    si = 0; ri = 0;
    return useSellForm({ symbol: 'BTCUSDT', market: 'SPOT',
      target: { kind: 'DEFAULT', challengeId: null }, onSold: () => { soldCallbacks++; } });
  };
  return { post, calls, requests, render, message: () => states[8], soldCallbacks: () => soldCallbacks };
}

for (const raw of [null, undefined, '', ' ', true, [1], '0x10', '1abc', Infinity, 0, -1]) {
  test(`SOLD with unreadable/nonpositive quantity ${JSON.stringify(raw)} is unconfirmed`, async () => {
    const f = fixture([{ ...ROW, out_sold_qty: raw }]), r = await f.post(), d = await r.json();
    assert.equal(r.status, 502); assert.equal(d.ok, false);
    assert.equal(d.error, 'sell_receipt_unreadable'); assert.equal(d.status, 'SOLD');
    assert.equal(d.clientSellId, 'fixture-request'); assert.equal(f.calls.length, 1);
  });
}
for (const raw of [null, undefined, '', ' ', true, [0], '0x0', '0abc', Infinity, -1]) {
  test(`SOLD with unknown/negative remainder ${JSON.stringify(raw)} is unconfirmed`, async () => {
    const f = fixture([{ ...ROW, out_remaining: raw }]), r = await f.post(), d = await r.json();
    assert.equal(r.status, 502); assert.equal(d.ok, false);
    assert.equal(d.error, 'sell_receipt_unreadable'); assert.equal(d.soldQuantity, 1);
  });
}
for (const status of [['SOLD'], ['REPLAYED']]) {
  test(`status array ${JSON.stringify(status)} is not a receipt`, async () => {
    const r = await fixture([{ ...ROW, out_status: status }]).post();
    assert.equal(r.status, 500); assert.equal((await r.json()).ok, false);
  });
}
for (const status of ['SOLD', 'REPLAYED']) {
  test(`normal ${status} decimal receipt preserves quantities, costs and fill price`, async () => {
    const r = await fixture([{ ...ROW, out_status: status, out_sold_qty: '1e-2', out_remaining: '99.99' }]).post();
    const d = await r.json(); assert.equal(r.status, 200); assert.equal(d.ok, true);
    assert.equal(d.soldQuantity, 0.01); assert.equal(d.remainingQuantity, 99.99);
    assert.equal(d.realizedPnl, -2.05); assert.equal(d.exitFee, 0.05);
    assert.equal(d.exitPrice, status === 'REPLAYED' ? 99 : 101);
  });
}
test('unknown financial fields remain null while known sold quantity is retained', async () => {
  const r = await fixture([{ ...ROW, out_gross: ' ', out_exit_fee: true,
    out_realized: '0x10', out_lots: [1] }]).post(); const d = await r.json();
  assert.equal(d.ok, true); assert.equal(d.soldQuantity, 1);
  for (const k of ['grossPnl', 'exitFee', 'realizedPnl', 'lotsTouched']) assert.equal(d[k], null, k);
});
test('RPC scope and request identity remain server-owned', async () => {
  const f = fixture(); await f.post({ paperAccountId: 'foreign', userId: 'foreign' });
  assert.equal(f.calls[0].p_user, 'fixture-user'); assert.equal(f.calls[0].p_paper_account_id, 'fixture-account');
  assert.equal(f.calls[0].p_client_sell_id, 'fixture-request'); assert.equal(f.calls[0].p_quantity, 1);
});
test('actual hook retains the same clientSellId after unknown receipt and accepts REPLAYED recovery', async () => {
  const f = fixture([{ ...ROW, out_sold_qty: null }, { ...ROW, out_status: 'REPLAYED' }]);
  await f.render().submit(); assert.equal(f.message().ok, false); assert.equal(f.soldCallbacks(), 0);
  await f.render().submit(); assert.equal(f.requests.length, 2);
  assert.ok(f.requests[0].clientSellId); assert.equal(f.requests[0].clientSellId, f.requests[1].clientSellId);
  assert.equal(f.calls[0].p_client_sell_id, f.calls[1].p_client_sell_id);
  assert.equal(f.message().ok, true); assert.equal(f.soldCallbacks(), 1);
});
test('confirmed full sale keeps genuine zero remainder and zero PnL/fee', async () => {
  const r = await fixture([{ ...ROW, out_remaining: '0', out_gross: '0', out_exit_fee: 0, out_realized: '0' }]).post();
  const d = await r.json(); assert.equal(d.ok, true); assert.equal(d.remainingQuantity, 0);
  assert.equal(d.grossPnl, 0); assert.equal(d.exitFee, 0); assert.equal(d.realizedPnl, 0);
});
test('missing RPC response is not success', async () => {
  const r = await fixture([null]).post(); assert.equal(r.status, 500); assert.equal((await r.json()).ok, false);
});
test('RPC error remains failure', async () => {
  const r = await fixture([new Error('fixture transport')]).post();
  assert.equal(r.status, 500); assert.equal((await r.json()).ok, false);
});
