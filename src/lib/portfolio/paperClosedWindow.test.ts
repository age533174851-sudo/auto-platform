// src/lib/portfolio/paperClosedWindow.test.ts
//
// 막으려는 것은 **한 응답이 같은 값을 두 부호로 적는 것**이다.
// 실제 라우트에서 나온 모습(청산 50건 · 최근 20건이 전부 패배):
//
//     account.totalPnl = +2000  ·  stats.totalPnl = −1000
//
// 창을 전체로 적는 순간 손익이 뒤집힌다. 그래서 창이 상한에 닿으면
// 전체는 null이고, 창의 값은 창이라는 이름으로만 남는다.
import { test, eq, assert } from '../../test/harness';
import { paperClosedWindowStats, PAPER_CLOSED_WINDOW } from './paperClosedWindow';
import { comparePaperLedger, readPaperLedgerComparison, PAPER_LEDGER_READ_LIMIT } from './paperLedgerRead';

// Synthetic ledgers; no production DB or venue calls. Counterexamples below are
// comparisons, not instructions to discard an old close or overwrite its account.
const ledgerAccount = () => ({ id: 'a1', user_id: 'u1', is_default: true,
  balance: 1006, initial_balance: 1000, total_pnl: 8, total_fees: 4,
  trade_count: 1, win_count: 1, updated_at: '2026-12-08T00:00:00Z', started_at: null });
const ledgerRows = () => [
  { id: 'p1', user_id: 'u1', paper_account_id: 'a1', status: 'closed', entry_fee: 1,
    exit_fee: 1, gross_pnl: 10, realized_pnl: 8 },
  { id: 'p2', user_id: 'u1', paper_account_id: 'a1', status: 'open', entry_fee: 2,
    exit_fee: null, gross_pnl: null, realized_pnl: null },
];
function ledgerDb(options: any = {}) {
  const calls: any[] = [];
  let accounts = 0;
  const sb = { from(table: string) {
    if (table !== 'paper_accounts' && table !== 'paper_positions') throw new Error('unexpected table');
    const call: any = { table, filters: {}, fields: null, limit: null }; calls.push(call);
    const q: any = {
      select: (fields: string, opts: any) => { call.fields = fields; call.options = opts; return q; },
      eq: (key: string, value: any) => { call.filters[key] = value; return q; },
      order: () => q,
      limit: (n: number) => { call.limit = n; return q; },
      maybeSingle: async () => {
        if (call.fields === 'id') return { data: options.noAccount ? null : { id: 'a1' }, error: null };
        accounts++;
        if (options.throwRead) throw new Error('private-provider-detail');
        return { data: accounts > 1 && options.after ? options.after : options.account ?? ledgerAccount(),
          error: accounts > 1 ? options.afterError ?? null : options.accountError ?? null };
      },
      then: (resolve: any, reject: any) => Promise.resolve({ data: options.rows ?? ledgerRows(),
        count: 'count' in options ? options.count : (options.rows ?? ledgerRows()).length,
        error: options.positionsError ?? null }).then(resolve, reject),
    };
    return q;
  } };
  return { sb, calls };
}
function ledgerRoute(sb: any, userId: string | null = 'u1') {
  const adminPath = require.resolve('../supabase/admin');
  const routePath = require.resolve('../../app/api/paper/reconciliation/route');
  const prev = require.cache[adminPath], prevRoute = require.cache[routePath];
  try {
    require.cache[adminPath] = { id: adminPath, filename: adminPath, loaded: true,
      exports: { getSupabaseAdmin: () => sb, resolveUserId: async () => userId } } as any;
    delete require.cache[routePath];
    return require(routePath).GET;
  } finally {
    if (prev) require.cache[adminPath] = prev; else delete require.cache[adminPath];
    if (prevRoute) require.cache[routePath] = prevRoute; else delete require.cache[routePath];
  }
}

/** 청산 한 줄 — 라우트가 DB에서 받는 모양 그대로 */
const row = (pnl: any) => ({ realized_pnl: pnl });

