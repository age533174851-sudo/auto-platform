// src/lib/portfolio/stats.test.ts
//
// 이 계산이 전략 점수의 **입력**이다. 여기서 틀리면 점수판은 멀쩡해 보이는
// 채로 엉뚱한 전략에 돈을 준다.
//
// 실수하기 쉬운 자리 셋:
//   · 최대 낙폭은 자산 곡선에서 잰다 (거래별 최대 손실이 아니다)
//   · 지는 거래가 없으면 손익비는 정의되지 않는다 (큰 수를 넣으면 1등이 된다)
//   · 자산을 모르면 낙폭·수익률은 null이다 (0을 넣으면 만점을 받는다)

import { test, eq, assert, close } from '../../test/harness';
import {
  aggregateStrategies, sharpeOf, paperRowToTrade, MIN_DAYS_FOR_SHARPE, type ClosedTrade,
  paperClosedRowView, paperClosedSummary,
} from './stats';
import { readClosedPaperRows } from './closedTradesRead';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

/** n일 전 청산 */
const t = (strategyId: string, pnl: number, daysAgo: number): ClosedTrade =>
  ({ strategyId, realizedPnl: pnl, closedAtMs: NOW - daysAgo * DAY });

const one = (rows: ClosedTrade[], equityUsd: number | null = 10_000) =>
  aggregateStrategies(rows, { nowMs: NOW, equityUsd })[0];

