// src/lib/smoke/attestObserve.ts
//
// **관측 한 번을 실제로 수행하고 적는 곳 — 한 벌이다.**
//
// 이 흐름(거래소 세 번 조회 → `planAttestation` → 스냅샷 걸고 쓰기)은
// `attest-exposure` 라우트 안에 있었다. 워커 경로(`attest-continue`)가
// 같은 일을 해야 하는데, 복사하면 두 벌이 된다 — `CLAUDE.md` 가 "자주
// 나는 고장" 둘 중 하나로 지목한 모양이다. 그래서 **옮겼다.** 두 라우트가
// 이 함수를 부른다.
//
// 바뀐 것: 코드가 사는 위치. 바뀌지 않은 것: 관문·거절 코드·쓰기 조건·
// 0행을 성공으로 적지 않는 것 — 전부 그대로다.
import { loadBinanceCreds } from '@/lib/exchanges/loadCreds';
import {
  getFuturesPositions, getFuturesOpenOrders, getFuturesOpenAlgoOrders,
} from '@/lib/exchanges/binanceFutures';
import { legacySmokeExposureVerdict } from '@/lib/smoke/smokePlan';
import { planAttestation, observationOf } from '@/lib/smoke/exposureAttestation';

export const ATTEST_METHOD = 'positionRisk+openOrders+openAlgoOrders';

/** 관측에 필요한 `smoke_tests` 한 줄 */
export interface ObserveRow {
  id: string;
  user_id: string;
  connection_id: string;
  symbol: string;
  state: string;
  mode: string;
  steps: any;
}

/** 판별자가 문자열인 이유는 `attestContinue.ts` 의 같은 주석에 있다 */
export type ObserveOutcome =
  | { kind: 'REFUSED'; code: string; status: number; extra?: Record<string, any> }
  | {
      kind: 'RECORDED';
      phase: string;
      waitMs: number;
      observed: ReturnType<typeof legacySmokeExposureVerdict>;
      observedAtMs: number;
      reason: string;
    };

/**
 * 거래소를 읽어 관측 하나를 적는다.
 *
 * **진입 허가를 내리지 않는다.** 시작 직전에 거래소를 다시 읽는 것은
 * 그대로다.
 */
export async function observeAndRecord(i: {
  sb: any;
  row: ObserveRow;
  nowMs: number;
  sha?: string | null;
}): Promise<ObserveOutcome> {
  const { sb, row } = i;

  const creds = await loadBinanceCreds(sb, row.user_id, row.connection_id);
  if (!creds.ok || creds.exchange !== 'binance'
      || creds.isTestnetRaw !== true || creds.testnet !== true
      || !creds.key || !creds.secret) {
    return { kind: 'REFUSED', code: 'VERIFIED_TESTNET_REQUIRED', status: 409 };
  }

  // GET 세 번. 하나라도 못 읽으면 `legacySmokeExposureVerdict`가 UNKNOWN이다.
  let observed: ReturnType<typeof legacySmokeExposureVerdict>;
  try {
    const [positionRead, regularOrderRead, algoOrderRead] = await Promise.all([
      getFuturesPositions(creds.key, creds.secret, true),
      getFuturesOpenOrders(creds.key, creds.secret, true, row.symbol),
      getFuturesOpenAlgoOrders(creds.key, creds.secret, true, row.symbol),
    ]);
    observed = legacySmokeExposureVerdict({
      symbol: row.symbol, positionRead, regularOrderRead, algoOrderRead,
    });
  } catch {
    observed = legacySmokeExposureVerdict({
      symbol: row.symbol, positionRead: null, regularOrderRead: null, algoOrderRead: null,
    });
  }

  const plan = planAttestation({
    current: row.steps?._attestation,
    observation: observationOf(observed, i.nowMs),
    nowMs: i.nowMs, method: ATTEST_METHOD, env: 'TESTNET',
    sha: i.sha ?? null,
  });

  // ── 쓰기 ──
  //
  // **덧붙이기만 한다.** 기존 steps를 통째로 바꾸지 않고 `_attestation`
  // 칸만 교체한다. 그리고 id·user_id·connection_id를 전부 조건에 걸고
  // 되읽어 **정확히 한 줄**을 확인한다. 0행은 성공이 아니다 — 그 사이에
  // 줄이 바뀌었거나 남의 줄을 건드린 것이다.
  const steps = { ...(row.steps && typeof row.steps === 'object' ? row.steps : {}) };
  if (plan.attestation == null) delete (steps as any)._attestation;
  else (steps as any)._attestation = plan.attestation;

  let wrote: any;
  try {
    wrote = await (sb as any).from('smoke_tests')
      .update({ steps })
      .eq('id', row.id).eq('user_id', row.user_id).eq('connection_id', row.connection_id)
      .eq('state', 'UNKNOWN').eq('mode', 'TESTNET')
      // Compare the snapshot as jsonb. A concurrent settler/observer must win
      // rather than have new failure evidence erased by our stale copy.
      .eq('steps', JSON.stringify(row.steps))
      .select('id');
  } catch (e: any) {
    return { kind: 'REFUSED', code: 'ATTESTATION_WRITE_FAILED', status: 503, extra: { reason: String(e?.message ?? e) } };
  }
  if (wrote?.error) {
    return { kind: 'REFUSED', code: 'ATTESTATION_WRITE_FAILED', status: 503, extra: { reason: String(wrote.error?.message ?? wrote.error) } };
  }
  // `error: null`인데 0행인 경우가 있다. 그걸 성공으로 적으면 적히지도
  // 않은 관측 위에 다음 회차가 열린다.
  if (!Array.isArray(wrote?.data) || wrote.data.length !== 1 || wrote.data[0]?.id !== row.id) {
    return { kind: 'REFUSED', code: 'ATTESTATION_WRITE_UNCONFIRMED', status: 409,
      extra: { rows: Array.isArray(wrote?.data) ? wrote.data.length : null } };
  }

  return {
    kind: 'RECORDED', phase: plan.phase, waitMs: plan.waitMs,
    observed, observedAtMs: i.nowMs, reason: plan.reason,
  };
}
