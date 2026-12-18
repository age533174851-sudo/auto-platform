// src/lib/risk/eventGuard.ts
// 경제지표 회피 — CPI/FOMC/NFP 등 고영향 지표 발표 전후 거래 중지
//
// 발표 시각 기준 ±윈도우(기본 발표 전 30분 ~ 발표 후 60분) 동안 진입 차단

export interface EconEvent {
  id: string;
  title: string;
  impact: 'high' | 'medium' | 'low';
  // 발표 시각 (epoch ms). 캘린더 API가 date+time 주면 변환
  at: number;
  /**
   * **시각을 모르고 날짜만 아는 일정.**
   *
   * FRED(연준)는 무료지만 날짜만 준다. 그때 '보통 8시 30분 ET'를 넣고 싶어
   * 지는데, 그건 추측이고 서머타임까지 얽히면 한 시간이 어긋난다. 회피 창이
   * ±30분이면 **정확히 발표 순간에 진입이 열려 있다** — 회피가 없는 것보다
   * 나쁘다. 있다고 믿기 때문이다.
   *
   * 그래서 시각을 지어내지 않고 이 표시를 단다. 아래 판정은 이런 일정을
   * **그날(UTC) 전체**로 본다. 더 많이 막고, 덜 막는 일은 없다.
   */
  dayOnly?: boolean;
}

export interface EventGuardResult {
  blocked: boolean;
  reason: string;
  event?: { title: string; minutesUntil: number };
}

// 고영향 지표 발표 윈도우 안에 있는지 체크
export function checkEventWindow(
  events: EconEvent[],
  opts?: { beforeMin?: number; afterMin?: number; minImpact?: 'high' | 'medium' },
): EventGuardResult {
  const now = Date.now();
  const beforeMin = opts?.beforeMin ?? 30;
  const afterMin  = opts?.afterMin ?? 60;
  const minImpact = opts?.minImpact ?? 'high';

  const impactRank = { high: 3, medium: 2, low: 1 };
  const threshold = impactRank[minImpact];

  for (const ev of events) {
    if (impactRank[ev.impact] < threshold) continue;

    // 시각을 모르는 일정은 **그날 하루 전체**가 회피 구간이다.
    // ±윈도우를 쓰면 0시 기준이 되어 정작 발표 시각에는 안 막힌다.
    if (ev.dayOnly) {
      const d0 = Date.UTC(
        new Date(ev.at).getUTCFullYear(),
        new Date(ev.at).getUTCMonth(),
        new Date(ev.at).getUTCDate());
      if (now >= d0 && now < d0 + 86_400_000) {
        return {
          blocked: true,
          reason: `${ev.title} 발표일 — 시각을 몰라 하루 전체를 회피합니다`,
          event: { title: ev.title, minutesUntil: 0 },
        };
      }
      continue;
    }

    const diffMin = (ev.at - now) / 60000;   // 양수=발표 전, 음수=발표 후
    // 발표 전 beforeMin 이내 OR 발표 후 afterMin 이내
    if (diffMin <= beforeMin && diffMin >= -afterMin) {
      return {
        blocked: true,
        reason: diffMin >= 0
          ? `${ev.title} 발표 ${Math.round(diffMin)}분 전 — 거래 중지`
          : `${ev.title} 발표 후 ${Math.round(-diffMin)}분 — 거래 중지`,
        event: { title: ev.title, minutesUntil: Math.round(diffMin) },
      };
    }
  }
  return { blocked: false, reason: '회피 대상 지표 없음' };
}

