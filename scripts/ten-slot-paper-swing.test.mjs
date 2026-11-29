import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTenSlotPaperSwing } from './ten-slot-paper-swing.mjs';
import { validCoupledOfflineSnapshot } from './ten-slot-coupled-offline.mjs';

const day = 86_400_000;
const bar = (i, prices = {}) => ({
  openTime: (i + 100) * day, open: 100, high: 101, low: 98, close: 100, volume: 10, ...prices,
});
const history = Array.from({ length: 20 }, (_, i) => bar(i));
const recovered = bar(20, { low: 97, high: 103, close: 102 });

test('PAPER V2 swing waits for a confirmed recovery before claiming an independent slot', async () => {
  const results = await runTenSlotPaperSwing({ bars: [...history, recovered] });
  assert.equal(results.open, null);
  assert.equal(results.closed.length, 0);
  assert.equal(results.snapshot.ledger.slots[0].status, 'FREE');
  const absent = await runTenSlotPaperSwing({ bars: [...history, bar(20), bar(21)] });
  assert.equal(absent.snapshot.ledger.slots[0].status, 'FREE');
});

test('PAPER V2 closes and settles one swing slot with conservative same-bar stop and fees', async () => {
  const results = await runTenSlotPaperSwing({ bars: [...history, recovered, bar(21),
    bar(22, { open: 95, low: 94, high: 108 })] });
  assert.equal(results.closed.length, 1);
  assert.equal(results.closed[0].openedAt, bar(21).openTime);
  assert.equal(results.closed[0].exitReason, 'SL');
  assert.ok(results.closed[0].exit < 95);
  assert.ok(results.equity < 1000);
  assert.equal(results.snapshot.ledger.slots[0].status, 'SPENT');
  assert.equal(results.snapshot.ledger.slots[1].status, 'FREE');
  assert.equal(validCoupledOfflineSnapshot(results.snapshot), true);
});

test('PAPER V2 retains protection when the supplied series ends with an open swing', async () => {
  const results = await runTenSlotPaperSwing({ bars: [...history, recovered, bar(21)] });
  assert.ok(results.open.quantity > 0);
  assert.equal(results.snapshot.journals[0].phase, 'OPEN_PROTECTED');
  assert.equal(results.snapshot.ledger.slots[1].status, 'FREE');
  assert.equal(results.equity, 1000);
});
