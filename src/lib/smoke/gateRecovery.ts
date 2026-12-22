export const GATE_RECOVERY_KEY = '_gateRecovery';
export const GATE_RECOVERY_INTERVAL_MS = 10 * 60 * 1000;
const OBSERVATION_WINDOW_MS = 60 * 60 * 1000;

function stepState(step: unknown) {
  return typeof step === 'string' ? step
    : step && typeof step === 'object' && 'state' in step ? step.state : null;
}

export function isGateRecoveryCandidate(row: { mode?: string; state?: string; steps?: Record<string, unknown> }) {
  return row.mode === 'TESTNET' && row.state === 'FAIL'
    && stepState(row.steps?.POSITION_ZERO) === 'PASS' && stepState(row.steps?.ORDERS_ZERO) === 'FAIL';
}

export function gateRecoveryTimes(evidence: unknown, now: number) {
  if (!evidence || typeof evidence !== 'object' || !('firstAt' in evidence)
      || typeof evidence.firstAt !== 'number' || !Number.isSafeInteger(evidence.firstAt)
      || evidence.firstAt <= 0 || evidence.firstAt > now) return null;
  const firstAt = evidence.firstAt;
  const confirmedAt = 'confirmedAt' in evidence ? evidence.confirmedAt : null;
  if (confirmedAt == null) return { firstAt, confirmedAt: null };
  if (typeof confirmedAt !== 'number' || !Number.isSafeInteger(confirmedAt)
      || confirmedAt > now || confirmedAt - firstAt < GATE_RECOVERY_INTERVAL_MS
      || confirmedAt - firstAt > OBSERVATION_WINDOW_MS) return null;
  return { firstAt, confirmedAt };
}

export function nextGateRecoveryObservation(evidence: unknown, now: number) {
  const previous = gateRecoveryTimes(evidence, now);
  if (previous?.confirmedAt != null) return { code: 'CONFIRMED', evidence: previous, write: false } as const;
  if (!previous || now - previous.firstAt > OBSERVATION_WINDOW_MS) {
    return { code: 'OBSERVED', evidence: { firstAt: now, confirmedAt: null }, write: true } as const;
  }
  if (now - previous.firstAt < GATE_RECOVERY_INTERVAL_MS) {
    return { code: 'WAIT', evidence: previous, write: false } as const;
  }
  return { code: 'CONFIRMED', evidence: { firstAt: previous.firstAt, confirmedAt: now }, write: true } as const;
}

/**
 * 한 회차에 읽는 TESTNET·FAIL 줄의 상한.
 *
 * **넘으면 조용히 건너뛰지 않는다** — 상한 밖에 차례인 줄이 있어도
 * "할 일 없음"으로 적히기 때문이다. 라우트가 `count` 로 전체를 세어
 * 상한을 넘으면 503 으로 돌려준다.
 */
export const GATE_RECOVERY_SCAN_CAP = 200;

/** `smoke_tests` 한 줄에서 Gate 복구 판정에 필요한 것만 */
export interface GateRecoveryRow {
  id?: unknown;
  mode?: string;
  state?: string;
  symbol?: string | null;
  steps?: Record<string, unknown>;
}

/**
 * 판별자를 문자열로 적는 이유는 `attestContinue.ts` 와 같다 —
 * 이 저장소의 `tsconfig.json` 은 `strict: false` 라서 boolean 판별자가
 * 좁혀지지 않는다.
 */
export type GateRecoveryDecision =
  /** 지금 이 줄의 **두 번째** 관측을 보낸다 */
  | { kind: 'OBSERVE'; testId: string; reason: string }
  /** 보내지 않는다 */
  | { kind: 'SKIP'; code: GateRecoverySkip; reason: string; testId?: string };

