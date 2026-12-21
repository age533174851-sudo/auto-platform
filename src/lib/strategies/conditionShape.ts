// src/lib/strategies/conditionShape.ts
//
// **조건 한 줄이 "평가기에 넘길 수 있는 모양"인가 — 이 판정을 한 곳에만 둔다.**
//
// 무엇이 있었나 (기준 SHA `b1032e91` 코드에 직접 돌려 본 값)
// ────────────────────────────────────────────────────────
// `evaluateCondition` 의 첫 줄은 이것이다:
//
//     const { indicator, value } = cond;
//
// 조건 배열에 `null` 이 한 줄 섞여 있으면 **거기서 예외가 난다.**
//
//     evaluateAll([null], snap)
//       -> TypeError: Cannot destructure property 'indicator' of 'cond' as it is null
//     evaluateAll([undefined], snap)
//       -> TypeError: ... as it is undefined
//
// 조건은 두 곳 모두 **시스템 밖에서** 온다:
//
//   · 서버 모의 봇 — `bot_settings` 의 jsonb (`userStrategySignal`)
//   · 화면 평가기  — HTTP 요청 본문      (`/api/autotrade/tick`)
//
// 그래서 같은 예외가 둘 다에서 난다. 같은 SHA 에서 실행으로 확인한 결과:
//
//   · `userStrategySignal` 에는 try/catch 가 없다 — 예외가 그대로
//     올라가 **그 회차가 통째로 죽는다.** 같은 tick 에 있던 다른 봇의
//     진입·청산도 같이 멈춘다
//   · 라우트는 `evaluateAll` 을 감싸지 않는다 — 본문에 `[null]` 한 줄이면
//     **500** 이다. 화면은 "평가 실패 (status 500)" 만 적는다
//
// 왜 "빼고 평가"가 아닌가
// ───────────────────────
// 못 읽은 줄을 빼고 남은 줄로 판정하면 **조건이 3개인 전략이 2개만
// 맞아도 진입한다.** 그것은 사용자가 적은 진입조건을 시스템이 대신
// 지우는 것이다 (`CLAUDE.md`: 사용자가 만든 전략의 진입조건을 자동으로
// 낮추지 않는다). 한 줄이라도 못 읽으면 **들어가지 않는다.**
//
// 이 파일이 하지 않는 것
// ──────────────────────
// **모양만 본다.** 그 지표·연산자를 평가기가 아는지는 `evaluateAll` 의
// 일이다 (`unsupported` · `neverPasses`). 그 판정을 여기 또 적으면
// 언젠가 둘이 갈린다 — 그래서 `{}` 같은 빈 객체는 여기서 "읽힌다"로
// 두고 평가기의 UNSUPPORTED 경로로 그대로 보낸다.
import type { StrategyCondition } from './types';

/**
 * 조건 한 줄이 평가기에 넘길 수 있는 모양인가.
 *
 * 객체 하나여야 한다. `null`·`undefined` 는 평가기가 **예외를 던지고**,
 * 문자열·숫자·배열은 `indicator` 가 `undefined` 로 읽혀 "모르는 조건
 * undefined" 라는 뜻 없는 문장이 된다.
 */
export function conditionReadable(c: unknown): c is StrategyCondition {
  return c != null && typeof c === 'object' && !Array.isArray(c);
}

export interface ConditionShapeVerdict {
  /** 모든 줄이 읽히는가. `false` 면 **평가기를 부르지 않는다** */
  readOk: boolean;
  /** 못 읽은 줄의 자리 — 사람에게 보여 줄 번호라 **1 부터** 센다 */
  unreadableAt: number[];
  /** 넘어온 줄 수 */
  total: number;
  /** `readOk` 가 `false` 일 때만 채운다 */
  why: string;
}

/**
 * 조건 목록 전체의 모양을 본다.
 *
 * 빈 목록은 여기서 막지 않는다 — "조건 0개"는 모양 문제가 아니라
 * 전략 문제이고, 호출부가 이미 각자의 문장으로 막고 있다.
 */
export function conditionShape(list: readonly unknown[] | null | undefined): ConditionShapeVerdict {
  if (!Array.isArray(list)) {
    return { readOk: false, unreadableAt: [], total: 0, why: '조건 목록의 모양이 목록이 아닙니다' };
  }
  const bad: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (!conditionReadable(list[i])) bad.push(i + 1);
  }
  if (bad.length === 0) return { readOk: true, unreadableAt: [], total: list.length, why: '' };
  return {
    readOk: false,
    unreadableAt: bad,
    total: list.length,
    why: `조건 ${list.length}줄 중 ${bad.length}줄(${bad.join(', ')}번째)이 조건의 모양이 아닙니다`
       + ' — 못 읽은 줄을 빼고 남은 줄로 판정하지 않습니다',
  };
}
