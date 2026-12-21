import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url), ts = require('typescript');
require.extensions['.ts'] = (m, f) => m._compile(ts.transpileModule(readFileSync(f, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  fileName: f,
}).outputText, f);
const { closePaperPosition } = require('../src/lib/engine/paperStore.ts');

// Real close/fee modules, synthetic persistence boundary. No operating DB/venue.
function fixture(side, { market = 'USDM', snapshotSide = side } = {}) {
  const position = { id: 'side-fixture', user_id: 'owner', paper_account_id: 'account',
    market, status: 'open', side, entry_price: 100, fill_price: 100, quantity: 1,
    notional: 100, leverage: 1, margin: 100, entry_fee: .05, remaining_entry_fee_basis: .02,
    opened_at: '2026-12-01T00:00:00Z' };
  const calls = [];
  const db = {
    from(table) {
      assert.equal(table, 'paper_positions');
      return { select() { return this; }, eq() { return this; },
        async maybeSingle() { return { data: { ...position }, error: null }; } };
    },
    async rpc(name, args) {
      calls.push({ name, args });
      if (name === 'paper_close_snapshot') return { data: {
        position: { ...position, side: snapshotSide },
        snapshot: { id: position.id, user_id: position.user_id,
          paper_account_id: position.paper_account_id, quantity: '1', remaining_entry_fee_basis: '0.02' },
      }, error: null };
      assert.ok(['paper_settle_close', 'paper_settle_close_checked'].includes(name));
      return { data: [{ settled: true }], error: null };
    },
  };
  return { db, calls, position };
}

for (const side of ['SELL', 'BUY', '', ' ', null, undefined, 0, {}]) {
  test(`unreadable position side ${JSON.stringify(side)} never reaches settlement`, async () => {
    const f = fixture(side), before = { ...f.position };
    const result = await closePaperPosition(f.db, f.position.id, 110, 'MANUAL', .05);
    assert.equal(result.ok, false);
    assert.match(result.error, /방향\(LONG\/SHORT\).*읽지 못해/);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.position, before);
  });
}

test('a refreshed SPOT row with an unreadable side never reaches checked settlement', async () => {
  const f = fixture('LONG', { market: 'SPOT', snapshotSide: 'SELL' });
  const result = await closePaperPosition(f.db, f.position.id, 110, 'MANUAL', .05);
  assert.equal(result.ok, false);
  assert.match(result.error, /방향\(LONG\/SHORT\).*읽지 못해/);
  assert.deepEqual(f.calls.map(c => c.name), ['paper_close_snapshot']);
});

for (const [side, exit, expected] of [['LONG', 110, 9.925], [' long ', 110, 9.925],
  ['SHORT', 90, 9.935], [' Short ', 90, 9.935]]) {
  test(`confirmed side ${JSON.stringify(side)} keeps signed net PnL and remaining entry fee`, async () => {
    const f = fixture(side), result = await closePaperPosition(f.db, f.position.id, exit, 'MANUAL', .05);
    assert.equal(result.ok, true);
    assert.ok(Math.abs(result.realizedPnl - expected) < 1e-10);
    assert.deepEqual(f.calls.map(c => c.name), ['paper_settle_close']);
    assert.ok(Math.abs(f.calls[0].args.p_realized_pnl - expected) < 1e-10);
    assert.equal(f.calls[0].args.p_gross_pnl, 10);
    assert.equal(f.position.side, side, 'reading a spelling must not rewrite the stored row');
  });
}
