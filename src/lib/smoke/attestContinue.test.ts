// src/lib/smoke/attestContinue.test.ts
//
// **이 시험이 지키는 것 셋.**
//
// ① 워커가 두 번째 관측을 보낸다 — 사람이 화면을 10분 열어 둘 필요가 없다.
// ② 워커는 **첫 관측을 만들지 않는다.** 만료된 줄에 쏘면 새 첫 관측이
//    되고, 그것은 사용자가 시키지 않은 거래소 조회다.
// ③ 후보를 고르는 변환이 화면과 **한 벌**이다 — `attestCandidateOf`.
//
// ②가 RED 였다. 실제로 돌려 확인한 것:
//   첫 관측 7시간 전 → planAutoAttest OBSERVE → planAttestation FIRST
import { test, eq, assert } from '../../test/harness';
import { planWorkerAttest, attestCandidateOf, stepState } from './attestContinue';
import { ATTEST_MIN_GAP_MS, ATTEST_MAX_AGE_MS, planAttestation, observationOf } from './exposureAttestation';
import { ATTEST_SCHEDULE_MARGIN_MS } from './attestSchedule';

const NOW = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** 간격을 막 채운 첫 관측 시각 */
const dueAt = (over = ATTEST_SCHEDULE_MARGIN_MS + 1_000) => iso(NOW - ATTEST_MIN_GAP_MS - over);

const ID = 'aaaaaaaa-0000-0000-0000-000000000001';
const row = (o: { id?: string; firstAt?: string | null; steps?: any } = {}) => ({
  id: o.id ?? ID,
  symbol: 'ETHUSDT',
  steps: o.steps ?? (o.firstAt === undefined || o.firstAt === null ? {} : {
    _attestation: { code: 'PENDING', first: { at: o.firstAt, code: 'OBSERVED_FLAT_NOW', positions: 0, regular: 0, algo: 0 } },
  }),
});

