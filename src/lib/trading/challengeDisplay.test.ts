// src/lib/trading/challengeDisplay.test.ts
//
// **UI가 동결된 사유를 뒤집지 못하게 고정한다.**
//
// 제일 중요한 것: 목표를 달성한 뒤 강제청산 손실로 최종 잔고가 목표 아래로
// 내려가도 **달성은 달성이다.** DB가 애써 얼려 둔 사실을 화면이 다시
// 판단하면 사용자는 달성한 챌린지를 실패로 본다.
import { test, eq, assert } from '../../test/harness';
import {
  challengeStatusView, intentTone, challengeProgressPct, challengeDaysLeft,
} from './challengeDisplay';
import { CLOSE_INTENTS } from '../engine/paperChallenge';

export function runChallengeDisplayTests() {
  // ── 동결 의미 보존 ──
  test('★ 잔고가 목표 아래여도 TARGET_REACHED는 성공으로 표시된다', () => {
    const v = challengeStatusView({ status: 'CLOSED', terminalStatus: 'TARGET_REACHED' });
    eq(v.tone, 'WIN');
    eq(v.intentLabel, '목표 달성');
    assert(!/실패/.test(v.detail), '달성인데 실패라고 적었습니다');
  });

  test('★ 표시 함수에 잔고를 넣을 자리가 없다 — 통로 자체를 없앴다', () => {
    const v = challengeStatusView({
      status: 'CLOSED', terminalStatus: 'TARGET_REACHED',
      // 잔고를 억지로 넣어도 판정이 바뀌지 않는다
      balance: 1, initialEquity: 10000, targetEquity: 12000,
    } as any);
    eq(v.tone, 'WIN');
  });

  test('최종 사유가 있으면 그것이 정본이다 (close_intent보다 우선)', () => {
    const v = challengeStatusView({
      status: 'CLOSED', closeIntent: 'CANCELLED', terminalStatus: 'TARGET_REACHED',
    });
    eq(v.intentLabel, '목표 달성');
  });

  // ── 사유의 성격 ──
  test('달성은 성공, 실패선은 실패, 만료·취소는 중립이다', () => {
    eq(intentTone('TARGET_REACHED'), 'WIN');
    eq(intentTone('FAILED'), 'LOSS');
    eq(intentTone('EXPIRED'), 'NEUTRAL');
    eq(intentTone('CANCELLED'), 'NEUTRAL');
  });

  test('★ 모르는 사유를 성공으로도 실패로도 적지 않는다', () => {
    for (const v of ['WAT', 'target_reached', 'SUCCESS']) {
      eq(intentTone(v), 'UNKNOWN');
    }
  });

  test('083의 사유 네 가지에 전부 이름이 있다', () => {
    for (const i of CLOSE_INTENTS) {
      const v = challengeStatusView({ status: 'CLOSED', terminalStatus: i });
      assert(v.intentLabel != null && !/알 수 없는/.test(v.intentLabel),
        `${i}에 이름이 없습니다`);
    }
  });

  // ── 상태 ──
  test('★ 주문은 RUNNING에서만 열린다', () => {
    eq(challengeStatusView({ status: 'RUNNING' }).ordersAllowed, true);
    for (const s of ['READY', 'CLOSING', 'CLOSED', 'WAT', '', null]) {
      eq(challengeStatusView({ status: s as any }).ordersAllowed, false);
    }
  });

  test('모르는 상태는 모른다고 적는다', () => {
    const v = challengeStatusView({ status: 'PAUSED' });
    eq(v.tone, 'UNKNOWN');
    assert(/알 수 없음/.test(v.label), '모르는 상태를 아는 것처럼 적었습니다');
  });

  test('정리 중에도 이미 정해진 사유를 보여 준다', () => {
    const v = challengeStatusView({ status: 'CLOSING', closeIntent: 'TARGET_REACHED' });
    eq(v.tone, 'WIN');
    assert(/목표 달성/.test(v.detail), '정리 중 사유가 안 보입니다');
  });

  // ── 진행률 (표시 전용) ──
  test('진행률은 0~100으로 자른다 — 성적이 아니라 막대다', () => {
    // 입력이 `balance`(현금) → `netPnl`(거래로 번 돈)으로 바뀌었다. 이 시험이
    // 고정하려던 것(클램프)은 그대로다 — 아래 ⑧이 왜 바꿨는지 적는다.
    eq(challengeProgressPct({ netPnl: 1000, initialEquity: 10000, targetEquity: 12000 }), 50);
    eq(challengeProgressPct({ netPnl: 89999, initialEquity: 10000, targetEquity: 12000 }), 100);
    eq(challengeProgressPct({ netPnl: -9999, initialEquity: 10000, targetEquity: 12000 }), 0);
  });

  test('★ 못 읽은 값이 있으면 0%가 아니라 null이다', () => {
    eq(challengeProgressPct({ netPnl: null, initialEquity: 10000, targetEquity: 12000 }), null);
    eq(challengeProgressPct({ netPnl: 1000, initialEquity: null, targetEquity: 12000 }), null);
    eq(challengeProgressPct({ netPnl: 1000, initialEquity: 10000, targetEquity: null }), null);
  });

  test('목표가 시작금 이하이면 진행률을 만들지 않는다 — 0으로 나누지 않는다', () => {
    eq(challengeProgressPct({ netPnl: 1000, initialEquity: 10000, targetEquity: 10000 }), null);
    eq(challengeProgressPct({ netPnl: 1000, initialEquity: 10000, targetEquity: 9000 }), null);
  });

  // ── 남은 기간 ──
  test('남은 기간을 못 읽으면 0일로 적지 않는다', () => {
    eq(challengeDaysLeft(null, undefined, 'RUNNING'), null);
    eq(challengeDaysLeft('', undefined, 'RUNNING'), null);
    eq(challengeDaysLeft('not a date', undefined, 'RUNNING'), null);
  });

  test('지난 기간은 0일이다 (음수로 적지 않는다)', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    eq(challengeDaysLeft('2026-05-01T00:00:00.000Z', now, 'RUNNING'), 0);
    eq(challengeDaysLeft('2026-06-11T00:00:00.000Z', now, 'RUNNING'), 10);
  });

  test('★ 끝난 챌린지에는 "남은 기간"이 없다 — 30일 중 3일째 취소해도 27일 남음으로 적지 않는다', () => {
    // 취소·실패선·목표 달성은 기간보다 먼저 끝난다. 그때 ends_at은 여전히
    // 미래이므로, 상태를 안 보면 "종료 · 27일 남음"이 한 카드에 같이 뜬다.
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const endsAt = '2026-06-28T00:00:00.000Z';
    eq(challengeDaysLeft(endsAt, now, 'CLOSED'), null);
    eq(challengeDaysLeft(endsAt, now, 'CLOSING'), null);
  });

  test('남은 기간은 시작 전·진행 중에만 센다 — 모르는 상태에서는 적지 않는다', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const endsAt = '2026-06-28T00:00:00.000Z';
    eq(challengeDaysLeft(endsAt, now, 'RUNNING'), 27);
    eq(challengeDaysLeft(endsAt, now, 'READY'), 27);
    eq(challengeDaysLeft(endsAt, now, 'WEIRD'), null);
    eq(challengeDaysLeft(endsAt, now, null), null);
  });

  // ══ 진행 바가 **현금**으로 그려지고 있었다 ══
  //
  // `challengeProgressPct` 는 `(balance − initial) / (target − initial)` 을
  // 썼다. `balance` 는 현금이고 총자산이 아니다. 그래서 거래로 번 돈이 0인데도
  // 막대가 움직였다 (기준 main `42e1ee90` 실측, 시작 10,000 · 목표 12,000):
  //
  //   증거금 3,000 이 묶여 현금 7,000   →  **0%**   (「하나도 못 왔다」로 보인다)
  //   51,258.32 를 충전해 현금 61,258.32 →  **100%** (막대가 가득 찬다)
  //
  // 막대가 뜻해야 하는 것은 「거래로 번 돈이 목표 폭의 몇 %인가」다. 그 값은
  // `challengeView` 가 정본(`paperReturnVerdict`)으로 이미 구해 `netPnl` 에
  // 담아 준다. **못 구했으면 막대를 그리지 않는다 — 0% 도 아니다.**

  test('★★ 충전은 막대를 움직이지 않는다', () => {
    // **현금과 함께 넘긴다.** 고치기 전에는 `balance` 를 읽어 100% 를 냈다.
    eq(challengeProgressPct({
      balance: 61258.32, netPnl: 0, initialEquity: 10000, targetEquity: 12000,
    } as any), 0);
    // 현금 없이 손익만 줘도 같은 답이다
    eq(challengeProgressPct({
      netPnl: 0, initialEquity: 10000, targetEquity: 12000,
    }), 0);
  });

  test('★★ 증거금이 묶인 것도 막대를 움직이지 않는다', () => {
    // 평가손익 0 · 실현 0 → 거래로 번 돈 0. 현금이 7,000 이어도 0% 다.
    eq(challengeProgressPct({
      balance: 7000, netPnl: 0, initialEquity: 10000, targetEquity: 12000,
    } as any), 0);
  });

  test('★ 실제로 번 돈은 막대에 그대로 나온다 (대조군)', () => {
    eq(challengeProgressPct({ netPnl: 1000, initialEquity: 10000, targetEquity: 12000 }), 50);
    eq(challengeProgressPct({ netPnl: 2000, initialEquity: 10000, targetEquity: 12000 }), 100);
    eq(challengeProgressPct({ netPnl: 4000, initialEquity: 10000, targetEquity: 12000 }), 100);
    eq(challengeProgressPct({ netPnl: -500, initialEquity: 10000, targetEquity: 12000 }), 0);
  });

  test('★★ 거래로 번 돈을 못 구했으면 막대를 그리지 않는다', () => {
    eq(challengeProgressPct({ netPnl: null, initialEquity: 10000, targetEquity: 12000 }), null);
    eq(challengeProgressPct({ initialEquity: 10000, targetEquity: 12000 } as any), null);
    // 목표 폭이 없으면 전부터 null 이었다 — 그대로다
    eq(challengeProgressPct({ netPnl: 500, initialEquity: 10000, targetEquity: 10000 }), null);
    eq(challengeProgressPct({ netPnl: 500, initialEquity: null, targetEquity: 12000 }), null);
  });

}
