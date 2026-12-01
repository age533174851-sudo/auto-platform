// src/lib/smoke/attestContinue.ts
//
// **두 번째 관측을 워커가 보낸다 — 화면을 열어 둘 필요를 없앤다.**
//
// 무엇이 있었나
// ─────────────
// 레거시 노출 사후 확인은 간격을 둔 관측 **두 번**이 필요하다. 첫 번째는
// 사용자의 명령이고, 두 번째는 자동이어야 한다. 그 자동이 지금은
// **브라우저에만** 배선돼 있다 — `SmokeExposureRecovery.tsx` 가
// `planAutoAttest` 를 호출하는 유일한 곳이다.
//
// 그래서 사람이 TRAIGO 화면을 10분 열어 두지 않으면 차단이 풀리지 않고,
// 첫 관측은 6시간 뒤 만료되므로 잊고 다음 날 열면 처음부터다. 테스트넷
// 실주문 검증이 2026-08-15 부터 그 모양으로 멈춰 있었다.
//
// 워커는 24시간 돌고 60초마다 깨어난다. 그쪽이 맞는 자리다.
//
// 왜 `planAutoAttest` 를 그대로 쓰지 않는가
// ─────────────────────────────────────────
// 실제로 돌려 확인한 것:
//
//   첫 관측이 7시간 전(만료 초과)
//     planAutoAttest  → OBSERVE
//     planAttestation → FIRST      ← **새 첫 관측을 쓴다**
//
// 브라우저에서는 무해하다 — 사람이 화면을 열었으니 그 조회는 사용자가
// 시킨 것이다. 워커에서는 다르다. 만료된 줄에 워커가 쏘면 **아무도
// 시키지 않은 거래소 조회가 '첫 관측'으로 기록된다.** `attestSchedule.ts`
// 가 스스로 금지한 것이 그것이다:
//
//   "★ 첫 관측은 자동으로 하지 않는다. 그것이 사용자의 명령 한 마디다.
//     첫 관측 없이 자동으로 거래소를 읽으면, 사용자가 시키지 않은 조회가
//     계좌에 나간다."
//
// 그래서 **판정을 복제하지 않고 한 겹 더 좁힌다** — `planAutoAttest` 의
// 결론을 받아, 워커가 가질 수 없는 경우를 거절한다.
import { ATTEST_MAX_AGE_MS, attestationVerdict } from './exposureAttestation';
import { planAutoAttest, type AttestCandidate } from './attestSchedule';

/** `smoke_tests` 한 줄에서 판정에 필요한 것만 */
export interface AttestRow {
  id: string;
  symbol?: string | null;
  steps?: any;
}

/** 단계 상태 읽기 — 옛 행의 문자열 형태도 받는다 */
export function stepState(steps: any, id: string): string | null {
  const v = steps?.[id];
  if (v == null) return null;
  const st = typeof v === 'string' ? v : v?.state;
  return st == null ? null : String(st).toUpperCase();
}

/**
 * `smoke_tests` 한 줄을 사후 확인 후보 한 줄로.
 *
 * **이 변환이 두 곳에 있으면 화면과 워커가 다른 줄을 고른다.**
 * `attest-exposure` GET 과 워커 경로가 같은 이 함수를 쓴다.
 */
export function attestCandidateOf(row: AttestRow, nowMs: number): AttestCandidate & {
  symbol: string | null; canObserve: boolean; attested: boolean; firstObservedAt: string | null;
} {
  return {
    id: String(row?.id ?? ''),
    symbol: row?.symbol == null ? null : String(row.symbol),
    // **본 적 있는 FAIL 은 사후 확인 대상이 아니다.** 자동으로 지워 주면
    // 그게 증거 없는 PASS 다.
    canObserve: stepState(row?.steps, 'ORDERS_ZERO') !== 'FAIL'
      && stepState(row?.steps, 'POSITION_ZERO') !== 'FAIL',
    attested: attestationVerdict(row?.steps?._attestation, nowMs).accepted,
    firstObservedAt: row?.steps?._attestation?.first?.at ?? null,
  };
}

