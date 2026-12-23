// Read-only comparison of the default PAPER account counters and its position rows.
// This is observation evidence, never permission to trade or repair a balance.
const ACCOUNT_FIELDS = 'id,user_id,is_default,balance,initial_balance,total_pnl,total_fees,trade_count,win_count,updated_at,started_at';
const POSITION_FIELDS = 'id,user_id,paper_account_id,status,entry_fee,exit_fee,gross_pnl,realized_pnl';
export const PAPER_LEDGER_READ_LIMIT = 1000;
const MONEY_TOLERANCE = 0.000001;

function numberOf(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function unknown(reason: string) {
  return { ok: false as const, status: 'UNKNOWN' as const, reason, comparison: null };
}

/** Requires the complete, explicitly account-scoped position list, not a recent-close window. */
export function comparePaperLedger(account: any, rows: readonly any[]) {
  const ids = new Set<string>();
  let closed = 0, wins = 0, entryFees = 0, exitFees = 0, gross = 0, net = 0;
  for (const row of rows) {
    if (!row?.id || ids.has(row.id) || row.user_id !== account.user_id
        || row.paper_account_id !== account.id) return unknown('POSITION_SCOPE_OR_ID_UNCONFIRMED');
    ids.add(row.id);
    if (row.status !== 'open' && row.status !== 'closed') return unknown('POSITION_STATUS_UNCONFIRMED');
    const entry = numberOf(row.entry_fee);
    if (entry == null || entry < 0) return unknown('POSITION_FEES_UNREADABLE');
    entryFees += entry;
    if (row.status === 'closed') {
      const fee = numberOf(row.exit_fee), g = numberOf(row.gross_pnl), n = numberOf(row.realized_pnl);
      if (fee == null || fee < 0 || g == null || n == null) return unknown('CLOSED_POSITION_UNREADABLE');
      closed++; wins += n > 0 ? 1 : 0; exitFees += fee; gross += g; net += n;
    }
  }
  const balance = numberOf(account.balance), initial = numberOf(account.initial_balance);
  const pnl = numberOf(account.total_pnl), fees = numberOf(account.total_fees);
  const trades = numberOf(account.trade_count), winCount = numberOf(account.win_count);
  if (balance == null || initial == null || pnl == null || fees == null || fees < 0
      || trades == null || !Number.isSafeInteger(trades) || trades < 0
      || winCount == null || !Number.isSafeInteger(winCount) || winCount < 0 || winCount > trades) {
    return unknown('ACCOUNT_COUNTERS_UNREADABLE');
  }
  // Entry fees are charged when opened; cash does not lock or deduct margin.
  const expected = { balance: initial + gross - entryFees - exitFees,
    totalPnl: net, totalFees: entryFees + exitFees, tradeCount: closed, winCount: wins };
  const observed = { balance, totalPnl: pnl, totalFees: fees, tradeCount: trades, winCount };
  const residual = { balance: balance - expected.balance, totalPnl: pnl - net,
    totalFees: fees - expected.totalFees, tradeCount: trades - closed, winCount: winCount - wins };
  if (![...Object.values(expected), ...Object.values(residual)].every(Number.isFinite)) {
    return unknown('TOTALS_OUT_OF_RANGE');
  }
  const differs = Math.abs(residual.balance) > MONEY_TOLERANCE || Math.abs(residual.totalPnl) > MONEY_TOLERANCE
    || Math.abs(residual.totalFees) > MONEY_TOLERANCE || residual.tradeCount !== 0 || residual.winCount !== 0;
  return { ok: true as const, status: differs ? 'DIFFERENCE_OBSERVED' as const : 'NO_DIFFERENCE_OBSERVED' as const,
    reason: null, comparison: { observed, expectedFromPositions: expected, residual,
      positionCount: rows.length, closedCount: closed, openCount: rows.length - closed,
      moneyTolerance: MONEY_TOLERANCE } };
}

/** Bounded SELECTs only. Exact count detects server-side truncation, even below our own limit. */
export async function readPaperLedgerComparison(sb: any, userId: string, accountId: string) {
  const startedAt = new Date().toISOString();
  const evidence = { scope: 'DEFAULT_PAPER_ACCOUNT' as const, accountId,
    startedAt, observedAt: startedAt, atomicSnapshot: false,
    historicalRowsIncluded: true,
    returnedPositions: null as number | null, exactPositionCount: null as number | null,
    readLimit: PAPER_LEDGER_READ_LIMIT, accountUpdatedAt: null as string | null,
    limitation: 'Sequential reads of rows with this account ID, not an atomic snapshot or exchange fill proof. Historical resets or adjustments can explain differences; no repair is inferred.' };
  const finish = (result: ReturnType<typeof comparePaperLedger>) =>
    ({ ...result, evidence: { ...evidence, observedAt: new Date().toISOString() } });
  if (!userId || !accountId) return finish(unknown('ACCOUNT_SCOPE_UNCONFIRMED'));
  const readAccount = () => sb.from('paper_accounts').select(ACCOUNT_FIELDS)
    .eq('id', accountId).eq('user_id', userId).eq('is_default', true).maybeSingle();
  try {
    const before = await readAccount();
    if (before.error || !before.data || before.data.id !== accountId
        || before.data.user_id !== userId || before.data.is_default !== true) {
      return finish(unknown('ACCOUNT_UNREADABLE'));
    }
    evidence.accountUpdatedAt = typeof before.data.updated_at === 'string' ? before.data.updated_at : null;
    const positions = await sb.from('paper_positions').select(POSITION_FIELDS, { count: 'exact' })
      .eq('user_id', userId).eq('paper_account_id', accountId)
      .order('id', { ascending: true }).limit(PAPER_LEDGER_READ_LIMIT);
    if (positions.error || !Array.isArray(positions.data)) return finish(unknown('POSITIONS_UNREADABLE'));
    evidence.returnedPositions = positions.data.length;
    evidence.exactPositionCount = Number.isSafeInteger(positions.count) && positions.count >= 0 ? positions.count : null;
    if (!Number.isSafeInteger(positions.count) || positions.count < 0
        || positions.count !== positions.data.length || positions.count > PAPER_LEDGER_READ_LIMIT) {
      return finish(unknown('POSITION_LIST_INCOMPLETE'));
    }
    const after = await readAccount();
    if (after.error || !after.data) return finish(unknown('ACCOUNT_RECHECK_UNREADABLE'));
    if (!before.data.updated_at || ACCOUNT_FIELDS.split(',').some(key => before.data[key] !== after.data[key])) {
      return finish(unknown('ACCOUNT_CHANGED_DURING_READ'));
    }
    return finish(comparePaperLedger(before.data, positions.data));
  } catch {
    // Do not expose provider errors, credentials or raw queries through a diagnostic API.
    return finish(unknown('LEDGER_READ_FAILED'));
  }
}
