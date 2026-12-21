// src/lib/risk/tradingHistory.test.ts
//
// 막으려는 것:
//  1. **청산을 진입으로 세는 것.** 그러면 손절을 걸 때마다 하루 상한이
//     줄어들고, 정리하려 할수록 못 정리하게 된다
//  2. 못 읽은 이력을 '진입 0회'로 채워, 조회가 흔들릴 때마다 상한이
//     통째로 열리는 것
//  3. 아무도 정하지 않은 규율을 기본값으로 켜서, 어느 날 갑자기
//     "오늘 진입 5/5회를 다 썼습니다"로 막는 것
//  4. 손익을 모르면서 연패 0회로 단정하는 것
//  5. **조회는 됐는데 어떤 줄을 못 읽은 경우.** 2번은 조회가 아예
//     실패한 경우를 막았지만, 조회가 성공하고 일부 줄의 `created_at`·
//     `status`만 못 읽히면 그 줄은 조용히 빠졌다 — 다섯 번 나간 날이
//     "두 번"으로 세어져 하루 상한이 그만큼 열렸다
import { test, assert, eq } from '../../test/harness';
import {
  collectTradingHistory, historyFromOrders, overtradingPolicyOf, utcDayStart, timeOf,
} from './tradingHistory';
import { overtradingGate } from './conviction';

const DAY = 86_400_000;
/** 2026-08-07 12:00 UTC */
const NOW = Date.UTC(2026, 7, 7, 12, 0, 0);

const order = (over: any = {}) => ({
  symbol: 'BTCUSDT', side: 'BUY', reduce_only: false, status: 'FILLED',
  created_at: new Date(NOW - 60_000).toISOString(),
  ...over,
});