export function runStatsTests() {
  console.log('[통계 — 묶기]');

  test('전략별로 묶는다', () => {
    const r = aggregateStrategies([t('a', 10, 1), t('b', -5, 1), t('a', 20, 2)], { nowMs: NOW, equityUsd: 10_000 });
    eq(r.length, 2);
    eq(r[0].id, 'a');
    eq(r[0].trades, 2);
    eq(r[1].trades, 1);
  });

  test('전략 id가 없으면 manual로 묶는다 — 버리지 않는다', () => {
    const r = aggregateStrategies(
      [{ strategyId: null, realizedPnl: 5, closedAtMs: NOW }], { nowMs: NOW, equityUsd: 100 });
    eq(r[0].id, 'manual');
    eq(r[0].label, '수동 주문');
  });

  test('숫자가 아닌 행은 버린다 — 0으로 치면 승률·낙폭이 조용히 틀어진다', () => {
    const r = aggregateStrategies([
      t('a', 10, 1),
      { strategyId: 'a', realizedPnl: NaN, closedAtMs: NOW },
      { strategyId: 'a', realizedPnl: 5, closedAtMs: NaN },
    ] as any, { nowMs: NOW, equityUsd: 10_000 });
    eq(r[0].trades, 1);
  });

  test('빈 입력', () => {
    eq(aggregateStrategies([], { nowMs: NOW }).length, 0);
    eq(aggregateStrategies(null, { nowMs: NOW }).length, 0);
  });

  console.log('[통계 — 승률 · 손익비]');

  test('승률', () => {
    const s = one([t('a', 10, 3), t('a', 10, 2), t('a', -5, 1)]);
    close(s.winRatePct as number, 66.667, 0.01);
  });

  test('본전 거래는 승률의 분모에서 뺀다', () => {
    // 1승 1패 + 본전 2 → 50%. 본전을 패로 세면 25%가 된다
    const s = one([t('a', 10, 4), t('a', -10, 3), t('a', 0, 2), t('a', 0, 1)]);
    eq(s.winRatePct, 50);
    eq(s.trades, 4, '표본 수에서는 빼지 않는다');
  });

  test('손익비 = 평균이익 ÷ 평균손실', () => {
    const s = one([t('a', 30, 3), t('a', 10, 2), t('a', -10, 1)]);
    eq(s.payoffRatio, 2, '평균이익 20 ÷ 평균손실 10');
  });

  test('**지는 거래가 없으면 손익비는 null이다** — 큰 수를 넣으면 1등이 된다', () => {
    const s = one([t('a', 10, 3), t('a', 20, 2), t('a', 5, 1)]);
    eq(s.payoffRatio, null);
    eq(s.winRatePct, 100, '승률은 계산된다 — 이건 정의되는 값이다');
  });

  test('이기는 거래가 없어도 null', () => {
    eq(one([t('a', -10, 2), t('a', -5, 1)]).payoffRatio, null);
  });

  console.log('[통계 — 최대 낙폭은 자산 곡선에서]');

  test('연속 손실은 합쳐서 잰다 — 거래별 최대 손실이 아니다', () => {
    // 자산 1000에서 −10이 여덟 번 = −80 → 8%.
    // 거래별 최대 손실(10 → 1%)로 재면 8배 작게 나온다.
    const rows = Array.from({ length: 8 }, (_, i) => t('a', -10, 10 - i));
    const s = one(rows, 920);   // 지금 자산 920 = 시작 1000 − 80
    close(s.maxDrawdownPct as number, 8, 0.01);
  });

  test('고점 이후 되돌림을 잰다', () => {
    // 1000 → +200(1200, 고점) → −300(900). 낙폭 = 300/1200 = 25%
    const s = one([t('a', 200, 3), t('a', -300, 1)], 900);
    close(s.maxDrawdownPct as number, 25, 0.01);
  });

  test('계속 오르기만 하면 낙폭 0', () => {
    eq(one([t('a', 10, 3), t('a', 10, 2), t('a', 10, 1)], 1030).maxDrawdownPct, 0);
  });

  test('**자산을 모르면 낙폭은 null이다** — 0을 넣으면 만점을 받는다', () => {
    const s = one([t('a', -100, 2), t('a', -100, 1)], null);
    eq(s.maxDrawdownPct, null);
    eq(s.return30dPct, null);
    eq(s.sharpe, null);
    eq(s.winRatePct, 0, '자산과 무관한 값은 그대로 나온다');
  });

  test('누적손익이 지금 자산보다 크면(출금 등) 낙폭은 null', () => {
    // 지금 자산 50인데 누적이 +500 → 시작 자산이 음수가 된다
    eq(one([t('a', 500, 1)], 50).maxDrawdownPct, null);
  });

  console.log('[통계 — 최근 30일]');

  test('30일 안의 거래만 센다', () => {
    const s = one([t('a', 500, 60), t('a', 100, 10)], 10_600);
    // 최근 30일 손익 100, 30일 전 자산 10,500 → 약 0.952%
    close(s.return30dPct as number, 0.952, 0.01);
  });

  test('30일간 거래가 없으면 0%다 — 이건 모름이 아니라 관측이다', () => {
    eq(one([t('a', 500, 60)], 10_500).return30dPct, 0);
  });

  console.log('[통계 — 샤프]');

  test('거래일이 모자라면 숫자를 만들지 않는다', () => {
    const rows = Array.from({ length: 10 }, (_, i) => t('a', i % 2 ? 10 : -5, 10 - i));
    eq(one(rows, 10_000).sharpe, null, `${MIN_DAYS_FOR_SHARPE}일 미만`);
  });

  test('꾸준히 오르면 샤프가 높다', () => {
    const rows = Array.from({ length: 40 }, (_, i) => t('a', i % 4 === 0 ? -2 : 6, 40 - i));
    const s = one(rows, 10_000).sharpe as number;
    assert(s > 3, `${s}`);
  });

  test('같은 수익이라도 들쭉날쭉하면 샤프가 낮다', () => {
    const steady = Array.from({ length: 40 }, (_, i) => t('a', 5, 40 - i));
    const wild = Array.from({ length: 40 }, (_, i) => t('a', i % 2 ? 105 : -95, 40 - i));
    const a = one(steady, 10_000).sharpe as number;
    const b = one(wild, 10_000).sharpe as number;
    assert(a > b, `꾸준 ${a} vs 들쭉 ${b}`);
  });

  test('거래가 없던 날은 0인 날로 채운다 — 빼면 변동성이 실제보다 크게 나온다', () => {
    // 40일 동안 20일만 거래. 빈 날을 빼면 표본이 20개가 되고 분산이 커진다.
    const rows = Array.from({ length: 20 }, (_, i) => t('a', 5, 40 - i * 2));
    const s = one(rows, 10_000).sharpe;
    assert(s != null, '40일 구간이므로 계산돼야 한다');
  });

  test('변동이 0이면 null — 무한대를 만들지 않는다', () => {
    eq(sharpeOf([t('a', 0, 30), t('a', 0, 1)], 10_000, 20), null);
  });

  test('시작 자산이 없거나 0 이하면 null', () => {
    eq(sharpeOf([t('a', 5, 30)], null, 20), null);
    eq(sharpeOf([t('a', 5, 30)], 0, 20), null);
  });

  console.log('[통계 — DB 행 변환]');

  test('paper_positions 행을 옮긴다', () => {
    const r = paperRowToTrade({
      strategy_id: 'demo-runner', realized_pnl: '12.5',
      closed_at: new Date(NOW).toISOString(),
    });
    eq(r?.strategyId, 'demo-runner');
    eq(r?.realizedPnl, 12.5);
    eq(r?.closedAtMs, NOW);
  });

  test('손익이나 청산 시각이 없으면 버린다 — 아직 안 닫힌 포지션이다', () => {
    eq(paperRowToTrade({ strategy_id: 'a', realized_pnl: null, closed_at: null }), null);
    eq(paperRowToTrade({ strategy_id: 'a', realized_pnl: 5, closed_at: null }), null);
  });

  test('닫혔는데 손익이 비어 있으면 0원 거래가 아니라 버린다 — 모르는 것을 0으로 적지 않는다', () => {
    // Number(null) === 0, Number('') === 0. 그대로 두면 손익을 모르는 거래가
    // "본전 거래 1건"이 되어 거래 수(점수의 표본)를 부풀린다.
    const at = new Date(NOW).toISOString();
    eq(paperRowToTrade({ strategy_id: 'a', realized_pnl: null, closed_at: at }), null);
    eq(paperRowToTrade({ strategy_id: 'a', realized_pnl: undefined, closed_at: at }), null);
    eq(paperRowToTrade({ strategy_id: 'a', realized_pnl: '', closed_at: at }), null);
    eq(paperRowToTrade({ strategy_id: 'a', realized_pnl: '  ', closed_at: at }), null);
    // 진짜 0은 관측이다 — 버리지 않는다.
    eq(paperRowToTrade({ strategy_id: 'a', realized_pnl: 0, closed_at: at })?.realizedPnl, 0);
    eq(paperRowToTrade({ strategy_id: 'a', realized_pnl: '0', closed_at: at })?.realizedPnl, 0);
  });

  console.log('[통계 — /api/paper/positions 최근 청산]');

  const AT = new Date(NOW).toISOString();
  const row = (realized_pnl: unknown, extra: Record<string, unknown> = {}) => ({
    symbol: 'BTCUSDT', side: 'LONG', exit_reason: 'TP',
    fill_price: 100, exit_price: 110, realized_pnl, pnl_pct: 10, closed_at: AT, ...extra,
  });

  test('최근 청산 줄: 손익을 못 읽었으면 0원(본전)이 아니라 null이다', () => {
    // 화면(MockAutoTrade "최근 청산")은 null을 "확인 불가"로, 0을 "+0.00 USDT"로 그린다.
    eq(paperClosedRowView(row(null)).realizedPnl, null);
    eq(paperClosedRowView(row('')).realizedPnl, null);
    eq(paperClosedRowView(row(undefined)).realizedPnl, null);
    eq(paperClosedRowView(row('abc')).realizedPnl, null);
    eq(paperClosedRowView(row(5, { pnl_pct: null })).pnlPct, null);
    eq(paperClosedRowView(row(5, { exit_price: null })).exitPrice, null);
    eq(paperClosedRowView(row(5, { fill_price: '' })).fillPrice, null);
  });

  test('최근 청산 줄: 읽힌 값은 그대로 — 진짜 0은 관측이다', () => {
    const v = paperClosedRowView(row('0'));
    eq(v.realizedPnl, 0);
    eq(v.symbol, 'BTCUSDT');
    eq(v.side, 'LONG');
    eq(v.exitReason, 'TP');
    eq(v.fillPrice, 100);
    eq(v.exitPrice, 110);
    eq(v.pnlPct, 10);
    eq(v.closedAt, AT);
    eq(paperClosedRowView(row(-3.5)).realizedPnl, -3.5);
  });

  test('요약: 손익을 못 읽은 줄이 있으면 합계·승률은 null — 0으로 세거나 패배로 세지 않는다', () => {
    const s = paperClosedSummary([row(10), row(null), row(-4)]);
    eq(s.closedCount, 3);
    eq(s.unknownPnlCount, 1);
    eq(s.totalPnl, null);
    eq(s.winRate, null);
  });

  test('요약: 전부 읽히면 합계·승률을 낸다', () => {
    const s = paperClosedSummary([row(10), row(0), row(-4), row('6')]);
    eq(s.closedCount, 4);
    eq(s.unknownPnlCount, 0);
    eq(s.totalPnl, 12);
    eq(s.winRate, 50);
  });

  test('요약: 청산이 없으면 합계 0 · 승률 null — 0건의 승률은 0%가 아니다', () => {
    const s = paperClosedSummary([]);
    eq(s.closedCount, 0);
    eq(s.totalPnl, 0);
    eq(s.winRate, null);
  });
  // ── 청산 기록 읽기: 서버 행 상한에 잘린 것을 전부로 적지 않는다 ──
  //
  // 배분 라우트는 `.order(asc).limit(5000)` 한 번으로 읽었다. Supabase는
  // 한 응답을 1000행으로 자른다(`paperBotPerf.ts`가 이미 그 상한을 다룬다).
  // 그러면 180일 안에 청산이 1000건을 넘는 순간 **가장 최근 거래부터**
  // 조용히 빠지고, 배분표는 경고 없이 옛 성적으로 돈을 나눈다.
  console.log('[통계 — 청산 기록 읽기]');

  /** PostgREST처럼 한 응답을 `cap`행으로 자르는 가짜 */
  const fakeSb = (all: any[], cap = 1000, failAt: number | null = null,
    afterRead?: (call: number, all: any[]) => void) => {
    let calls = 0;
    const orders: Array<{ column: string; ascending: boolean }> = [];
    const ranges: number[][] = [];
    const sb: any = {
      from(table: string) {
        eq(table, 'paper_positions');
        const f: Record<string, any> = {};
        let gte: string | null = null;
        let lo = 0, hi = Infinity;
        const q: any = {
          select: () => q,
          eq: (k: string, v: any) => { f[k] = v; return q; },
          gte: (_k: string, v: string) => { gte = v; return q; },
          order: (column: string, options: { ascending: boolean }) => {
            orders.push({ column, ascending: options.ascending }); return q;
          },
          limit: (n: number) => { hi = n - 1; return q; },
          range: (a: number, b: number) => { lo = a; hi = b; ranges.push([a, b]); return q; },
          then: (res: any, rej: any) => {
            const n = calls++;
            if (failAt != null && n === failAt) {
              return Promise.resolve({ data: null, error: { message: 'boom' } }).then(res, rej);
            }
            const rows = all
              .filter(r => r.user_id === f.user_id && r.paper_account_id === f.paper_account_id
                && r.status === f.status && (gte == null || r.closed_at >= gte))
              .sort((a, b) => (a.closed_at < b.closed_at ? -1 : a.closed_at > b.closed_at ? 1
                : String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
            const end = Math.min(hi + 1, rows.length, lo + cap);
            const data = rows.slice(lo, end);
            afterRead?.(n, all);
            return Promise.resolve({ data, error: null }).then(res, rej);
          },
        };
        return q;
      },
      get calls() { return calls; },
      get orders() { return orders; },
      get ranges() { return ranges; },
    };
    return sb;
  };
  const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: `p${String(i).padStart(6, '0')}`,
    user_id: 'u1', paper_account_id: 'acc1', status: 'closed', strategy_id: 's',
    realized_pnl: 1,
    closed_at: new Date(NOW - (n - i) * 60_000).toISOString(),
  }));
  const Q = { userId: 'u1', accountId: 'acc1', sinceIso: new Date(NOW - 180 * DAY).toISOString() };

  test('1000행 상한을 넘는 청산 기록도 **최근 거래까지** 전부 읽는다', async () => {
    const all = rowsOf(2500);
    const r = await readClosedPaperRows(fakeSb(all), Q);
    assert(r.ok && r.rows != null, '읽기 실패');
    const rows = r.rows as any[];
    eq(rows.length, 2500, `상한에 잘렸다: ${rows.length}건`);
    eq(rows[rows.length - 1].closed_at, all[all.length - 1].closed_at, '가장 최근 거래가 빠졌다');
  });

  test('서버 상한이 페이지보다 작아도(500) 끝으로 오인하지 않는다', async () => {
    const r = await readClosedPaperRows(fakeSb(rowsOf(1700), 500), Q);
    assert(r.ok, '읽기 실패');
    eq(r.rows?.length, 1700);
  });

  test('딱 한 페이지(1000건)여도 하나도 빼지 않는다', async () => {
    const r = await readClosedPaperRows(fakeSb(rowsOf(1000)), Q);
    assert(r.ok, '읽기 실패');
    eq(r.rows?.length, 1000);
  });

  test('중간 페이지가 실패하면 **앞 페이지만으로 ok를 주지 않는다**', async () => {
    const r = await readClosedPaperRows(fakeSb(rowsOf(2500), 1000, 1), Q);
    eq(r.ok, false, '부분 기록을 완전한 기록으로 돌려줬다');
    eq(r.rows, null, '실패인데 앞 페이지를 쥐여 줬다');
  });

  test('상한(maxRows)을 넘으면 잘린 채 배분하지 않도록 ok:false + truncated', async () => {
    const r = await readClosedPaperRows(fakeSb(rowsOf(2500)), { ...Q, maxRows: 2000 });
    eq(r.ok, false);
    eq(r.truncated, true);
    eq(r.rows, null);
  });

  test('기록이 없으면 빈 목록 ok — 없음은 관측이다', async () => {
    const r = await readClosedPaperRows(fakeSb([]), Q);
    assert(r.ok);
    eq(r.rows?.length, 0);
  });

  test('다른 계좌·열린 포지션은 섞지 않는다', async () => {
    const all = [...rowsOf(3),
      { ...rowsOf(1)[0], id: 'x1', paper_account_id: 'acc2' },
      { ...rowsOf(1)[0], id: 'x2', status: 'open' }];
    const r = await readClosedPaperRows(fakeSb(all), Q);
    assert(r.ok);
    eq(r.rows?.length, 3);
  });

  test('같은 청산 시각 앞에 행이 삽입돼 페이지가 겹치면 부분 기록을 반환하지 않는다', async () => {
    const at = new Date(NOW).toISOString();
    const all = ['b', 'c', 'd', 'e'].map(id => ({ ...rowsOf(1)[0], id, closed_at: at }));
    const sb = fakeSb(all, 2, null, (n, records) => {
      if (n === 0) records.unshift({ ...records[0], id: 'a', realized_pnl: 100 });
    });
    const r = await readClosedPaperRows(sb, { ...Q, pageSize: 2 });
    eq(r.ok, false, '중복/누락이 생긴 조회를 완전한 기록으로 인정했다');
    eq(r.rows, null, '중복 행을 제거한 앞 페이지만으로 계속 배분하지 않는다');
    eq(r.truncated, false); assert(!!r.reason, '조회 실패 근거를 남긴다');
    eq(sb.calls, 2, '이미 겹친 페이지 뒤로 더 읽지 않는다');
    eq(JSON.stringify(sb.ranges), '[[0,1],[2,3]]');
    eq(JSON.stringify(sb.orders), JSON.stringify(Array.from({ length: 2 }, () => [
      { column: 'closed_at', ascending: true }, { column: 'id', ascending: true },
    ]).flat()));
  });

  test('한 페이지 안의 중복 ID도 합산하지 않고 실패한다', async () => {
    const row = rowsOf(1)[0];
    const sb = fakeSb([row, { ...row }]);
    const r = await readClosedPaperRows(sb, Q);
    eq(r.ok, false); eq(r.rows, null); eq(sb.calls, 1);
  });

  test('행 ID를 못 읽으면 중복 여부를 확인했다고 보고하지 않는다', async () => {
    for (const id of [null, undefined, '', ' ']) {
      const sb = fakeSb([{ ...rowsOf(1)[0], id }]);
      const r = await readClosedPaperRows(sb, Q);
      eq(r.ok, false); eq(r.rows, null); eq(sb.calls, 1);
    }
  });

  test('같은 청산 시각이라도 고유 ID 네 행은 모두 보존한다', async () => {
    const all = ['b', 'c', 'd', 'e'].map(id => ({ ...rowsOf(1)[0], id, closed_at: new Date(NOW).toISOString() }));
    const sb = fakeSb(all, 2);
    const r = await readClosedPaperRows(sb, { ...Q, pageSize: 2 });
    eq(r.ok, true); eq(r.rows?.map(row => row.id).join(','), 'b,c,d,e');
    eq(r.rows?.reduce((sum, row) => sum + row.realized_pnl, 0), 4);
    eq(sb.calls, 3);
  });
}
