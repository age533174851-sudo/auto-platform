import { assert, eq, test } from '../../test/harness';
import {
  GATE_RECOVERY_INTERVAL_MS,
  GATE_RECOVERY_KEY,
  gateRecoveryTimes,
  isGateRecoveryCandidate,
  nextGateRecoveryObservation,
  planWorkerGateRecovery,
} from './gateRecovery';
import { unresolvedExposureBlock } from './smokePlan';

export function runGateRecoveryTests() {
  const firstAt = Date.UTC(2026, 10, 15, 0, 0);
  const interval = GATE_RECOVERY_INTERVAL_MS;
  const original = {
    id: 'failed-eth',
    mode: 'TESTNET',
    state: 'FAIL',
    connection_id: 'gate-demo',
    steps: { POSITION_ZERO: { state: 'PASS' }, ORDERS_ZERO: { state: 'FAIL' } },
  };

  test('Gate recovery keeps the original failure and supports only verified-position failures', () => {
    eq(isGateRecoveryCandidate(original), true);
    eq(isGateRecoveryCandidate({ ...original, mode: 'LIVE' }), false);
    eq(isGateRecoveryCandidate({ ...original, state: 'UNKNOWN' }), false);
    eq(isGateRecoveryCandidate({ ...original, steps: { ...original.steps, POSITION_ZERO: 'FAIL' } }), false);
    eq(isGateRecoveryCandidate({ ...original, steps: { ...original.steps, ORDERS_ZERO: 'PASS' } }), false);
  });

  test('Gate recovery waits at least ten minutes between observations', () => {
    const first = nextGateRecoveryObservation(null, firstAt);
    eq(first.code, 'OBSERVED');
    eq(first.write, true);
    eq(first.evidence.confirmedAt, null);
    const tooSoon = nextGateRecoveryObservation(first.evidence, firstAt + interval - 1);
    eq(tooSoon.code, 'WAIT');
    eq(tooSoon.write, false);
    const second = nextGateRecoveryObservation(first.evidence, firstAt + interval);
    eq(second.code, 'CONFIRMED');
    eq(second.write, true);
    eq(second.evidence.confirmedAt, firstAt + interval);
    eq(nextGateRecoveryObservation(second.evidence, firstAt + interval + 1).write, false);
  });

  test('Gate recovery starts over after the observation window expires', () => {
    const now = firstAt + 60 * 60 * 1000 + 1;
    const result = nextGateRecoveryObservation({ firstAt, confirmedAt: null }, now);
    eq(result.code, 'OBSERVED');
    eq(result.evidence.firstAt, now);
    eq(result.evidence.confirmedAt, null);
  });

  test('Gate recovery rejects invalid confirmation timestamps', () => {
    const now = firstAt + interval;
    eq(gateRecoveryTimes({ firstAt: now + 1 }, now), null);
    eq(gateRecoveryTimes({ firstAt, confirmedAt: now - 1 }, now), null);
    eq(gateRecoveryTimes({ firstAt, confirmedAt: now + 1 }, now), null);
    eq(gateRecoveryTimes({ firstAt, confirmedAt: String(now) }, now), null);
  });

  test('A stored Gate recovery cannot clear the generic exposure guard without a venue reread', () => {
    const recorded = {
      ...original,
      steps: { ...original.steps, [GATE_RECOVERY_KEY]: { firstAt, confirmedAt: firstAt + interval } },
    };
    const result = unresolvedExposureBlock({ rows: [recorded], connectionId: 'gate-demo' });
    eq(result.blocked, true);
    eq(result.code, 'UNPROTECTED_UNRESOLVED');
    eq(result.offenders[0], original.id);
    eq(recorded.steps.ORDERS_ZERO.state, 'FAIL');
  });

  // ── 워커 갈래 ──
  //
  // 워커가 **두 번째** 확인만 보낸다는 것이 이 묶음의 요지다. 첫 확인을
  // 워커가 만들면 사용자가 시키지 않은 거래소 조회가 나가고, 차단 해제의
  // 주체가 사람에서 워커로 넘어간다.
  const started = (at: number, confirmedAt: number | null = null) => ({
    ...original, steps: { ...original.steps, [GATE_RECOVERY_KEY]: { firstAt: at, confirmedAt } },
  });

  test('워커는 첫 확인이 있는 줄의 두 번째 확인만 보낸다', () => {
    const d = planWorkerGateRecovery({ nowMs: firstAt + interval, rows: [started(firstAt)] });
    assert(d.kind === 'OBSERVE', `보내야 한다: ${JSON.stringify(d)}`);
    if (d.kind === 'OBSERVE') eq(d.testId, original.id);
  });

  test('워커는 첫 확인을 만들지 않는다 — 없는 줄도, 만료된 줄도', () => {
    const none = planWorkerGateRecovery({ nowMs: firstAt, rows: [original] });
    assert(none.kind === 'SKIP', '첫 확인 없는 줄에 쏘면 안 된다');
    if (none.kind === 'SKIP') eq(none.code, 'FIRST_REQUIRED');

    // 60분 창을 넘기면 `nextGateRecoveryObservation` 은 **새 첫 확인**을 주지만
    // 워커는 그것을 쓰지 않는다.
    const expired = firstAt + 60 * 60 * 1000 + 1;
    eq(nextGateRecoveryObservation({ firstAt, confirmedAt: null }, expired).code, 'OBSERVED');
    const d = planWorkerGateRecovery({ nowMs: expired, rows: [started(firstAt)] });
    assert(d.kind === 'SKIP', '만료된 줄에 쏘면 안 된다');
    if (d.kind === 'SKIP') { eq(d.code, 'FIRST_REQUIRED'); eq(d.testId, original.id); }
  });

  test('워커는 10분 간격 전에는 보내지 않고, 끝난 줄은 다시 보지 않는다', () => {
    const soon = planWorkerGateRecovery({ nowMs: firstAt + interval - 1, rows: [started(firstAt)] });
    assert(soon.kind === 'SKIP', '간격 전에 쏘면 안 된다');
    if (soon.kind === 'SKIP') eq(soon.code, 'NOT_DUE');

    const done = planWorkerGateRecovery({
      nowMs: firstAt + interval + 1, rows: [started(firstAt, firstAt + interval)],
    });
    assert(done.kind === 'SKIP', '끝난 줄에 쏘면 안 된다');
    if (done.kind === 'SKIP') eq(done.code, 'NOTHING_DUE');
  });

  test('워커는 Gate 복구 후보가 아닌 줄을 고르지 않는다', () => {
    const now = firstAt + interval;
    const base = started(firstAt);
    const notCandidates = [
      { ...base, steps: { ...base.steps, POSITION_ZERO: 'FAIL' } },
      { ...base, steps: { ...base.steps, ORDERS_ZERO: 'PASS' } },
      { ...base, mode: 'LIVE' },
      { ...base, state: 'UNKNOWN' },
    ];
    const d = planWorkerGateRecovery({ nowMs: now, rows: notCandidates });
    assert(d.kind === 'SKIP', `후보가 아닌 줄에 쏘면 안 된다: ${JSON.stringify(d)}`);
    if (d.kind === 'SKIP') eq(d.code, 'NOTHING_DUE');

    // 줄을 못 받아도 던지지 않는다 — 상한·읽기 실패 판정은 라우트가 한다.
    const empty = planWorkerGateRecovery({ nowMs: now, rows: null });
    assert(empty.kind === 'SKIP', 'null 에 쏘면 안 된다');
    if (empty.kind === 'SKIP') eq(empty.code, 'NOTHING_DUE');
  });

  test('워커는 차례가 여럿이면 첫 확인이 가장 오래된 줄을 먼저 본다', () => {
    const older = { ...started(firstAt), id: 'older' };
    const newer = { ...started(firstAt + 60_000), id: 'newer' };
    const d = planWorkerGateRecovery({ nowMs: firstAt + interval + 60_000, rows: [newer, older] });
    assert(d.kind === 'OBSERVE', '하나는 보내야 한다');
    if (d.kind === 'OBSERVE') eq(d.testId, 'older');
  });
}
