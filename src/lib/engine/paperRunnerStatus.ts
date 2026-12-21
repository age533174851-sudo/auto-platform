// src/lib/engine/paperRunnerStatus.ts
//
// **"모의 자동매매가 지금 돌고 있냐"에 값으로 답한다.**
//
import { workerAlive } from '../runtime/workerPlan';
import { assess, formatAge, type DataSource, type Freshness } from './dataQuality';

/**
 * 봇 주기를 못 읽었을 때 쓰는 간격.
 *
 * `assess`의 POLLED 기본값은 10초다 — 호가처럼 자주 오는 값을 위한
 * 값이라서, 수십 초~분 단위인 봇 주기에 그대로 쓰면 **멀쩡한 회차를
 * '멈춤'으로 적는다.** 모를 때 성급히 빨간불을 켜지 않기 위한 보수적
 * 하한이고, 이 값으로 "정상"을 주장하지는 않는다.
 */
export const UNKNOWN_INTERVAL_MS = 10 * 60_000;

export type PaperRunnerCode =
  /** 켜진 봇이 없다 — 고장이 아니다 */
  | 'OFF'
  /** 주 실행기(Fly 워커)가 오지 않는다. **켜 두어도 아무도 돌리지 않는다** */
  | 'RUNNER_DOWN'
  /** 실행기가 살아 있는지 확인하지 못했다 */
  | 'RUNNER_UNKNOWN'
  /** 켜져 있고 실행기도 오는데 **회차 기록이 하나도 없다** */
  | 'NEVER_RAN'
  /** 마지막 회차가 너무 오래됐다 */
  | 'OVERDUE'
  /** 돌고 있다 */
  | 'RUNNING';

export interface PaperRunnerStatus {
  code: PaperRunnerCode;
  /** **지금 모의 자동매매가 돌고 있다고 말해도 되는가** */
  running: boolean;
  enabledBots: number;
  /** 마지막 회차의 신선도 (`dataQuality.assess`가 판정) */
  freshness: Freshness;
  /** 마지막 회차가 얼마나 됐나. **모르면 null** */
  ageMs: number | null;
  headline: string;
  reason: string;
}

/**
 * 회차 기록이 **`null` 일 때** 쓰는 말. 두 분기가 이 하나를 쓴다.
 *
 * `lastRunAt` 이 `null` 인 것은 두 가지다 — **한 번도 안 돌았거나, 기록을
 * 읽지 못했거나.** 호출부(`/api/paper/automation`)는 봇별 최신 회차 조회가
 * 실패하면 그 봇을 빈 값으로 넘긴다. 그래서 `null` 을 「없음」으로 단정하면
 * 조회가 실패한 날 **있는 기록을 없다고 적는** 것이 된다.
 *
 * 같은 미지에 두 분기가 서로 다른 말을 하고 있었다 (실행으로 확인):
 *   · 실행기 살아있음 분기 → "아직 한 번도 돌지 않았거나 기록을 읽지 못했습니다"
 *   · 예약 대체 분기       → "완료된 평가 없음" / "완료된 평가 기록이 없습니다"
 * 뒤쪽이 단정이다. 문장을 두 곳에 두면 한쪽만 고쳐진다 — 그래서 한 곳에 둔다.
 *
 * `heartbeatReadFailed` 를 따로 받는 것과 같은 이유다: 확인하지 못한 것을
 * 확인한 것처럼 적지 않는다.
 */
export const NO_RUN_RECORD_HEADLINE = '회차 기록 확인 안 됨';
export const NO_RUN_RECORD_REASON =
  '완료된 회차 기록이 하나도 읽히지 않았습니다 — 아직 한 번도 돌지 않았거나 기록을 읽지 못했습니다';

const ms = (v: any): number | null => {
  if (v == null || typeof v === 'boolean') return null;
  const n = typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(n) ? n : null;
};

/**
 * 모의 자동매매 가동 상태.
 *
 * 순서가 곧 규칙이다 — `workerPlan`이 쓰는 것과 같은 순서다:
 *   1. 켠 것이 없으면 고장이 아니다
 *   2. 주 실행기가 안 오면 나머지는 볼 필요가 없다
 *   3. 실행기 상태를 **못 읽었으면 정상이라고 말하지 않는다**
 *   4. 한 번도 안 돌았으면 돌고 있다고 말하지 않는다
 *   5. 마지막 회차가 멈춘 수준이면 경고
 */