/**
 * **판별자를 문자열로 적는 이유.**
 * 이 저장소의 `tsconfig.json` 은 `strict: false` 라서 `{ act: true } |
 * { act: false }` 같은 boolean 판별자가 좁혀지지 않는다 — `if (!d.act)`
 * 뒤에서 `d.code` 가 TS2339 가 된다(직접 확인했다). 문자열은 좁혀진다.
 */
export type WorkerAttestDecision =
  /** 지금 이 줄의 두 번째 관측을 보낸다 */
  | { kind: 'OBSERVE'; testId: string; reason: string }
  /** 보내지 않는다 */
  | { kind: 'SKIP'; code: WorkerAttestSkip; reason: string; testId?: string };

export type WorkerAttestSkip =
  /** 후보가 없다 — 끝난 줄·FAIL 줄·첫 관측 없는 줄만 남았다 */
  | 'NOTHING_DUE'
  /** 간격이 아직 안 찼다 */
  | 'NOT_DUE'
  /**
   * 첫 관측이 만료됐다. **워커는 여기서 멈춘다** — 쏘면 새 첫 관측이
   * 되고, 그것은 사용자가 시키지 않은 거래소 조회다.
   */
  | 'FIRST_EXPIRED';

const msOf = (v: unknown): number | null => {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/**
 * 워커가 지금 두 번째 관측을 보낼 줄이 있는가. 순수 함수다 —
 * 시계도 DB 도 넘겨받는다.
 *
 * `tried` 를 받지 않는 이유: 관측이 성공하면 줄이 후보에서 빠진다.
 * 비어 있었으면 `COMPLETED`(attested), 노출이 보였으면 `RESET`(첫 관측이
 * 지워진다). 그래서 **"비어 있을 때까지 다시 뽑기"가 구조적으로 안 된다.**
 * 거래소를 못 읽어 실패한 경우에만 다음 회차에 다시 시도하고, 그건
 * 되풀이가 아니라 재시도다.
 */
export function planWorkerAttest(i: {
  nowMs: number;
  rows: readonly AttestRow[] | null | undefined;
}): WorkerAttestDecision {
  const rows = Array.isArray(i.rows) ? i.rows : [];
  const candidates = rows.map(r => attestCandidateOf(r, i.nowMs));
  // 판정 본체는 화면과 **같은 함수**다. 여기서 다시 쓰지 않는다.
  const plan = planAutoAttest({
    nowMs: i.nowMs, candidates, tried: new Set<string>(), busy: false,
  });

  if (plan.action === 'IDLE') {
    return { kind: 'SKIP', code: 'NOTHING_DUE', reason: plan.reason };
  }
  if (plan.action === 'WAIT') {
    return { kind: 'SKIP', code: 'NOT_DUE', reason: plan.reason, testId: plan.testId };
  }

  // ── 워커만의 거절 ──
  //
  // `planAutoAttest` 는 만료를 보지 않는다(브라우저에서는 사람이 있으니
  // 새 첫 관측이 사용자 명령이다). 워커에는 그 사람이 없다.
  const chosen = candidates.find(c => c.id === plan.testId);
  const t1 = msOf(chosen?.firstObservedAt);
  if (t1 == null) {
    return {
      kind: 'SKIP', code: 'FIRST_EXPIRED', testId: plan.testId,
      reason: '첫 관측 시각을 읽지 못했습니다 — 워커는 첫 관측을 만들지 않습니다',
    };
  }
  if (i.nowMs - t1 > ATTEST_MAX_AGE_MS) {
    return {
      kind: 'SKIP', code: 'FIRST_EXPIRED', testId: plan.testId,
      reason: `첫 관측이 ${Math.round((i.nowMs - t1) / 3_600_000)}시간 전입니다 — 만료됐습니다. `
        + '여기서 쏘면 새 첫 관측이 되고, 그것은 사용자가 시키지 않은 거래소 조회입니다',
    };
  }

  return { kind: 'OBSERVE', testId: plan.testId, reason: plan.reason };
}
