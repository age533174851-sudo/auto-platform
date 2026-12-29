// Actual /api/paper/order balance checks. No real auth, account, quotes, ledger or network.
// Route, paperPlan, paperAvailable, numeric readers and venue normalization are actual TS.
// Auth/account/quote/scope/daily-limit/venue-spec/store boundaries use synthetic fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import ts from 'typescript';
const external = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawCache = new Map(), jsCache = new Map();
globalThis.fetch = async () => { throw new Error('External network forbidden in balance fixture'); };
function raw(file) {
    if (!rawCache.has(file))
        rawCache.set(file, fs.readFileSync(path.join(ROOT, file), 'utf8'));
    return rawCache.get(file);
}
function loader(stubs = {}, overrides = {}) {
    const cache = new Map(Object.entries(stubs).map(([k, v]) => [k, { exports: v }]));
    function load(file) {
        file = file.replace(/\.ts$/, '');
        if (cache.has(file))
            return cache.get(file).exports;
        const text = raw(file + '.ts');
        const key = file;
        let js = jsCache.get(key);
        if (!js) {
            js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file + '.ts' }).outputText;
            jsCache.set(key, js);
        }
        const m = { exports: {} };
        cache.set(file, m);
        const req = s => s.startsWith('@/') ? load('src/' + s.slice(2)) : s.startsWith('.') ? load(path.posix.normalize(path.posix.join(path.posix.dirname(file), s))) : external(s);
        new Function('require', 'module', 'exports', js)(req, m, m.exports);
        Object.assign(m.exports, overrides[file] ?? {});
        return m.exports;
    }
    return load;
}
function setup(cfg) {
    const calls = { opens: [], queries: [], audits: [], accounts: 0 };
    const db = { from(table) { const c = { table, eq: {} }; const chain = { select() { return chain; }, eq(k, v) { c.eq[k] = v; return chain; }, order() { return chain; }, limit() { return chain; }, maybeSingle() { calls.queries.push(c); return Promise.resolve({ data: { id: 'fixture-account', balance: cfg.balance, is_default: true, user_id: 'fixture-user' }, error: null }); }, then(a, b) { calls.queries.push(c); assert.equal(table, 'paper_positions'); return Promise.resolve(cfg.openResult ?? { data: [], error: null }).then(a, b); } }; return chain; } };
    const stubs = {
        'src/lib/supabase/admin': { getSupabaseAdmin: () => db, resolveUserId: async () => 'fixture-user' },
        'src/lib/safety/auditStore': { recordAudit: (s, e) => calls.audits.push(e), recordAuditAsync: async (s, e) => calls.audits.push(e) },
        'src/lib/engine/paperStore': { getPaperAccount: async () => { calls.accounts++; return { id: 'fixture-account', balance: cfg.balance }; }, openPaperPosition: async (s, args) => { calls.opens.push(args); return { ok: true, positionId: 'fixture-position', fill: { quantity: args.plan.quantity, fillPrice: 100, notional: args.plan.positionSize, margin: args.plan.requiredMargin, entryFee: 0 } }; } },
    };
    const overrides = {
        'src/lib/engine/paperScope': { resolvePaperScope: async () => ({ ok: true, accountId: 'fixture-account', source: 'DEFAULT' }) },
        'src/lib/engine/paperPriceSource': { readPaperMarkPrice: async () => ({ ok: true, price: 100, market: 'SPOT', source: 'fixture' }) },
        'src/lib/risk/dailyLossCheck': { collectPaperDailyLoss: async () => ({ verdict: { blockEntries: false }, todayNetUsd: 0 }) },
        'src/lib/markets/venueSpecSource': { fetchVenueSpec: async () => ({ venue: 'BINANCE_SPOT', symbol: 'BTCUSDT', source: 'KNOWN', tickSize: 0.01, stepSize: 0.0001, minQty: 0.0001, maxQty: null, minNotional: 0.01, marketStepSize: 0, marketMinQty: 0, marketMaxQty: null, multiplier: null, fetchedAt: 1797858000000 }) },
    };
    const load = loader(stubs, overrides), post = load('src/app/api/paper/order/route').POST;
    return { calls, async run() { const req = new Request('https://fixture.invalid/api/paper/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'BTCUSDT', side: 'LONG', market: 'SPOT', quantity: 0.001, leverage: 1 }) }); const r = await post(req); return { status: r.status, body: await r.json() }; } };
}
const cases = [
    ...[['null', null], ['undefined', undefined], ['empty', ''], ['nonnumeric', 'abc'], ['NaN', NaN], ['Infinity', Infinity], ['true', true], ['false', false], ['whitespace', ' '], ['array', []], ['object', {}], ['hex', '0x10'], ['binary', '0b10']].map(([name, balance]) => ({ name, balance, expected: 'unknown' })),
    ...[['zero', 0], ['zero string', '0']].map(([name, balance]) => ({ name, balance, expected: 'zero' })),
    ...[['positive', 100], ['decimal string', '100.00'], ['trimmed decimal', ' 100 ']].map(([name, balance]) => ({ name, balance, expected: 'valid' })),
    { name: 'open positions query failed', balance: 100, openResult: { data: null, error: { message: 'fixture-unavailable' } }, expected: 'unknown' },
    { name: 'open positions response not array', balance: 100, openResult: { data: null, error: null }, expected: 'unknown' },
];
for (const c of cases)
    test(`actual PAPER POST balance: ${c.name}`, async () => {
        const f = setup(c);
        const r = await f.run();
        if (c.expected === 'unknown') {
            assert.equal(r.status, 400);
            assert.equal(r.body.error, 'plan_rejected');
            assert.equal(r.body.available, null);
            assert.match(r.body.message, /잔고를 확인하지 못/);
            assert.equal(f.calls.opens.length, 0);
        }
        else if (c.expected === 'zero') {
            assert.equal(r.status, 400);
            assert.equal(r.body.available, 0);
            assert.match(r.body.message, /잔고가 부족/);
            assert.equal(f.calls.opens.length, 0);
        }
        else {
            assert.equal(r.status, 200);
            assert.equal(r.body.ok, true);
            assert.equal(f.calls.opens.length, 1);
            assert.equal(f.calls.opens[0].plan.quantity, 0.001);
        }
    });