export function paperRunnerStatus(i: {
  nowMs: number;
  /** `enabled === true`인 봇 수. 문자열 'false'는 truthy이므로 호출자가 엄격히 센다 */
  enabledBots: number;
  /** `worker_heartbeat`의 마지막 시각. 행이 없으면 null */
  workerLastSeen: number | string | null;
  /**
   * 심장박동 **조회 자체가 실패했는가.**
   *
   * "읽었는데 워커가 하나도 없다"와 "못 읽었다"는 다른 사실이다. 앞은
   * 실행기가 없는 것이고(= 아무도 안 돌린다), 뒤는 모르는 것이다.
   * 둘을 같은 문장으로 적으면 둘 중 하나는 거짓말이 된다.
   */
  heartbeatReadFailed?: boolean;
  /** 예약 대체 경로가 설정되어 있는가. 선언된 주기는 실제 실행·현재 생존의 증거가 아니다. */
  allowScheduledFallback?: boolean;
  /** 마지막 회차 시각. 기록이 없거나 못 읽었으면 null */
  lastRunAt: number | string | null;
  /** 켜진 봇 중 **가장 짧은** 주기(초). 모르면 null — 그때는 기본 간격을 쓴다 */
  shortestIntervalSec: number | null;
}): PaperRunnerStatus {
  const enabledBots = Number.isFinite(i.enabledBots) && i.enabledBots > 0 ? Math.floor(i.enabledBots) : 0;
  const lastRunMs = ms(i.lastRunAt);
  const intervalSec = Number.isFinite(i.shortestIntervalSec as number) && (i.shortestIntervalSec as number) > 0
    ? (i.shortestIntervalSec as number) : null;

  const src: DataSource = {
    kind: 'POLLED', origin: '모의 자동매매 회차', label: '마지막 회차',
    asOf: lastRunMs,
    expectedIntervalMs: intervalSec ? intervalSec * 1000 : UNKNOWN_INTERVAL_MS,
  };
  const a = assess(src, i.nowMs);
  const base = { enabledBots, freshness: a.freshness, ageMs: a.ageMs };

  if (enabledBots === 0) {
    return {
      ...base, code: 'OFF', running: false,
      headline: '켜진 모의 봇 없음',
      reason: '봇이 하나도 켜져 있지 않습니다 — 고장이 아닙니다',
    };
  }

  const lastSeenMs = ms(i.workerLastSeen);
  if (i.allowScheduledFallback && (i.heartbeatReadFailed || workerAlive(i.nowMs, lastSeenMs) !== true)) {
    // 완료 이력은 과거 실행의 증거다. 현재 워커 생존이나 예약 전달을 보장하지 않는다.
    // 기록 신선도도 예약 선언(15분)이 아닌 이 봇의 설정 주기로 판정한다.
    if (lastRunMs != null && a.freshness !== 'STALE' && a.freshness !== 'NONE') {
      return { ...base, code: 'RUNNER_UNKNOWN', running: false,
        headline: '최근 평가 확인됨 · 현재 가동 미확인',
        reason: `마지막 완료 ${formatAge(a.ageMs)} 전 · 현재 가동과 예약 실행 간격은 미확인` };
    }
    return { ...base, code: lastRunMs == null ? 'NEVER_RAN' : 'OVERDUE',
      running: false,
      headline: lastRunMs == null ? NO_RUN_RECORD_HEADLINE : '평가 지연',
      reason: lastRunMs == null
        ? `${NO_RUN_RECORD_REASON} · 현재 가동과 예약 실행 간격은 미확인`
        : `마지막 완료 ${formatAge(a.ageMs)} 전 · 봇 주기 대비 평가 지연 · 현재 가동과 예약 실행 간격은 미확인` };
  }

  if (i.heartbeatReadFailed === true) {
    return {
      ...base, code: 'RUNNER_UNKNOWN', running: false,
      headline: `켜진 봇 ${enabledBots}개 · 실행기 상태 모름`,
      reason: '실행기(Fly 워커)의 심장박동을 조회하지 못했습니다 — '
        + '확인하지 못한 것을 "돌고 있다"로 적지 않습니다',
    };
  }

  if (lastSeenMs == null) {
    // 조회는 됐는데 행이 없다 = 등록된 워커가 **없다.** 모르는 것이 아니다.
    return {
      ...base, code: 'RUNNER_DOWN', running: false,
      headline: `켜진 봇 ${enabledBots}개 · 등록된 실행기 없음`,
      reason: '모의 자동매매를 깨우는 Fly 워커가 등록되어 있지 않습니다 — '
        + '봇을 켜 두어도 아무도 돌리지 않습니다',
    };
  }

  const alive = workerAlive(i.nowMs, lastSeenMs);

  if (alive === false) {
    return {
      ...base, code: 'RUNNER_DOWN', running: false,
      headline: `켜진 봇 ${enabledBots}개 · 실행기 없음`,
      reason: '모의 자동매매를 깨우는 것은 Fly 워커 하나뿐입니다. '
        + '그 워커가 오지 않습니다 — 봇을 켜 두어도 아무도 돌리지 않습니다',
    };
  }
  if (alive === null) {
    // `lastSeenMs`가 숫자인데도 null이 나오는 경우 — 판정이 바뀌어도
    // 여기서 "정상"으로 흘러가지 않게 남겨 둔다.
    return {
      ...base, code: 'RUNNER_UNKNOWN', running: false,
      headline: `켜진 봇 ${enabledBots}개 · 실행기 상태 모름`,
      reason: '실행기(Fly 워커)가 살아 있는지 판정하지 못했습니다 — '
        + '확인하지 못한 것을 "돌고 있다"로 적지 않습니다',
    };
  }

  if (lastRunMs == null) {
    return {
      ...base, code: 'NEVER_RAN', running: false,
      headline: `켜진 봇 ${enabledBots}개 · ${NO_RUN_RECORD_HEADLINE}`,
      reason: `실행기는 살아 있습니다 · ${NO_RUN_RECORD_REASON}`,
    };
  }

  if (a.freshness === 'STALE' || a.freshness === 'NONE') {
    return {
      ...base, code: 'OVERDUE', running: false,
      headline: `켜진 봇 ${enabledBots}개 · 회차가 밀렸습니다`,
      reason: `실행기는 살아 있는데 마지막 회차가 ${formatAge(a.ageMs)} 지났습니다`,
    };
  }

  return {
    ...base, code: 'RUNNING', running: true,
    headline: `켜진 봇 ${enabledBots}개 · 돌고 있습니다`,
    reason: `마지막 회차 ${formatAge(a.ageMs)} 전`
      + (a.freshness === 'LAGGING' ? ' — 평소보다 늦습니다' : ''),
  };
}
