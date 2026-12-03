// src/lib/strategies/ladderSizing.test.ts
//
// **이 모듈이 1회 격리 증거금을 정한다. 틀리면 실제 돈이 틀린다.**
// 테스트는 0개였다.
//
// 실제로 났던 고장 — 쓰여 있는 잠금이 작동하지 않았다
// ───────────────────────────────────────────────────
// 파일에는 이미 "최소 구간 아래면 거래 불가" 잠금이 있다. 그런데
// `NaN < 100`은 **false**라서 그 줄을 그냥 지나간다. 기준 SHA `28ba1be9`
// 에서 실측한 출력:
//
//     잔고 NaN · 2단계   → 2단계 · 1회 증거금 $100   · locked=false
//     잔고 NaN · 3단계   → 3단계 · 1회 증거금 $1000  · locked=false
//     잔고 undefined     → 2단계 · 1회 증거금 $100   · locked=false
//     잔고 Infinity      → "사이클 목표 달성" (거짓 이유로 잠김)
//     잔고 null          → 예외 (하필 '거래 불가' 메시지를 만드는 줄에서)
//
// 대조군은 정확히 잠겼다: 잔고 50 · -500 → `locked=true`. 즉 **숫자를 못
// 읽은 것이 "거래해도 된다"로 읽혔다.**
//
// 이 시험이 지키는 것은 **정책이 아니라 이미 선언된 잠금**이다. "최소
// 미만이면 거래 불가"는 이 파일이 원래 적어 둔 규칙이고, 못 읽은 잔고는
// 최소 미만보다 더 모르는 상태다.
import { test, eq, assert } from '../../test/harness';
import {
  evaluateLadder, completeCycle, tierForEquity,
  LADDER_TIERS, CYCLE_TARGET, CYCLE_BASE, DEMOTE_BUFFER,
  type LadderState,
} from './ladderSizing';

const state = (over: Partial<LadderState> = {}): LadderState => ({
  currentTierIndex: 1,
  strategyCapital: 1000,
  realizedEquity: 1500,
  cycleNumber: 1,
  cycleStartAt: '2026-01-01',
  protectedProfit: 0,
  cycleLocked: false,
  ...over,
});

/** 숫자 칸에 실제로 들어올 수 있는 "숫자가 아닌 것"들 */
const NOT_NUMBERS: unknown[] = [NaN, Infinity, -Infinity, '1500', '', null, undefined, true, false, {}, []];

