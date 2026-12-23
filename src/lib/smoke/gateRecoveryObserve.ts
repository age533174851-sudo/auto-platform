// src/lib/smoke/gateRecoveryObserve.ts
//
// **Gate 복구 관측 한 번 — 거래소를 읽고, 비어 있을 때만 적는다.**
//
// 왜 모듈로 뺐나
// ──────────────
// 이 판단은 원래 `gate-flat-evidence/route.ts` 안에만 있었고, 그 라우트는
// 사용자 토큰(`resolveUserId`)에 묶여 있어 워커가 부를 수 없었다. 워커 쪽에
// 같은 판단을 한 벌 더 쓰면 `CLAUDE.md` 가 적어 둔 두 번째 고장이 된다:
//
//   "경로가 둘인데 한쪽만 고침 — 같은 판단이 두 곳에 있으면 언젠가 갈린다."
//
// 그래서 **같은 파일을 두 라우트가 부른다.** 화면(`gate-flat-evidence`)과
// 워커(`attest-continue`)가 거래소를 같은 방법으로 읽고 같은 조건으로 적는다.
//
// 바뀌지 않은 것
// ──────────────
//   · 못 읽으면 `UNREADABLE` 이다 — **0 으로 적지 않는다**
//   · 셋 다 0 일 때만 적는다 (`FLAT`)
//   · 적을 때는 되읽어 **정확히 한 줄**을 확인한다. 0행은 성공이 아니다
//   · `ORDERS_ZERO=FAIL` 판정 자체는 **그대로 둔다** — 과거를 고치지 않는다
//   · 진입 허가를 내리지 않는다. 시작 직전에 거래소를 다시 읽는 것은 그대로다
import { readGateTestnetExposure } from '../exchanges/gateFutures';
import { loadFuturesCreds } from '../exchanges/loadCreds';
import { GATE_RECOVERY_KEY, nextGateRecoveryObservation } from './gateRecovery';

/** `smoke_tests` 한 줄에서 관측에 필요한 것만 */
export interface GateObserveRow {
  id: string;
  user_id: string;
  connection_id: string;
  symbol: string;
  steps?: Record<string, unknown> | null;
}

export type GateObserveOutcome =
  | { kind: 'REFUSED'; code: string; status: number; extra?: Record<string, any> }
  | {
      kind: 'OBSERVED';
      /** `UNREADABLE` · `FLAT` · `EXPOSURE_PRESENT` */
      code: 'UNREADABLE' | 'FLAT' | 'EXPOSURE_PRESENT';
      readable: boolean;
      flat: boolean;
      counts: Awaited<ReturnType<typeof readGateTestnetExposure>>;
      /** `persist` 이고 `FLAT` 일 때만 채워진다 */
      recorded: {
        code: 'OBSERVED' | 'WAIT' | 'CONFIRMED';
        /** 실제로 DB 에 적었는가 (`WAIT` 과 이미 끝난 줄은 false) */
        wrote: boolean;
        /** 적힌(또는 이미 있던) 첫·두 번째 확인 시각 */
        evidence: { firstAt: number; confirmedAt: number | null };
      } | null;
      observedAtMs: number;
    };

/**
 * 거래소를 읽고, `persist` 이며 셋 다 0 일 때만 `_gateRecovery` 를 적는다.
 *
 * `contract` 를 호출부가 넘기는 이유: 종목→계약 변환(`toGateContract`)이
 * 실패하면 **거래소를 읽기 전에** 거절해야 하고, 그 거절 문구는 경로마다
 * 다르다.
 */
export async function observeGateExposure(i: {
  db: any;
  row: GateObserveRow;
  contract: string;
  nowMs: number;
  persist: boolean;
}): Promise<GateObserveOutcome> {
  const { db, row } = i;

  const creds = await loadFuturesCreds(db, row.user_id, row.connection_id);
  if (!creds.ok || creds.exchange !== 'gate' || creds.isTestnetRaw !== true
      || creds.testnet !== true || !creds.key || !creds.secret) {
    return { kind: 'REFUSED', code: 'VERIFIED_GATE_TESTNET_REQUIRED', status: 409 };
  }

  // GET 세 번. 하나라도 못 읽으면 그 칸이 `null` 이다.
  const counts = await readGateTestnetExposure(creds.key, creds.secret, i.contract);
  const values = Object.values(counts);
  const readable = values.every(count => count !== null);
  const flat = values.every(count => count === 0);
  const base = {
    kind: 'OBSERVED' as const,
    code: (!readable ? 'UNREADABLE' : flat ? 'FLAT' : 'EXPOSURE_PRESENT') as
      'UNREADABLE' | 'FLAT' | 'EXPOSURE_PRESENT',
    readable, flat, counts, observedAtMs: i.nowMs,
  };
  if (!i.persist || !flat) return { ...base, recorded: null };

  const observation = nextGateRecoveryObservation(row.steps?.[GATE_RECOVERY_KEY], i.nowMs);
  if (!observation.write) {
    return { ...base, recorded: { code: observation.code, wrote: false, evidence: observation.evidence } };
  }

  // ── 쓰기 ──
  //
  // **덧붙이기만 한다.** `_gateRecovery` 칸만 교체하고, 스냅샷을 조건에 걸어
  // 그 사이 줄이 바뀌었으면 진다. 되읽어 **정확히 이 줄**을 확인한다.
  const steps = { ...(row.steps && typeof row.steps === 'object' ? row.steps : {}) };
  (steps as any)[GATE_RECOVERY_KEY] = observation.evidence;

  let saved: any;
  try {
    saved = await (db as any).from('smoke_tests')
      .update({ steps })
      .eq('id', row.id).eq('user_id', row.user_id).eq('connection_id', row.connection_id)
      .eq('symbol', row.symbol).eq('mode', 'TESTNET').eq('state', 'FAIL')
      .filter('steps', 'eq', JSON.stringify(row.steps))
      .select('id');
  } catch (e: any) {
    return { kind: 'REFUSED', code: 'OBSERVATION_WRITE_FAILED', status: 503,
      extra: { reason: String(e?.message ?? e) } };
  }
  if (saved?.error) {
    return { kind: 'REFUSED', code: 'OBSERVATION_WRITE_FAILED', status: 503,
      extra: { reason: String(saved.error?.message ?? saved.error) } };
  }
  // `error: null` 인데 0행인 경우가 있다. 그걸 성공으로 적으면 적히지도 않은
  // 관측 위에 차단 해제가 올라간다.
  if (!Array.isArray(saved?.data) || saved.data.length !== 1 || saved.data[0]?.id !== row.id) {
    return { kind: 'REFUSED', code: 'OBSERVATION_WRITE_UNCONFIRMED', status: 409,
      extra: { rows: Array.isArray(saved?.data) ? saved.data.length : null } };
  }

  return { ...base, recorded: { code: observation.code, wrote: true, evidence: observation.evidence } };
}
