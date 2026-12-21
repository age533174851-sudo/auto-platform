// src/lib/strategies/ladderSizing.ts
// 10배 계단식 증거금 + 사이클 락.
//
// 핵심: 복리가 아니다. 구간 안에서는 증거금이 고정되고,
// 계좌가 이전 단계의 10배를 달성했을 때만 증거금이 10배 올라간다.
//
//   $100 ~ $999      → $10
//   $1,000 ~ $9,999  → $100
//   $10,000 ~ $99,999 → $1,000
//   $100,000 도달     → 사이클 종료 → 전략 자본을 `CYCLE_BASE`로 리셋 (초과분은 보호 자산)
//
// 주석에 금액을 적지 않는다. 예전에는 "$100으로 리셋"이라고 적혀 있었는데
// 코드는 `CYCLE_BASE = 1_000`이었다 — **돈이 걸린 자리에서 주석이 10배
// 틀렸다.** 상수를 가리키면 갈라질 수 없다.
//
// 승급/강등 기준을 분리한다(히스테리시스). $1,000을 찍었다 $950이 됐다고
// 증거금이 계속 오르내리면 안 된다.

export interface LadderTier {
  index: number;
  minEquity: number;
  maxEquity: number;
  margin: number;         // 1회 격리 증거금
  label: string;
}

export const LADDER_TIERS: LadderTier[] = [
  { index: 0, minEquity: 100,     maxEquity: 999.99,    margin: 10,    label: '1단계' },
  { index: 1, minEquity: 1000,    maxEquity: 9999.99,   margin: 100,   label: '2단계' },
  { index: 2, minEquity: 10000,   maxEquity: 99999.99,  margin: 1000,  label: '3단계' },
];

export const CYCLE_TARGET = 100_000;   // 이 금액 도달 시 사이클 종료
export const CYCLE_BASE = 1_000;       // 사이클 시작·리셋 시 전략 자본

// 참고: 1단계($100~$999)는 확정 명세의 운용 구간이 아니다. 사이클은 $1,000
// (= 2단계)에서 시작한다. 1단계는 손실로 자본이 $1,000 아래로 내려갔을 때
// 곧바로 거래 불가가 되지 않도록 두는 방어 구간이다.

// 강등은 승급보다 늦게 — 구간 하단의 이 비율 아래로 내려가야 강등
export const DEMOTE_BUFFER = 0.8;      // 예: 2단계($1,000~) → $800 아래로 가야 1단계

export interface LadderState {
  currentTierIndex: number;
  strategyCapital: number;      // 이 전략에 배정된 자본 (전체 자산 아님)
  realizedEquity: number;       // 확정 잔고 (미실현 제외)
  cycleNumber: number;
  cycleStartAt: string;
  protectedProfit: number;      // 사이클 완료로 빼놓은 수익 누적
  cycleLocked: boolean;         // 목표 달성 → 신규 진입 정지
  lockReason?: string;
}