export function runLadderSizingTests() {
  console.log('[계단식 증거금 — 못 읽은 잔고로 금액을 지어내지 않는다]');

  test('정상: 구간 안에서는 증거금이 고정된다', () => {
    eq(evaluateLadder(state({ realizedEquity: 1500 })).margin, 100);
    eq(evaluateLadder(state({ realizedEquity: 9999 })).margin, 100);
    eq(evaluateLadder(state({ realizedEquity: 1500 })).locked, false);
  });

  test('정상: 다음 구간 하한에 닿으면 승급한다', () => {
    const d = evaluateLadder(state({ realizedEquity: 15000 }));
    eq(d.tier.margin, 1000);
    eq(d.promoted, true);
    assert(d.message.includes('승급'), d.message);
  });

  test('정상: 히스테리시스 — 하한 × 버퍼 아래로 가야 강등된다', () => {
    const min = LADDER_TIERS[1].minEquity;
    // 버퍼 안쪽이면 강등하지 않는다
    const stay = evaluateLadder(state({ realizedEquity: min * DEMOTE_BUFFER + 1 }));
    eq(stay.demoted, false);
    eq(stay.tier.index, 1);
    // 버퍼 아래면 강등한다
    const down = evaluateLadder(state({ realizedEquity: min * DEMOTE_BUFFER - 1 }));
    eq(down.demoted, true);
    eq(down.tier.index, 0);
  });

  test('정상: 최소 구간 아래면 거래할 수 없다 (대조군)', () => {
    for (const e of [50, 0, -500]) {
      const d = evaluateLadder(state({ realizedEquity: e }));
      eq(d.locked, true);
      eq(d.margin, 0);
      assert(d.message.includes('거래할 수 없습니다'), `${e}: ${d.message}`);
    }
  });

  test('정상: 사이클 목표에 닿으면 신규 진입을 정지한다', () => {
    const d = evaluateLadder(state({ realizedEquity: CYCLE_TARGET }));
    eq(d.cycleComplete, true);
    eq(d.locked, true);
    eq(d.margin, 0);
  });

  // ★ 이것이 실제로 났던 고장이다.
  test('★ 잔고를 숫자로 읽지 못하면 거래하지 않는다', () => {
    for (const bad of NOT_NUMBERS) {
      const d = evaluateLadder(state({ realizedEquity: bad as number }));
      eq(d.locked, true);
      eq(d.margin, 0);
      assert(d.message.includes('읽지 못했습니다'),
        `${String(bad)}: 못 읽은 잔고로 "${d.message}"를 답했다`);
    }
  });

  // 3단계는 1회 증거금이 $1,000이다. 못 읽은 잔고로 그 금액을 내보내면
  // 안 된다 — 기준 SHA에서는 그대로 내보냈다.
  test('★ 3단계에서도 못 읽은 잔고는 $1000을 내보내지 않는다', () => {
    const d = evaluateLadder(state({ realizedEquity: NaN, currentTierIndex: 2 }));
    eq(d.margin, 0);
    eq(d.locked, true);
    assert(d.tier.margin === 1000, '구간 자체는 3단계로 보여 주되');
  });

  // `Infinity >= CYCLE_TARGET`이 true라서 "목표 달성"으로 읽혔다.
  // 잠기긴 했지만 **이유가 거짓**이었다.
  test('★ Infinity를 "사이클 목표 달성"으로 읽지 않는다', () => {
    const d = evaluateLadder(state({ realizedEquity: Infinity }));
    eq(d.cycleComplete, false);
    eq(d.locked, true);
    assert(!d.message.includes('달성'), `거짓 이유로 잠갔다: ${d.message}`);
    assert(d.message.includes('읽지 못했습니다'), d.message);
  });

  // `null`은 하필 '거래 불가' 메시지를 만드는 `equity.toFixed(0)`에서 터졌다.
  test('★ null 잔고로 예외를 던지지 않는다', () => {
    const d = evaluateLadder(state({ realizedEquity: null as unknown as number }));
    eq(d.locked, true);
    eq(d.margin, 0);
  });

  // `clamp(NaN, 0, 2)`가 NaN이라 `LADDER_TIERS[NaN]`이 undefined가 되고
  // 바로 다음 줄에서 터졌다. `cycleLocked` 분기만 방어돼 있었다.
  test('★ 단계 번호가 깨져도 예외를 던지지 않는다', () => {
    for (const idx of [NaN, 99, -5, 1.7, Infinity, null, undefined, '1'] as unknown[]) {
      const d = evaluateLadder(state({ currentTierIndex: idx as number }));
      assert(d.tier != null, `${String(idx)}: tier가 없다`);
      assert(d.margin >= 0, `${String(idx)}: 증거금이 음수다`);
    }
  });

  // 깨진 번호를 보정한 것은 승급·강등이 아니다.
  test('★ 깨진 단계 번호를 보정한 것을 승급·강등이라고 적지 않는다', () => {
    for (const idx of [NaN, 99, -5] as unknown[]) {
      const d = evaluateLadder(state({ currentTierIndex: idx as number, realizedEquity: 1500 }));
      eq(d.promoted, false);
      eq(d.demoted, false);
      assert(!d.message.includes('승급'), `${String(idx)}: ${d.message}`);
      assert(!d.message.includes('강등'), `${String(idx)}: ${d.message}`);
      assert(d.message.includes('번호를 읽지 못해'), `${String(idx)}: ${d.message}`);
    }
  });

  test('잠긴 사이클은 깨진 번호에도 증거금 0으로 답한다', () => {
    const d = evaluateLadder(state({ cycleLocked: true, currentTierIndex: NaN, lockReason: '사용자 정지' }));
    eq(d.locked, true);
    eq(d.margin, 0);
    eq(d.message, '사용자 정지');
  });

  test('tierForEquity: 못 읽은 잔고는 가장 낮은 구간이다', () => {
    eq(tierForEquity(1500).index, 1);
    eq(tierForEquity(15000).index, 2);
    eq(tierForEquity(NaN).index, 0);
    eq(tierForEquity(Infinity).index, 0);
    eq(tierForEquity(null as unknown as number).index, 0);
    eq(tierForEquity(-1).index, 0);
  });

  // ★ 사이클 완료가 지어낸 금액을 장부에 올리면 안 된다.
  test('★ 못 읽은 잔고로 보호 금액을 지어내지 않는다', () => {
    for (const bad of NOT_NUMBERS) {
      const r = completeCycle(state({ realizedEquity: bad as number, protectedProfit: 500 }));
      eq(r.protectedAmount, 0);
      eq(r.totalProtected, 500);
      assert(Number.isFinite(r.totalProtected), `${String(bad)}: 누적 보호 금액이 숫자가 아니다`);
    }
  });

  test('사이클 완료: 초과분만 빼고 기준 자본으로 리셋한다', () => {
    const r = completeCycle(state({ realizedEquity: CYCLE_TARGET, protectedProfit: 1000 }));
    eq(r.newCapital, CYCLE_BASE);
    eq(r.protectedAmount, CYCLE_TARGET - CYCLE_BASE);
    eq(r.totalProtected, 1000 + CYCLE_TARGET - CYCLE_BASE);
    eq(r.newCycleNumber, 2);
  });

  test('사이클 완료: 기준 자본 아래면 빼놓을 초과분이 없다', () => {
    eq(completeCycle(state({ realizedEquity: CYCLE_BASE - 1 })).protectedAmount, 0);
    eq(completeCycle(state({ realizedEquity: 0 })).protectedAmount, 0);
  });

  // 금액이 주석과 코드 두 곳에 적혀 있으면 갈라진다 — 실제로 갈라져
  // 있었다(주석 "$100으로 리셋" vs 코드 `CYCLE_BASE = 1_000`).
  test('★ 리셋 자본은 CYCLE_BASE 하나만 따른다', () => {
    eq(completeCycle(state({ realizedEquity: 50_000 })).newCapital, CYCLE_BASE);
    assert(CYCLE_BASE === LADDER_TIERS[1].minEquity,
      '사이클은 2단계에서 시작한다고 주석이 말한다');
  });

  test('구간 표가 겹치거나 비지 않는다', () => {
    for (let i = 0; i < LADDER_TIERS.length; i += 1) {
      const t = LADDER_TIERS[i];
      eq(t.index, i);
      assert(t.minEquity < t.maxEquity, `${t.label}: 구간이 뒤집혔다`);
      assert(t.margin > 0, `${t.label}: 증거금이 0 이하다`);
      if (i > 0) {
        assert(LADDER_TIERS[i - 1].maxEquity < t.minEquity,
          `${t.label}: 앞 구간과 겹친다`);
      }
    }
  });
}
