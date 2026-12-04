import { test, eq, assert } from '../../test/harness';
import { checkEventWindow, parseCalendarEventsRead, type EconEvent } from './eventGuard';
import { readFileSync } from 'node:fs';

export function runEventGuardTests() {
  console.log('[지표 회피 — 시각을 모르면 하루를 막는다]');

  const MIN = 60_000;
  const ev = (o: Partial<EconEvent>): EconEvent => ({
    id: 'x', title: 'CPI', impact: 'high', at: Date.now(), ...o,
  });

  // ── 시각을 아는 경우 ────────────────────────────────────
  test('발표 30분 전이면 막는다', () => {
    eq(checkEventWindow([ev({ at: Date.now() + 20 * MIN })]).blocked, true);
  });

  test('충분히 멀면 안 막는다', () => {
    eq(checkEventWindow([ev({ at: Date.now() + 5 * 60 * MIN })]).blocked, false);
  });

  test('발표 후 60분까지 막는다', () => {
    eq(checkEventWindow([ev({ at: Date.now() - 30 * MIN })]).blocked, true);
    eq(checkEventWindow([ev({ at: Date.now() - 90 * MIN })]).blocked, false);
  });

  test('중요도가 낮으면 기본값으로는 안 막는다', () => {
    eq(checkEventWindow([ev({ at: Date.now(), impact: 'medium' })]).blocked, false);
    eq(checkEventWindow([ev({ at: Date.now(), impact: 'medium' })], { minImpact: 'medium' }).blocked, true);
  });

  // ── 시각을 모르는 경우 ──────────────────────────────────
  //
  // FRED는 날짜만 준다. 시각을 지어내면(예: 8시 30분 ET) 서머타임까지 얽혀
  // 한 시간이 어긋나고, ±30분 창에서는 **정확히 발표 순간에 진입이 열린다.**

  test('시각을 모르는 일정은 그날 하루 전체를 막는다', () => {
    const now = Date.now();
    const midnight = Date.UTC(
      new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    // 0시로 저장돼 있어도 지금이 그날이면 막힌다
    const r = checkEventWindow([ev({ at: midnight, dayOnly: true })]);
    eq(r.blocked, true);
    assert(r.reason.includes('하루 전체'), r.reason);
  });

  test('다른 날이면 안 막는다', () => {
    const yesterday = Date.now() - 36 * 60 * MIN;
    const d0 = Date.UTC(
      new Date(yesterday).getUTCFullYear(), new Date(yesterday).getUTCMonth(), new Date(yesterday).getUTCDate());
    eq(checkEventWindow([ev({ at: d0, dayOnly: true })]).blocked, false);
  });

  test('하루짜리는 ±윈도우를 쓰지 않는다 — 0시 기준이면 정작 발표 때 안 막힌다', () => {
    // 예전 규칙(±30분)이라면 0시에서 12시간 떨어진 지금은 통과했을 것이다.
    const now = Date.now();
    const midnight = Date.UTC(
      new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    const asTimed = checkEventWindow([ev({ at: midnight })]);          // dayOnly 없음
    const asDay   = checkEventWindow([ev({ at: midnight, dayOnly: true })]);
    // 지금이 0시 직후가 아니라면 둘의 답이 달라야 한다
    if (now - midnight > 90 * MIN) {
      eq(asTimed.blocked, false);
      eq(asDay.blocked, true);
    }
  });

  // ── 응답 → 이벤트 ───────────────────────────────────────
  test('time_known=false만 하루 종일로 본다', () => {
    // 값이 없으면(옛 행·다른 공급자) 시각을 아는 것으로 둔다. 없는 값을
    // '모른다'로 읽으면 기존 일정이 전부 하루 종일 회피가 되어 매매가
    // 통째로 멈춘다.
    const [a, b, c] = parseCalendarEventsRead([
      { id: '1', title: 'A', impact: 'high', at: 1_700_000_000_000, time_known: false },
      { id: '2', title: 'B', impact: 'high', at: 1_700_000_000_000, time_known: true },
      { id: '3', title: 'C', impact: 'high', at: 1_700_000_000_000 },
    ]).events;
    eq(a.dayOnly, true);
    eq(b.dayOnly, false);
    eq(c.dayOnly, false);
  });

  test('시각을 못 만들면 버린다', () => {
    eq(parseCalendarEventsRead([{ id: '1', title: 'A' }]).events.length, 0);
    eq(parseCalendarEventsRead([{ id: '1', title: 'A', date: 'nope' }]).events.length, 0);
  });

  test('빈 입력에도 터지지 않는다', () => {
    eq(parseCalendarEventsRead(null as any).events.length, 0);
    eq(checkEventWindow([]).blocked, false);
  });

  // ── 버린 일정이 아무 데도 남지 않았다 ──────────────────────
  //
  // 2026-12-04 실측(기준 main `57736350`, 고영향 5건을 직접 넣고 실행):
  //
  //     받은 일정 5건 → 읽은 일정 1건 (조용히 사라진 4건)
  //     회피 판정: blocked=false  reason=회피 대상 지표 없음
  //
  // 게이트가 자기 이유에 **못 읽은 것을 "없음"으로 적었다.** 저장소
  // CLAUDE.md 가 금지한 그것이다 — "UNKNOWN을 0으로 적지 않는다.
  // 확인하지 못한 것은 통과가 아니다."

  test('★ 버린 일정 수를 돌려준다 — 판정은 그대로다', () => {
    const raw = [
      { id: '1', title: 'CPI', impact: 'high', date: '2026-12-04', time: '13:30' },
      { id: '2', title: 'FOMC', impact: 'high' },                       // 날짜 없음
      { id: '3', title: 'NFP', impact: 'high', date: 'nope' },          // 못 읽는 날짜
      { id: '4', title: 'PPI', impact: 'high', date: '2026-12-04', time: 'bad' },
      { id: '5', title: 'GDP', impact: 'high', date: null },
    ];
    const r = parseCalendarEventsRead(raw);
    eq(r.events.length, 1, '읽은 일정');
    eq(r.unreadable, 4, '버린 일정을 센다');
    eq(r.listUnreadable, false);
    // **버리는 판단은 하나도 바뀌지 않았다** — 바뀌면 회피 판정이 바뀐다.
    eq(r.events[0].title, 'CPI');
    eq(r.events[0].impact, 'high');
    eq(r.events[0].dayOnly, false);
  });

  test('★ 목록을 못 받은 것과 일정 0건을 구분한다', () => {
    // 앞은 "일정이 없다", 뒤는 "목록을 못 받았다". 뒤를 0건으로 적으면
    // 회피가 켜져 있는데 아무것도 막지 않는 상태가 정상으로 보인다.
    const empty = parseCalendarEventsRead([]);
    eq(empty.listUnreadable, false, '빈 배열은 받은 것이다');
    eq(empty.unreadable, 0);
    for (const bad of [null, undefined, 'nope', 5, { error: 'unauthorized' }] as any[]) {
      const r = parseCalendarEventsRead(bad);
      eq(r.listUnreadable, true, String(bad));
      eq(r.events.length, 0);
      eq(r.unreadable, 0, '버린 일정과 목록 미수신은 다른 숫자다');
    }
    // 예전 모양은 그대로 터지지 않는다
    eq(parseCalendarEventsRead(null as any).events.length, 0);
  });

  test('★ 읽은 일정의 회피 판정은 전과 같다 (대조군)', () => {
    const at = Date.now() + 20 * MIN;
    const raw = [{ id: '1', title: 'CPI', impact: 'high', at }];
    const r = parseCalendarEventsRead(raw);
    eq(r.unreadable, 0);
    eq(checkEventWindow(r.events, { beforeMin: 30, afterMin: 60, minImpact: 'high' }).blocked, true,
      '읽은 일정은 전과 똑같이 막는다');
  });

  test('★ AutoTradeEngine 이 이 숫자를 실제로 장부에 남긴다 (배선)', () => {
    // 모듈만 바꾸고 배선을 안 하면 CLAUDE.md 가 적어 둔 상습 고장이다.
    const code = readFileSync('src/components/AutoTradeEngine.tsx', 'utf8');
    assert(code.includes('parseCalendarEventsRead'), '정본 읽기를 부르지 않는다');
    assert(!/parseCalendarEvents\b(?!Read)/.test(code.split('eventGuard')[1] ?? ''),
      '예전 읽기가 남아 있으면 숫자가 버려진다');
    assert(code.includes('read.listUnreadable') && code.includes('read.unreadable'),
      '두 사실을 둘 다 보지 않는다');
    assert(/일정 목록을 받지 못했습니다/.test(code), '목록 미수신을 적지 않는다');
    assert(/발표 시각을 읽지 못해/.test(code), '버린 일정 수를 적지 않는다');
    assert(/회피 없이 진행했습니다/.test(code), '회피를 못 한 회차를 적지 않는다');
    // **두 게이트 모두** 빈 catch 가 돌아오지 않았는지 센다. 그것이 이
    // 결함의 가장 윗겹이고, 한쪽만 고치면 다른 쪽이 같은 자리로 돌아온다.
    // (`:45` 환율 대체값과 브라우저 알림의 빈 catch 는 삼키는 것이 맞아
    //  범위에 넣지 않는다 — 막는 판정이 아니다.)
    assert(/필터 없이 진행했습니다/.test(code), '레짐 게이트의 빈 catch 가 남아 있다');
    const after = code.split('경제지표 회피 게이트')[1] ?? '';
    const gates = after.split('live 모드: 실제 거래소 주문')[0];
    assert(gates.length > 0 && gates.length < after.length, '게이트 구간을 잘라내지 못했다');
    assert(!/\}\s*catch\s*\{\s*\}/.test(gates),
      '게이트 구간에 빈 catch 가 남아 있다 — 막는 판정을 조용히 건너뛴다');
  });
}