export interface LadderDecision {
  tier: LadderTier;
  margin: number;
  promoted: boolean;
  demoted: boolean;
  cycleComplete: boolean;
  locked: boolean;
  message: string;
  nextPromotionAt?: number;     // 다음 승급까지 필요한 잔고
  progressPct: number;          // 현재 구간 진행률
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * 돈 칸을 읽는다. **유한수가 아니면 null이다.**
 *
 * ★ 왜 필요한가 — 쓰여 있는 잠금이 작동하지 않았다
 * ─────────────────────────────────────────────────
 * 이 파일에는 이미 "최소 구간 아래면 거래 불가" 잠금이 있다. 그런데
 * `NaN < 100`은 **false**라서 그 줄을 그냥 지나간다. 결과(28ba1be9 실측):
 *
 *     잔고 NaN · 2단계   → 2단계 · 1회 증거금 $100   · locked=false
 *     잔고 NaN · 3단계   → 3단계 · 1회 증거금 $1000  · locked=false
 *     잔고 undefined     → 2단계 · 1회 증거금 $100   · locked=false
 *     잔고 Infinity      → "사이클 목표 달성" (거짓 이유로 잠김)
 *     잔고 null          → 예외 (하필 '거래 불가' 메시지를 만드는 줄에서)
 *
 * 대조군은 정확히 잠긴다: 잔고 50 · -500 → `locked=true`. 즉 **숫자를
 * 못 읽은 것이 "거래해도 된다"로 읽혔다.** 정책을 바꾸는 것이 아니라
 * 이미 쓰여 있는 잠금이 쓰여 있는 대로 작동하게 하는 수정이다.
 */
const money = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/**
 * 잔고에 해당하는 구간. 못 읽은 잔고는 가장 낮은 구간으로 떨어지는데,
 * **그 자체로는 거래 허용이 아니다** — `evaluateLadder`가 먼저 잠근다.
 */
export function tierForEquity(equity: number): LadderTier {
  const e = money(equity);
  if (e === null) return LADDER_TIERS[0];
  for (let i = LADDER_TIERS.length - 1; i >= 0; i--) {
    if (e >= LADDER_TIERS[i].minEquity) return LADDER_TIERS[i];
  }
  return LADDER_TIERS[0];
}

/**
 * 계단 판정.
 * 승급: 잔고가 다음 구간 하한 이상 → 즉시 승급
 * 강등: 잔고가 현재 구간 하한 × DEMOTE_BUFFER 아래 → 강등 (히스테리시스)
 */
export function evaluateLadder(state: LadderState): LadderDecision {
  // 깨진 단계 번호로 `LADDER_TIERS[...]`를 읽으면 undefined가 되어 아래에서
  // 예외가 난다. `cycleLocked` 분기는 이미 `|| LADDER_TIERS[0]`로 막아
  // 두었는데 주 경로는 안 막혀 있었다 — 같은 판단을 한 곳에 둔다.
  const rawIndex = money(state?.currentTierIndex);
  const tierIndex = rawIndex === null
    ? 0
    : clamp(Math.trunc(rawIndex), 0, LADDER_TIERS.length - 1);
  // 번호가 깨져서 보정한 것은 승급도 강등도 아니다.
  const indexWasValid = rawIndex !== null && Math.trunc(rawIndex) === tierIndex;

  // ── 잔고를 읽지 못했으면 거래하지 않는다 ──
  //
  // 이 파일의 "최소 구간 아래면 거래 불가"는 `NaN < 100 === false` 때문에
  // 통째로 새 나갔다. 못 읽은 잔고로 증거금을 정하는 것은 금액을 지어내는
  // 것이므로 이유를 적고 잠근다. `Infinity`를 "목표 달성"으로 읽지 않기
  // 위해 목표 판정보다 **먼저** 본다.
  const equityOrNull = money(state?.realizedEquity);
  if (equityOrNull === null) {
    return {
      tier: LADDER_TIERS[tierIndex], margin: 0,
      promoted: false, demoted: false,
      cycleComplete: false, locked: true,
      message: '전략 자본을 숫자로 읽지 못했습니다 — 증거금을 정할 수 없어 거래하지 않습니다',
      progressPct: 0,
    };
  }
  const equity = equityOrNull;

  // ── 사이클 목표 달성 ──
  if (equity >= CYCLE_TARGET) {
    return {
      tier: LADDER_TIERS[LADDER_TIERS.length - 1],
      margin: 0,
      promoted: false, demoted: false,
      cycleComplete: true, locked: true,
      message: `사이클 ${state.cycleNumber} 목표 $${CYCLE_TARGET.toLocaleString()} 달성 — 신규 진입을 정지하고 수익을 보호합니다. 포지션 정리 후 $${CYCLE_BASE}로 새 사이클을 시작하세요.`,
      progressPct: 100,
    };
  }

  if (state.cycleLocked) {
    return {
      tier: LADDER_TIERS[tierIndex],
      margin: 0, promoted: false, demoted: false,
      cycleComplete: false, locked: true,
      message: state.lockReason || '사이클이 잠겨 있습니다',
      progressPct: 0,
    };
  }

  const current = LADDER_TIERS[tierIndex];
  const naturalTier = tierForEquity(equity);

  let tier = current;
  let promoted = false, demoted = false;

  // 승급: 다음 구간 하한 도달
  if (naturalTier.index > current.index) {
    tier = naturalTier;
    promoted = true;
  }
  // 강등: 현재 구간 하한 × 버퍼 아래로
  else if (equity < current.minEquity * DEMOTE_BUFFER && current.index > 0) {
    tier = LADDER_TIERS[current.index - 1];
    demoted = true;
  }

  // 자본이 최소 구간 아래면 거래 불가
  if (equity < LADDER_TIERS[0].minEquity) {
    return {
      tier: LADDER_TIERS[0], margin: 0,
      promoted: false, demoted, cycleComplete: false, locked: true,
      message: `전략 자본 $${equity.toFixed(0)}이 최소 $${LADDER_TIERS[0].minEquity} 미만 — 거래할 수 없습니다`,
      progressPct: 0,
    };
  }

  const nextTier = LADDER_TIERS[tier.index + 1];
  const nextPromotionAt = nextTier ? nextTier.minEquity : CYCLE_TARGET;
  const span = nextPromotionAt - tier.minEquity;
  const progressPct = clamp(((equity - tier.minEquity) / (span || 1)) * 100, 0, 100);

  // 깨진 번호를 보정한 것을 승급·강등이라고 적지 않는다 — 실제로 움직인
  // 것이 아니라 읽을 수 없는 값을 대신한 것이다.
  const realPromotion = promoted && indexWasValid;
  const realDemotion = demoted && indexWasValid;

  let message = `${tier.label} · 1회 증거금 $${tier.margin}`;
  if (realPromotion) message = `승급! ${tier.label}로 올라가 증거금이 $${tier.margin}이 됩니다`;
  if (realDemotion) message = `강등: ${tier.label}로 내려가 증거금이 $${tier.margin}이 됩니다`;
  if (!indexWasValid) message = `${tier.label} · 1회 증거금 $${tier.margin} (저장된 단계 번호를 읽지 못해 ${tier.label}로 봅니다)`;

  return {
    tier, margin: tier.margin,
    promoted: realPromotion, demoted: realDemotion,
    cycleComplete: false, locked: false,
    message, nextPromotionAt, progressPct,
  };
}

/**
 * 사이클 완료 처리 — 초과 수익을 보호 자산으로 빼고 자본을 리셋한다.
 * 실제 총자산을 건드리는 게 아니라 이 전략의 기준 자본만 `CYCLE_BASE`로
 * 리셋한다. (예전 주석은 "$100으로"라고 적었는데 코드는 `CYCLE_BASE = 1_000`
 * 이었다 — 금액은 상수를 가리켜 갈라지지 않게 한다.)
 */
export interface CycleResetResult {
  newCapital: number;
  protectedAmount: number;    // 이번 사이클에서 빼놓는 금액
  totalProtected: number;     // 누적 보호 금액
  newCycleNumber: number;
  summary: string;
}

export function completeCycle(state: LadderState): CycleResetResult {
  // 못 읽은 잔고로 초과분을 계산하면 `NaN`이 보호 금액에 누적된다.
  // 읽지 못했으면 **0을 빼돌린다** — 지어낸 금액을 장부에 올리지 않는다.
  const eq = money(state?.realizedEquity);
  const excess = eq === null ? 0 : Math.max(0, eq - CYCLE_BASE);
  return {
    newCapital: CYCLE_BASE,
    protectedAmount: excess,
    totalProtected: state.protectedProfit + excess,
    newCycleNumber: state.cycleNumber + 1,
    summary: `사이클 ${state.cycleNumber} 완료: $${excess.toLocaleString()}을 보호 자산으로 분리하고 $${CYCLE_BASE}로 사이클 ${state.cycleNumber + 1}을 시작합니다. 포지션 명목 규모가 무한정 커지지 않습니다.`,
  };
}

// 사이클 성공에 필요한 대략적 조건 (사용자에게 보여줄 정보)
export function cycleDifficulty(winRate: number, riskReward: number, riskPerTradePct = 20): {
  evPerTrade: number; tradesPerTier: number; totalDays: number; feasible: boolean;
} {
  const r = riskPerTradePct / 100;
  const ev = winRate * riskReward * r - (1 - winRate) * r;
  if (ev <= 0) return { evPerTrade: ev * 100, tradesPerTier: Infinity, totalDays: Infinity, feasible: false };
  // 구간 통과 = 계좌 10배 = 증거금 대비 약 90배 수익
  const tradesPerTier = Math.ceil(90 / ev);
  return {
    evPerTrade: ev * 100,
    tradesPerTier,
    totalDays: tradesPerTier * LADDER_TIERS.length,   // 하루 1회이므로 거래수 = 일수
    feasible: true,
  };
}