/**
 * 일정 목록을 읽은 결과. **버린 것을 세어 함께 돌려준다.**
 *
 * 이 읽기는 시각을 못 읽은 일정을 버린다. 버리는 것
 * 자체는 옳다 — 비교할 시각이 없으면 회피 창을 만들 수 없고, 못 읽은
 * 일정을 '하루 종일 회피'로 올리면 쓰레기 한 줄이 매매를 통째로 멈춘다.
 *
 * 틀린 것은 **그 사실이 아무 데도 남지 않는다**는 것이다. 2026-12-04 실측
 * (기준 main `57736350`, 고영향 5건을 넣고 직접 실행):
 *
 *     받은 일정 5건 → 읽은 일정 1건 (조용히 사라진 4건)
 *     회피 판정: blocked=false  reason=회피 대상 지표 없음
 *
 * 게이트가 자기 이유에 **못 읽은 것을 "없음"으로 적는다.** 저장소
 * `CLAUDE.md`가 금지한 그것이다 — "UNKNOWN을 0으로 적지 않는다. 확인하지
 * 못한 것은 통과가 아니다."
 *
 * 이 읽기는 **버리는 판단을 바꾸지 않는다.** 숫자를 돌려줄 자리를 만들어서,
 * 부르는 쪽이 "회피 대상 없음"과 "확인하지 못했음"을 구분할 수 있게 한다.
 *
 * **얇은 겉껍데기(`parseCalendarEvents`)를 남기지 않았다.** `check-wiring`이
 * 그것을 "돈 경로에 아무도 부르지 않는 판정 함수"로 잡았고, 그 지적이
 * 옳다 — 같은 판정이 두 이름으로 있으면 언젠가 한쪽만 고쳐진다.
 */
export interface CalendarRead {
  events: EconEvent[];
  /** 받았지만 시각을 읽지 못해 회피 판정에 넣지 못한 일정 수 */
  unreadable: number;
  /** 애초에 목록을 받지 못했다 (배열이 아니다). `unreadable`과 다른 사실이다 */
  listUnreadable: boolean;
}

/** 일정 목록을 읽고 **버린 수까지** 돌려준다 */
export function parseCalendarEventsRead(raw: any): CalendarRead {
  // `[]`와 "배열이 아니다"는 다른 사실이다. 앞은 일정이 없는 것이고
  // 뒤는 목록을 못 받은 것이다 — 뒤를 '일정 0건'으로 적으면 회피가
  // 켜져 있는데 아무것도 막지 않는 상태가 정상으로 보인다.
  if (!Array.isArray(raw)) return { events: [], unreadable: 0, listUnreadable: true };
  const out: EconEvent[] = [];
  let unreadable = 0;
  for (const e of raw) {
    // date(YYYY-MM-DD) + time(HH:MM) → epoch
    let at = 0;
    // **시각을 받았는가.** 받은 적이 없으면 아래에서 하루 단위로 돌린다.
    let timeGiven = false;
    if (e.at) { at = e.at; timeGiven = true; }
    else if (e.date && e.time) {
      const dt = new Date(`${e.date}T${e.time}:00`);
      at = dt.getTime();
      timeGiven = true;
    } else if (e.date) {
      // 날짜만 왔다. `new Date('2026-12-19')`는 그날 0시 UTC다 — 그 자정은
      // 공급자가 준 값이 아니라 파서가 채운 값이다. 점 이벤트로 쓰면
      // ±30분 창이 자정에 걸려 **정작 발표 시각에는 열려 있다.**
      at = new Date(e.date).getTime();
    }
    // 버리는 판단은 그대로다. **버렸다는 사실만 센다.**
    if (!at || isNaN(at)) { unreadable++; continue; }
    // `time_known === false`만 하루 종일로 본다. 값이 없으면(옛 행·다른
    // 공급자) 시각을 아는 것으로 둔다 — 없는 값을 '모른다'로 읽으면
    // 기존 일정이 전부 하루 종일 회피가 되어 매매가 통째로 멈춘다.
    //
    // 다만 **시각 칸 자체가 없던 행**은 그 판단의 대상이 아니다. 행이
    // 스스로 "시각을 준 적 없다"고 말하고 있으므로 표시를 기다릴 것이
    // 없다. 시각을 받은 행은 그대로 점 이벤트로 남는다 — 위 걱정대로
    // 전부 하루 종일이 되지는 않는다.
    const dayOnly = e.dayOnly === true || e.time_known === false || !timeGiven;
    out.push({
      id: e.id || '', title: e.title || '경제지표',
      impact: e.impact || 'medium', at, dayOnly,
    });
  }
  return { events: out, unreadable, listUnreadable: false };
}