export function runAttestContinueTests(): void {
  test('간격이 찬 줄이 있으면 워커가 두 번째 관측을 보낸다', () => {
    const d = planWorkerAttest({ nowMs: NOW, rows: [row({ firstAt: dueAt() })] });
    assert(d.kind === 'OBSERVE', `보내야 한다: ${JSON.stringify(d)}`);
    if (d.kind === 'OBSERVE') eq(d.testId, ID);
  });

  test('간격이 안 찼으면 기다린다 (쏘지 않는다)', () => {
    const d = planWorkerAttest({ nowMs: NOW, rows: [row({ firstAt: iso(NOW - 60_000) })] });
    assert(d.kind === 'SKIP', '쏘면 안 된다');
    if (d.kind === 'SKIP') eq(d.code, 'NOT_DUE');
  });

  test('★ 첫 관측이 만료된 줄에는 쏘지 않는다 — 워커는 첫 관측을 만들지 않는다', () => {
    const expired = iso(NOW - ATTEST_MAX_AGE_MS - 60_000);
    // 대조: 화면 쪽 계획기는 이것을 OBSERVE 로 돌려주고, 그 결과가 FIRST 다.
    const wouldWrite = planAttestation({
      current: { code: 'PENDING', first: { at: expired, code: 'OBSERVED_FLAT_NOW', positions: 0, regular: 0, algo: 0 } },
      observation: observationOf({ code: 'OBSERVED_FLAT_NOW', positionCount: 0, regularOrderCount: 0, algoOrderCount: 0 }, NOW),
      nowMs: NOW, method: 'test', env: 'TESTNET', sha: null,
    });
    eq(wouldWrite.phase, 'FIRST');   // ← 쏘면 새 첫 관측이 된다는 증거

    const d = planWorkerAttest({ nowMs: NOW, rows: [row({ firstAt: expired })] });
    assert(d.kind === 'SKIP', '만료된 줄에 쏘면 안 된다');
    if (d.kind === 'SKIP') { eq(d.code, 'FIRST_EXPIRED'); eq(d.testId, ID); }
  });

  test('★ 첫 관측이 없는 줄은 건드리지 않는다 (사용자 명령이 없었다)', () => {
    const d = planWorkerAttest({ nowMs: NOW, rows: [row({ firstAt: null })] });
    assert(d.kind === 'SKIP', '첫 관측 없는 줄에 쏘면 안 된다');
    if (d.kind === 'SKIP') eq(d.code, 'NOTHING_DUE');
  });

  test('★ 본 적 있는 FAIL 은 자동 확인 대상이 아니다', () => {
    for (const step of ['ORDERS_ZERO', 'POSITION_ZERO']) {
      const steps: any = {
        [step]: { state: 'FAIL', note: '남아 있었다' },
        _attestation: { code: 'PENDING', first: { at: dueAt(), code: 'OBSERVED_FLAT_NOW', positions: 0, regular: 0, algo: 0 } },
      };
      const d = planWorkerAttest({ nowMs: NOW, rows: [row({ steps })] });
      assert(d.kind === 'SKIP', `${step} FAIL 줄에 쏘면 안 된다`);
      if (d.kind === 'SKIP') eq(d.code, 'NOTHING_DUE');
    }
  });

  test('이미 두 번 확인된 줄은 다시 쏘지 않는다', () => {
    const steps = { _attestation: {
      code: 'ATTESTED_FLAT',
      first: { at: iso(NOW - ATTEST_MIN_GAP_MS - 60_000), code: 'OBSERVED_FLAT_NOW', positions: 0, regular: 0, algo: 0 },
      second: { at: iso(NOW - 30_000), code: 'OBSERVED_FLAT_NOW', positions: 0, regular: 0, algo: 0 },
    } };
    const d = planWorkerAttest({ nowMs: NOW, rows: [row({ steps })] });
    assert(d.kind === 'SKIP', '끝난 줄에 쏘면 안 된다');
    if (d.kind === 'SKIP') eq(d.code, 'NOTHING_DUE');
  });

  test('여러 줄이 밀려 있으면 가장 먼저 찬 것 하나만', () => {
    const d = planWorkerAttest({ nowMs: NOW, rows: [
      row({ id: 'aaaaaaaa-0000-0000-0000-00000000000b', firstAt: dueAt(60_000) }),
      row({ id: 'aaaaaaaa-0000-0000-0000-00000000000a', firstAt: dueAt(600_000) }),
    ] });
    assert(d.kind === 'OBSERVE', '하나는 보내야 한다');
    if (d.kind === 'OBSERVE') eq(d.testId, 'aaaaaaaa-0000-0000-0000-00000000000a');
  });

  test('목록이 없거나 모양이 틀려도 쏘지 않는다', () => {
    for (const rows of [null, undefined, [], '목록 아님' as any, [null, undefined, {}] as any]) {
      const d = planWorkerAttest({ nowMs: NOW, rows });
      assert(d.kind === 'SKIP', `쏘면 안 된다: ${JSON.stringify(rows)}`);
    }
    eq(planWorkerAttest({ nowMs: NaN, rows: [row({ firstAt: dueAt() })] }).kind, 'SKIP');
  });

  test('★ 후보 변환이 화면이 쓰는 것과 같은 모양을 돌려준다', () => {
    const c = attestCandidateOf(row({ firstAt: dueAt() }), NOW);
    eq(c.id, ID); eq(c.symbol, 'ETHUSDT');
    eq(c.canObserve, true); eq(c.attested, false);
    eq(c.firstObservedAt, dueAt());
    eq(stepState({ ORDERS_ZERO: 'fail' }, 'ORDERS_ZERO'), 'FAIL');   // 옛 문자열 형태
    eq(stepState({ ORDERS_ZERO: { state: 'PASS' } }, 'ORDERS_ZERO'), 'PASS');
    eq(stepState({}, 'ORDERS_ZERO'), null);
  });
}