export type GateRecoverySkip =
  /** 후보가 없다 — Gate 복구 대상이 아니거나 이미 끝난 줄만 남았다 */
  | 'NOTHING_DUE'
  /** 10분 간격이 아직 안 찼다 */
  | 'NOT_DUE'
  /**
   * 첫 관측이 없거나 60분 창을 넘겼다. **워커는 여기서 멈춘다** —
   * 쏘면 새 첫 관측이 되고, 그것은 사용자가 시키지 않은 거래소 조회다.
   */
  | 'FIRST_REQUIRED';

/**
 * 워커가 지금 **두 번째** Gate 복구 관측을 보낼 줄이 있는가. 순수 함수다 —
 * 시계도 DB 도 넘겨받는다.
 *
 * **첫 관측은 여기서 절대 만들어지지 않는다.** `attest-continue` 가 레거시
 * 노출 쪽에 걸어 둔 앵커와 같은 규칙이다:
 *
 *   "★ 첫 관측은 자동으로 하지 않는다. 그것이 사용자의 명령 한 마디다."
 *
 * 그래서 이 함수가 늘리는 것은 **"사람이 이미 시킨 확인을 10분 뒤에
 * 이어서 끝내는 것"**뿐이고, 차단을 푸는 결정 주체는 사람 그대로다.
 *
 * 한 번에 한 줄만 고르는 이유: 거래소 조회가 줄마다 세 번 나간다.
 */
export function planWorkerGateRecovery(i: {
  nowMs: number;
  rows: readonly GateRecoveryRow[] | null | undefined;
}): GateRecoveryDecision {
  const rows = Array.isArray(i.rows) ? i.rows : [];
  const candidates = rows
    .filter(row => isGateRecoveryCandidate(row))
    .map(row => ({
      id: String(row?.id ?? ''),
      observation: nextGateRecoveryObservation(row?.steps?.[GATE_RECOVERY_KEY], i.nowMs),
      firstAt: gateRecoveryTimes(row?.steps?.[GATE_RECOVERY_KEY], i.nowMs)?.firstAt ?? null,
    }))
    .filter(c => c.id !== '');

  // 차례인 줄: 두 번째 관측(`CONFIRMED` + 쓰기)만.
  const due = candidates
    .filter(c => c.observation.code === 'CONFIRMED' && c.observation.write)
    .sort((a, b) => (a.firstAt ?? 0) - (b.firstAt ?? 0));
  if (due.length > 0) {
    return {
      kind: 'OBSERVE', testId: due[0].id,
      reason: `첫 확인 뒤 ${Math.round((i.nowMs - (due[0].firstAt ?? i.nowMs)) / 60_000)}분이 지났습니다 — 두 번째 확인을 보냅니다`,
    };
  }

  // 간격이 안 찬 줄이 있으면 그것이 가장 가까운 차례다.
  const waiting = candidates.find(c => c.observation.code === 'WAIT');
  if (waiting) {
    const left = GATE_RECOVERY_INTERVAL_MS - (i.nowMs - (waiting.firstAt ?? i.nowMs));
    return {
      kind: 'SKIP', code: 'NOT_DUE', testId: waiting.id,
      reason: `첫 확인 뒤 ${Math.max(0, Math.ceil(left / 60_000))}분 더 기다립니다`,
    };
  }

  // `OBSERVED` 는 **새 첫 관측**이다. 워커는 그것을 만들지 않는다.
  const needsFirst = candidates.find(c => c.observation.code === 'OBSERVED');
  if (needsFirst) {
    return {
      kind: 'SKIP', code: 'FIRST_REQUIRED', testId: needsFirst.id,
      reason: needsFirst.firstAt == null
        ? '첫 확인이 없습니다 — 워커는 첫 확인을 만들지 않습니다 (화면에서 한 번 눌러야 합니다)'
        : '첫 확인이 60분 창을 넘겼습니다 — 워커는 새 첫 확인을 만들지 않습니다 (화면에서 한 번 더 눌러야 합니다)',
    };
  }

  return { kind: 'SKIP', code: 'NOTHING_DUE', reason: '자동으로 보낼 두 번째 Gate 확인이 없습니다' };
}