export function runTradingHistoryTests() {
  console.log('[진입 이력 — 무엇을 세는가]');

  test('오늘 나간 진입만 센다', () => {
    const h = historyFromOrders([
      order(),
      order({ created_at: new Date(NOW - 2 * 60_000).toISOString() }),
      // 어제 것은 안 센다
      order({ created_at: new Date(NOW - DAY).toISOString() }),
    ], { nowMs: NOW });
    eq(h.entriesToday, 2);
  });

  test('청산은 진입이 아니다', () => {
    // 세면 손절을 걸 때마다 상한이 줄어든다 — 정리하려 할수록 못 정리한다.
    const h = historyFromOrders([
      order(), order({ reduce_only: true }), order({ reduce_only: true }),
    ], { nowMs: NOW });
    eq(h.entriesToday, 1);
  });

  test('안 나간 주문과 거부된 주문은 안 센다', () => {
    // 거부는 거래소가 이미 막은 것이다. 여기서 또 세면 두 번 벌한다.
    const h = historyFromOrders([
      order({ status: 'INTENT' }),
      order({ status: 'REJECTED' }),
      order({ status: 'FAILED' }),
      order({ status: 'SENT' }),
    ], { nowMs: NOW });
    eq(h.entriesToday, 1);
  });

  test('결과를 모르는 주문(UNKNOWN)은 센다', () => {
    // 나가긴 나갔다. 안 세면 응답을 못 받을 때마다 상한이 늘어난다.
    eq(historyFromOrders([order({ status: 'UNKNOWN' })], { nowMs: NOW }).entriesToday, 1);
  });

  test('시각을 못 읽은 행은 건너뛴다', () => {
    // 0으로 두면 1970년이 되어 쿨다운이 늘 지나 있다.
    const h = historyFromOrders([
      order({ created_at: null }), order({ created_at: '어제' }), order(),
    ], { nowMs: NOW });
    eq(h.entriesToday, 1);
    eq(timeOf(null), null);
    eq(timeOf('아무거나'), null);
  });

  test('미래 시각은 오늘로 안 센다', () => {
    eq(historyFromOrders([
      order({ created_at: new Date(NOW + 60_000).toISOString() }),
    ], { nowMs: NOW }).entriesToday, 0);
  });

  console.log('[진입 이력 — 종목 쿨다운]');

  test('같은 종목의 마지막 진입 시각을 찾는다', () => {
    const h = historyFromOrders([
      order({ created_at: new Date(NOW - 10 * 60_000).toISOString() }),
      order({ created_at: new Date(NOW - 3 * 60_000).toISOString() }),
      order({ symbol: 'ETHUSDT', created_at: new Date(NOW - 60_000).toISOString() }),
    ], { nowMs: NOW, symbol: 'BTCUSDT' });
    eq(h.lastEntryOnSymbolMs, NOW - 3 * 60_000, '가장 최근 것');
  });

  test('심볼을 안 주면 종목 쿨다운을 재지 않는다', () => {
    eq(historyFromOrders([order()], { nowMs: NOW }).lastEntryOnSymbolMs, null);
  });

  test('대소문자는 가리지 않는다', () => {
    const h = historyFromOrders([order({ symbol: 'btcusdt' })], { nowMs: NOW, symbol: 'BTCUSDT' });
    assert(h.lastEntryOnSymbolMs != null, '같은 종목인데 못 찾았다');
  });

  console.log('[진입 이력 — 모르는 것은 모른다고 한다]');

  test('연패는 여기서 안 만든다', () => {
    // live_orders에는 손익이 없다. 0으로 두면 '연패 없음'이 되는데
    // 그건 확인한 사실이 아니다. 연패는 lossStreakCheck가 본다.
    const h = historyFromOrders([order()], { nowMs: NOW });
    eq(h.consecutiveLosses, null);
    eq(h.lastLossMs, null);
  });

  test('빈 목록에도 터지지 않는다', () => {
    eq(historyFromOrders(null, { nowMs: NOW }).entriesToday, 0);
    eq(historyFromOrders([], { nowMs: NOW }).entriesToday, 0);
  });

  test('하루 경계는 UTC다 — 손실 한도와 같은 기준', () => {
    // 날짜 경계가 둘이면 "오늘 손실 한도는 안 걸렸는데 진입 상한은 걸린"
    // 설명할 수 없는 상태가 생긴다.
    eq(utcDayStart(NOW), Date.UTC(2026, 7, 7));
  });

  console.log('[진입 이력 — 정책은 켜야 돈다]');

  test('아무것도 안 정했으면 정책이 없다', () => {
    // 기본값으로 상한을 넣으면, 아무 설정도 안 한 사용자가 어느 날 갑자기
    // 막힌다. 아직 아무도 정하지 않은 규율은 규율이 아니다.
    eq(overtradingPolicyOf(() => undefined), null);
    eq(overtradingPolicyOf(() => ''), null);
  });

  test('하나만 정해도 켜진다', () => {
    const p = overtradingPolicyOf(k => (k === 'OVERTRADE_MAX_ENTRIES_PER_DAY' ? '5' : undefined));
    assert(p != null, '켜져야 한다');
    eq(p!.maxEntriesPerDay, 5);
    eq(p!.sameSymbolCooldownMin, null, '안 정한 것은 null이다');
  });

  test('0과 음수는 안 정한 것으로 본다', () => {
    // 0을 '상한 0회'로 읽으면 모든 진입이 막힌다.
    eq(overtradingPolicyOf(k => (k === 'OVERTRADE_MAX_ENTRIES_PER_DAY' ? '0' : undefined)), null);
    eq(overtradingPolicyOf(k => (k === 'OVERTRADE_SYMBOL_COOLDOWN_MIN' ? '-5' : undefined)), null);
  });

  test('연패 상한은 여기서 안 읽는다', () => {
    // lossStreakCheck가 이미 본다. 두 곳에서 같은 판정을 하면 언젠가
    // 서로 다른 답을 낸다.
    const p = overtradingPolicyOf(k => (k === 'OVERTRADE_SYMBOL_COOLDOWN_MIN' ? '30' : undefined));
    eq(p!.maxConsecutiveLosses, null);
  });

  console.log('[진입 이력 — 게이트와 맞물린다]');

  test('상한을 다 쓰면 막힌다', () => {
    const hist = historyFromOrders(
      [order(), order(), order()], { nowMs: NOW });
    const v = overtradingGate({ maxEntriesPerDay: 3 }, hist);
    eq(v.allowed, false);
    eq(v.blocked, 'DAILY_CAP');
    assert(v.reason.includes('3/3'), v.reason);
  });

  test('종목 쿨다운이 남아 있으면 막고, 언제 풀리는지 적는다', () => {
    const hist = historyFromOrders(
      [order({ created_at: new Date(NOW - 5 * 60_000).toISOString() })],
      { nowMs: NOW, symbol: 'BTCUSDT' });
    const v = overtradingGate({ sameSymbolCooldownMin: 30 }, hist);
    eq(v.allowed, false);
    eq(v.blocked, 'SYMBOL_COOLDOWN');
    eq(v.retryAtMs, NOW - 5 * 60_000 + 30 * 60_000);
  });

  test('정책이 없으면 아무것도 안 막는다', () => {
    const hist = historyFromOrders([order(), order(), order()], { nowMs: NOW });
    eq(overtradingGate(null, hist).allowed, true);
    eq(overtradingGate({}, hist).allowed, true);
  });

  console.log('[못 읽은 줄 — 빼기로 정한 것과 다르다]');

  test('시각을 못 읽은 줄을 진입으로 지어내지 않고, 세어서 보고한다', () => {
    // 못 읽은 줄을 "진입했다"로 세는 것도 사실을 지어내는 것이다.
    // 확인된 것만 세고, 못 읽은 수를 따로 말한다.
    const h = historyFromOrders([
      order(),
      order({ created_at: null }),
      order({ created_at: 'not-a-date' }),
      order({ created_at: {} }),
    ], { nowMs: NOW });
    eq(h.entriesToday, 1, '확인된 진입만');
    eq(h.unreadableRows, 3, '못 읽은 줄 수');
  });

  test('상태를 못 읽은 줄을 "거부"로 치지 않는다', () => {
    // 예전에는 String(null ?? '')가 빈 문자열이 되어 목록에 없는 상태처럼
    // 보였고, 거래소로 나간 주문이 안 나간 것으로 세어졌다.
    const h = historyFromOrders([
      order({ status: null }),
      order({ status: undefined }),
      order({ status: '   ' }),
      order({ status: {} }),
    ], { nowMs: NOW });
    eq(h.entriesToday, 0);
    eq(h.unreadableRows, 4);
  });

  test('줄 자체가 객체가 아니어도 세어진다', () => {
    const h = historyFromOrders([null, 'x', 7, order()] as any, { nowMs: NOW });
    eq(h.unreadableRows, 3);
    eq(h.entriesToday, 1);
  });

  test('읽은 뒤 빼기로 정한 줄은 못 읽은 줄이 아니다', () => {
    // 청산과 거부는 **읽고 나서** 세지 않기로 한 것이다. 이것까지
    // "못 읽었다"로 세면 정상 거래가 전부 막힌다.
    const h = historyFromOrders([
      order(),
      order({ reduce_only: true }),
      order({ status: 'REJECTED' }),
      order({ status: 'INTENT' }),
    ], { nowMs: NOW });
    eq(h.entriesToday, 1);
    eq(h.unreadableRows, 0);
  });

  test('못 읽은 줄이 있으면 하루 상한을 열린 채 통과시키지 않는다', () => {
    const h = historyFromOrders([order(), order({ created_at: null })], { nowMs: NOW });
    const v = overtradingGate({ maxEntriesPerDay: 3 }, h);
    eq(v.allowed, false);
    eq(v.blocked, 'UNREADABLE');
    assert(v.reason.includes('읽지 못'), v.reason);
  });

  test('못 읽은 줄이 있으면 종목 쿨다운도 통과가 아니다', () => {
    // 가장 최근 줄의 시각을 못 읽으면 "마지막 진입은 11시간 전"이 되어
    // 30분 쿨다운이 지나 있는 것처럼 보였다.
    const h = historyFromOrders([
      order({ created_at: 'broken' }),
      order({ created_at: new Date(NOW - 11 * 3_600_000).toISOString() }),
    ], { nowMs: NOW, symbol: 'BTCUSDT' });
    eq(overtradingGate({ sameSymbolCooldownMin: 30 }, h).allowed, false);
  });

  test('세는 상한이 꺼져 있으면 못 읽은 줄도 막지 않는다', () => {
    // **아무도 정하지 않은 규율을 강제하지 않는다.** 상한을 켜지 않은
    // 사용자가 조회 한 줄 때문에 막히면 그건 규율이 아니라 고장이다.
    const h = historyFromOrders([order({ created_at: null })], { nowMs: NOW });
    eq(overtradingGate(null, h).allowed, true);
    eq(overtradingGate({}, h).allowed, true);
    eq(overtradingGate({ maxEntriesPerDay: 0 }, h).allowed, true);
    // 손절 쿨다운은 줄을 세어 만든 값이 아니다 — 여기서 막지 않는다.
    eq(overtradingGate({ afterLossCooldownMin: 30 }, h).allowed, true);
  });

  test('지금 시각을 못 읽으면 1970년으로 계산하지 않는다', () => {
    // 예전에는 0이 되어 "28818720분 남았습니다"가 나오거나 쿨다운이
    // 늘 지나 있었다.
    const v = overtradingGate({ sameSymbolCooldownMin: 30 },
      { nowMs: null, lastEntryOnSymbolMs: NOW - 5 * 60_000, unreadableRows: 0 });
    eq(v.allowed, false);
    eq(v.blocked, 'UNREADABLE');
    assert(!/\d{7,}분/.test(v.reason), v.reason);
  });

  test('오늘 진입 수를 아예 못 읽으면 0으로 눕히지 않는다', () => {
    const v = overtradingGate({ maxEntriesPerDay: 3 },
      { nowMs: NOW, entriesToday: null, unreadableRows: 0 });
    eq(v.allowed, false);
    eq(v.blocked, 'UNREADABLE');
  });

  test('unreadableRows 를 안 넘긴 예전 호출은 그대로 동작한다', () => {
    // 하위 호환. 세어 보지 않은 것(undefined)과 0건(확인)은 다르다.
    eq(overtradingGate({ maxEntriesPerDay: 3 }, { nowMs: NOW, entriesToday: 1 }).allowed, true);
  });

  test('연패 자동중지가 못 읽음보다 먼저 걸린다', () => {
    // 여러 개가 동시에 걸리면 제일 심각한 것을 말해야 한다.
    const v = overtradingGate(
      { maxConsecutiveLosses: 3, maxEntriesPerDay: 1 },
      { nowMs: NOW, consecutiveLosses: 5, entriesToday: null, unreadableRows: 4 });
    eq(v.blocked, 'LOSS_STREAK');
  });

  const historySource = (data: unknown) => {
    const filters: [string, unknown][] = [];
    let exactCount = false;
    const query: any = {
      select: (_columns: string, options?: { count?: string }) => {
        exactCount = options?.count === 'exact';
        return query;
      },
      eq: (key: string, value: unknown) => { filters.push([key, value]); return query; },
      gte: () => query,
      order: () => query,
      limit: () => query,
      then: (resolve: any, reject: any) => Promise.resolve({ data, error: null,
        count: exactCount && Array.isArray(data) ? data.length : null }).then(resolve, reject),
    };
    return { sb: { from: () => query }, filters };
  };
  const readArgs = { userId: 'fixture-owner', connectionId: 'fixture-connection',
    symbol: 'BTCUSDT', nowMs: NOW };

  test('성공 응답이어도 주문 목록을 못 받으면 확인된 진입 0회가 아니다', async () => {
    for (const data of [null, undefined, {}, '[]', false, 0]) {
      const fixture = historySource(data);
      const read = await collectTradingHistory(fixture.sb, readArgs);
      eq(read.known, false, `목록이 아닌 응답: ${String(data)}`);
      assert(read.reason.length > 0, '조회 미확인 사유가 필요하다');
      // 실제 호출부처럼 known:false를 먼저 막는다. placeholder의 0은
      // 사실로 확인된 0이 아니므로 그 값으로 상한을 통과시키지 않는다.
      const allowed = read.known
        ? overtradingGate({ maxEntriesPerDay: 3 }, read.history).allowed : false;
      eq(allowed, false);
    }
  });

  test('확인된 빈 주문 배열은 0회이며 사용자와 연결 필터를 유지한다', async () => {
    const fixture = historySource([]);
    const read = await collectTradingHistory(fixture.sb, readArgs);
    eq(read.known, true);
    eq(read.history.entriesToday, 0);
    eq(read.history.unreadableRows, 0);
    eq(overtradingGate({ maxEntriesPerDay: 3 }, read.history).allowed, true);
    assert(fixture.filters.some(([k, v]) => k === 'user_id' && v === readArgs.userId));
    assert(fixture.filters.some(([k, v]) => k === 'connection_id' && v === readArgs.connectionId));
  });

  test('목록을 받았으면 정상 집계와 기존 행별 미확인 관문을 유지한다', async () => {
    const valid = await collectTradingHistory(historySource([order()]).sb, readArgs);
    eq(valid.known, true);
    eq(valid.history.entriesToday, 1);
    eq(valid.history.unreadableRows, 0);
    eq(overtradingGate({ maxEntriesPerDay: 1 }, valid.history).blocked, 'DAILY_CAP');
    const partial = await collectTradingHistory(
      historySource([order(), order({ created_at: 'broken' })]).sb, readArgs);
    eq(partial.known, true);
    eq(partial.history.entriesToday, 1);
    eq(partial.history.unreadableRows, 1);
    eq(overtradingGate({ maxEntriesPerDay: 3 }, partial.history).blocked, 'UNREADABLE');
  });
}