export function runPaperClosedWindowTests() {
  console.log('[모의 청산 창 — 창을 전체로 적지 않는다]');

  test('PAPER 대조: 열린 진입 수수료도 현금과 누적 비용에 포함한다', () => {
    const r = comparePaperLedger(ledgerAccount(), ledgerRows());
    eq(r.status, 'NO_DIFFERENCE_OBSERVED');
    eq(r.comparison?.expectedFromPositions.balance, 1006);
    eq(r.comparison?.expectedFromPositions.totalFees, 4);
    eq(r.comparison?.closedCount, 1); eq(r.comparison?.openCount, 1);
  });
  test('PAPER 대조: 오래된 수동 청산을 집계에서 누락한 차이를 보존한다 — 보정하지 않는다', () => {
    const a = ledgerAccount(), rows = ledgerRows();
    rows.push({ ...rows[0], id: 'historical-manual', entry_fee: 6.25084959375,
      exit_fee: 6.245060695052475, gross_pnl: -11.577797395052762, realized_pnl: -24.07370768385524 });
    const before = JSON.stringify({ a, rows });
    const r = comparePaperLedger(a, rows);
    eq(r.status, 'DIFFERENCE_OBSERVED');
    assert(Math.abs(r.comparison!.residual.totalPnl - 24.07370768385524) < 1e-9);
    assert(Math.abs(r.comparison!.residual.totalFees + 12.495910288802475) < 1e-9);
    eq(r.comparison!.residual.tradeCount, -1);
    eq(JSON.stringify({ a, rows }), before, '조회가 장부를 바꾸었다');
  });
  test('PAPER 대조: 실제 0거래·0비용과 소수 반올림 오차는 비교 가능하다', () => {
    const a = { ...ledgerAccount(), balance: 1000, total_pnl: 0, total_fees: 0, trade_count: 0, win_count: 0 };
    eq(comparePaperLedger(a, []).status, 'NO_DIFFERENCE_OBSERVED');
    eq(comparePaperLedger({ ...ledgerAccount(), balance: 1006 + 1e-8 }, ledgerRows()).status, 'NO_DIFFERENCE_OBSERVED');
  });
  test('PAPER 대조: 숫자 문자열은 읽고 null·빈칸·배열·불리언을 0/1로 적지 않는다', () => {
    eq(comparePaperLedger({ ...ledgerAccount(), balance: '1006' }, ledgerRows()).status, 'NO_DIFFERENCE_OBSERVED');
    for (const bad of [null, '', '  ', [], true, 'Infinity', '0x10']) {
      eq(comparePaperLedger({ ...ledgerAccount(), total_pnl: bad }, ledgerRows()).status, 'UNKNOWN');
      eq(comparePaperLedger(ledgerAccount(), [{ ...ledgerRows()[0], entry_fee: bad }]).status, 'UNKNOWN');
    }
  });
  test('PAPER 대조: 중복 ID·다른 소유자/계좌·미확인 상태를 합산하지 않는다', () => {
    const p = ledgerRows()[0];
    for (const rows of [[p, p], [{ ...p, user_id: 'other' }], [{ ...p, paper_account_id: 'challenge' }],
      [{ ...p, status: 'pending' }], [{ ...p, exit_fee: null }], [{ ...p, realized_pnl: null }]]) {
      eq(comparePaperLedger(ledgerAccount(), rows).status, 'UNKNOWN');
    }
  });
  test('PAPER 대조: 무효 횟수와 합계 오버플로를 통과시키지 않는다', () => {
    eq(comparePaperLedger({ ...ledgerAccount(), trade_count: 1.5 }, ledgerRows()).status, 'UNKNOWN');
    eq(comparePaperLedger({ ...ledgerAccount(), win_count: 2 }, ledgerRows()).status, 'UNKNOWN');
    const rows = ledgerRows().map(p => ({ ...p, entry_fee: 1e308 }));
    eq(comparePaperLedger(ledgerAccount(), rows).status, 'UNKNOWN');
  });
  test('PAPER 읽기 대조: 정확 계좌 필터·상한·전후 관측을 실제 조회 경로가 쓴다', async () => {
    const { sb, calls } = ledgerDb();
    const r = await readPaperLedgerComparison(sb, 'u1', 'a1');
    eq(r.status, 'NO_DIFFERENCE_OBSERVED'); eq(r.evidence.atomicSnapshot, false);
    eq(r.evidence.historicalRowsIncluded, true); assert(!!r.evidence.observedAt);
    eq(calls.length, 3);
    for (const c of calls) eq(c.filters.user_id, 'u1');
    eq(calls[1].filters.paper_account_id, 'a1');
    eq(calls[1].options.count, 'exact'); eq(calls[1].limit, PAPER_LEDGER_READ_LIMIT);
    eq(calls[0].filters.id, 'a1'); eq(calls[2].filters.id, 'a1');
    eq(calls[0].filters.is_default, true);
  });
  test('PAPER 읽기 대조: 서버 잘림·COUNT 누락·조회 오류를 정상 차이 0으로 적지 않는다', async () => {
    for (const options of [{ count: 1001 }, { count: 3 }, { count: null }, { count: 1.5 },
      { positionsError: { message: 'private-error' } }, { accountError: { message: 'private-error' } },
      { afterError: { message: 'private-error' } }, { throwRead: true }]) {
      const r = await readPaperLedgerComparison(ledgerDb(options).sb, 'u1', 'a1');
      eq(r.status, 'UNKNOWN'); eq(r.ok, false); eq(r.comparison, null);
      assert(!JSON.stringify(r).includes('private-'));
    }
  });
  test('PAPER 읽기 대조: 읽는 중 계좌 변경/소유권 불일치를 재시도나 보정 없이 멈춘다', async () => {
    for (const options of [{ after: { ...ledgerAccount(), balance: 1005 } },
      { after: { ...ledgerAccount(), updated_at: 'later' } },
      { account: { ...ledgerAccount(), user_id: 'other' } },
      { account: { ...ledgerAccount(), updated_at: null } }]) {
      const f = ledgerDb(options);
      eq((await readPaperLedgerComparison(f.sb, 'u1', 'a1')).status, 'UNKNOWN');
      assert(f.calls.length <= 3);
    }
  });
  test('PAPER 실제 GET: 인증 전 DB 조회 0·다른 장부 요청에 기본 계좌 폴백 없음', async () => {
    const f = ledgerDb();
    const request = (query = '') => ({ headers: { get: () => null }, nextUrl: new URL('https://fixture/api/paper/reconciliation' + query) });
    eq((await ledgerRoute(f.sb, null)(request('?userId=u1'))).status, 401); eq(f.calls.length, 0);
    eq((await ledgerRoute(f.sb)(request('?challengeId=c1'))).status, 400); eq(f.calls.length, 0);
    eq((await ledgerRoute(f.sb)(request('?paperAccountId=a1'))).status, 400); eq(f.calls.length, 0);
  });
  test('PAPER 실제 GET: 차이는 읽기 200/DIFFERENCE·불완전은 503/UNKNOWN·계좌 없음은 404', async () => {
    const request = { headers: { get: () => null }, nextUrl: new URL('https://fixture/api/paper/reconciliation') };
    const f = ledgerDb({ account: { ...ledgerAccount(), balance: 999 } });
    const response = await ledgerRoute(f.sb)(request);
    eq(response.status, 200); eq(response.headers.get('Cache-Control'), 'no-store');
    eq((await response.json()).status, 'DIFFERENCE_OBSERVED');
    const incomplete = await ledgerRoute(ledgerDb({ count: null }).sb)(request);
    eq(incomplete.status, 503); eq((await incomplete.json()).comparison, null);
    eq((await ledgerRoute(ledgerDb({ noAccount: true }).sb)(request)).status, 404);
  });

  test('창이 상한 미만이면 그 조회가 전체다 — 전체값을 적는다', () => {
    const s = paperClosedWindowStats([row(10), row(-4), row(6)], 20);
    eq(s.windowCount, 3);
    eq(s.closedCount, 3);
    eq(s.totalPnl, 12);
    eq(s.winRate, (2 / 3) * 100);
    eq(s.truncatedReason, null);
  });

  test('창이 상한에 닿으면 전체는 null — 창의 줄 수를 청산 횟수로 적지 않는다', () => {
    const s = paperClosedWindowStats([row(10), row(-4), row(6)], 3);
    eq(s.closedCount, null);
    eq(s.totalPnl, null);
    eq(s.winRate, null);
    assert(typeof s.truncatedReason === 'string' && s.truncatedReason.includes('최근 3건'),
      '전체값을 못 적은 이유를 적어야 한다');
  });

  test('전체가 null이어도 창의 값은 창의 이름으로 남는다 — 정보를 버리지 않는다', () => {
    const s = paperClosedWindowStats([row(10), row(-4), row(6)], 3);
    eq(s.windowCount, 3);
    eq(s.windowPnl, 12);
    eq(s.windowWinRate, (2 / 3) * 100);
  });

  test('이유는 전체 실현손익이 어디 있는지 가리킨다', () => {
    const s = paperClosedWindowStats([row(1)], 1);
    assert(String(s.truncatedReason).includes('account.totalPnl'),
      '전체를 모르면 어디를 읽어야 하는지 같이 적어야 한다');
  });

  test('실측 재현: 50건 중 최근 20건(전부 패배)을 받은 창은 −1000을 전체로 적지 않는다', () => {
    const windowRows = Array.from({ length: 20 }, () => row(-50));
    const s = paperClosedWindowStats(windowRows, PAPER_CLOSED_WINDOW);
    eq(s.windowPnl, -1000);     // 창의 사실
    eq(s.totalPnl, null);       // 전체는 이 조회로 모른다 (실제 장부는 +2000)
    eq(s.closedCount, null);    // 20을 청산 횟수로 적지 않는다
    eq(s.winRate, null);        // 0%는 확인된 사실이 아니다
  });

  test('못 읽은 손익이 섞이면 창 합계·창 승률도 null — 0으로 세거나 패배로 세지 않는다', () => {
    const s = paperClosedWindowStats([row(10), row(null), row(-4)], 20);
    eq(s.unknownPnlCount, 1);
    eq(s.windowPnl, null);
    eq(s.windowWinRate, null);
    // 창이 전체였더라도 못 읽은 줄이 있으면 전체 합계도 null이다.
    eq(s.totalPnl, null);
    eq(s.winRate, null);
    eq(s.closedCount, 3);       // 줄 수는 세어진 사실이다
    eq(s.truncatedReason, null);
  });

  test('청산 0건은 합계 0 · 승률 null — 0건의 승률은 0%가 아니다', () => {
    const s = paperClosedWindowStats([], 20);
    eq(s.windowCount, 0);
    eq(s.closedCount, 0);
    eq(s.totalPnl, 0);
    eq(s.winRate, null);
    eq(s.truncatedReason, null);
  });

  test('목록을 못 받으면(null·배열 아님) 0건으로 적지 않는다', () => {
    for (const bad of [null, undefined, 'rows' as any, {} as any]) {
      const s = paperClosedWindowStats(bad, 20);
      eq(s.windowCount, 0);
      // 줄이 없다는 것과 목록을 못 받았다는 것을 이 함수는 구분하지 않는다 —
      // 라우트가 그 앞에서 503으로 끊는다. 여기서는 상한을 못 읽는 쪽만 본다.
      eq(s.truncatedReason, null);
    }
  });

  test('상한을 못 읽으면 전체라고 단정하지 않는다', () => {
    for (const bad of [0, -1, NaN, Infinity, undefined as any, null as any, '20' as any]) {
      const s = paperClosedWindowStats([row(10)], bad as any);
      if (bad === undefined) {
        // 생략은 기본 상한(20)이다 — 못 읽은 것이 아니다.
        eq(s.closedCount, 1);
        eq(s.truncatedReason, null);
        continue;
      }
      eq(s.closedCount, null);
      eq(s.totalPnl, null);
      assert(String(s.truncatedReason).length > 0, `상한 ${String(bad)}: 이유를 적어야 한다`);
    }
  });

  test('줄 수가 상한을 넘으면 전체는 null', () => {
    const s = paperClosedWindowStats([row(1), row(1), row(1)], 2);
    eq(s.closedCount, null);
    eq(s.windowCount, 3);
  });

  test('상한은 라우트와 같은 상수 하나다', () => {
    eq(PAPER_CLOSED_WINDOW, 20);
    const s = paperClosedWindowStats(Array.from({ length: 20 }, () => row(1)));
    eq(s.closedCount, null);    // 기본 상한에 닿았다
    eq(s.windowCount, 20);
  });
}
