// PAPER V2 offline strategy. Uses the coupled slot ledger and the same signal as the site.
import { planSwingReclaim, SWING_DAY_MS, SWING_MAX_HOLD_HOURS } from '../src/lib/engine/paperSwingReclaim.ts';
import {
  createCoupledOfflineCampaign, claimAndIntentCoupledOffline, applyCoupledOfflineEvent,
} from './ten-slot-coupled-offline.mjs';

const FLAT = { positions: 0, openOrders: 0, pendingEntries: 0 };
const FEE = 0.0004;
const SLIPPAGE = 0.0005;
const CAMPAIGN = 'paper-v2-swing-reclaim';

function checked(result) {
  if (!result.ok) throw Error(result.code);
  return result;
}

/** Replay supplied UTC crypto daily candles locally. The next day's open is the earliest fill. */
export async function runTenSlotPaperSwing({ bars, initialEquity = 1000, riskFraction = 0.01 }) {
  if (!Number.isFinite(initialEquity) || initialEquity <= 0
    || !Number.isFinite(riskFraction) || riskFraction <= 0 || riskFraction > 0.05
    || !Array.isArray(bars) || bars.some((b, i) => !b || !Number.isSafeInteger(b.openTime)
      || b.openTime <= 0 || b.openTime % SWING_DAY_MS !== 0
      || (i > 0 && b.openTime !== bars[i - 1].openTime + SWING_DAY_MS)
      || ![b.open, b.high, b.low, b.close].every(p => Number.isFinite(p) && p > 0)
      || b.low > Math.min(b.open, b.close) || b.high < Math.max(b.open, b.close))) {
    throw TypeError('INVALID_PAPER_SWING_INPUT');
  }

  let snapshot = createCoupledOfflineCampaign(CAMPAIGN, initialEquity);
  const store = {
    read: async () => structuredClone(snapshot),
    compareAndSwap: async (id, expected, next) => {
      if (id !== CAMPAIGN || snapshot.version !== expected) return false;
      snapshot = structuredClone(next);
      return true;
    },
  };
  let equity = initialEquity;
  let open = null;
  const closed = [];
  for (let i = 21; i < bars.length && closed.length < 10; i++) {
    const bar = bars[i];
    if (!open) {
      const fill = bar.open * (1 + SLIPPAGE);
      const signal = planSwingReclaim(bars.slice(i - 21, i), fill, bar.openTime);
      if (!signal.side) continue;
      const budget = Math.min(initialEquity / 10, equity);
      const quantity = Math.min(budget / (fill * (1 + FEE)),
        budget * riskFraction / (fill - signal.stopPrice));
      if (!(quantity > 0)) break;
      const clientOrderId = `paper-v2-swing-${bar.openTime}`;
      const claim = checked(await claimAndIntentCoupledOffline(store, CAMPAIGN, FLAT, clientOrderId, 1));
      checked(await applyCoupledOfflineEvent(store, CAMPAIGN, {
        eventId: `${clientOrderId}-entry`, type: 'ENTRY_PROTECTED', clientOrderId,
        cumulativeLots: 1, stopAttached: true, takeProfitAttached: true,
        venuePositionConfirmed: true, ledgerMatched: true,
      }));
      open = { slot: claim.index, clientOrderId, quantity, fill, openedAt: bar.openTime,
        stop: signal.stopPrice, target: signal.takeProfit };
    }

    // Use stop first when intraday order is unknown. A stop gap fills at the worse open.
    const stopped = bar.low <= open.stop;
    const target = bar.high >= open.target;
    const expired = bar.openTime - open.openedAt >= SWING_MAX_HOLD_HOURS * 3_600_000;
    if (!stopped && !target && !expired) continue;
    const exitReason = stopped ? 'SL' : target ? 'TP' : 'MAX_HOLD';
    const exit = (stopped ? Math.min(bar.open, open.stop) : target ? open.target : bar.close) * (1 - SLIPPAGE);
    const { clientOrderId } = open;
    checked(await applyCoupledOfflineEvent(store, CAMPAIGN, {
      eventId: `${clientOrderId}-exit-intent`, type: 'EXIT_INTENT', clientOrderId, exitIntentDurable: true,
    }));
    checked(await applyCoupledOfflineEvent(store, CAMPAIGN, {
      eventId: `${clientOrderId}-flat`, type: 'EXIT_FLAT', clientOrderId,
      cumulativeLots: 1, venueFlatConfirmed: true, openOrdersConfirmedZero: true, ledgerMatched: true,
    }));
    const fees = (open.fill + exit) * open.quantity * FEE;
    const netPnl = (exit - open.fill) * open.quantity - fees;
    equity += netPnl;
    closed.push({ ...open, exitReason, exit, fees, netPnl, closedAt: bar.openTime });
    open = null;
  }
  return { strategy: 'swing-reclaim', environment: 'PAPER_OFFLINE', equity, open, closed, snapshot };
}
