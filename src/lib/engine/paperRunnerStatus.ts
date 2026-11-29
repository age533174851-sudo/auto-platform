// src/lib/engine/paperRunnerStatus.ts
//
// **"모의 자동매매가 지금 돌고 있냐"에 값으로 답한다.**
//
// 왜 이 파일이 필요했나
// ─────────────────────
// 2026-11-16에 그 질문을 받았고 답하지 못했다. 화면도, 라우트도,
// "켜져 있다"까지만 말하고 **누가 그것을 깨우고 있는지는 말하지 않았다.**
//
// 깨우는 길은 둘이다 (2026-11 이후)
// ─────────────────────────────────
//
//   1. Fly 워커 → `/api/paper/exit-monitor` → `runDuePaperAutomation()`
//   2. GitHub Actions `.github/workflows/paper-tick.yml` (15분마다)
//      → 같은 `/api/paper/exit-monitor` → 같은 `runDuePaperAutomation()`
//
// paper-tick 워크플로가 생긴 이유는 "워커 하나였고 워커가 꺼져 있으면
// 모의매매가 한 건도 안 돌았기" 때문이다. **그 워크플로가 생긴 뒤로는
// 워커가 꺼져 있어도 외부 깨우기로 회차가 돈다.**
//
// 이 파일이 예전에 가졌던 실수
// ────────────────────────────
// `workerAlive === false`를 가장 먼저 봐서, 워커 심장박동이 밀리면
// **회차가 멀쩡히 돌고 있는데도 "RUNNER_DOWN · 아무도 돌리지 않습니다"**
// 라고 적었다. 두 번째 깨우기 경로가 생겼는데 판정은 그대로였다 —
// 저장소에서 가장 자주 나는 고장(같은 판단이 두 곳에 있는데 한쪽만 고침).
//
// **지금은 회차 신선도가 1차 신호다.** 회차가 신선하면 **누군가 깨우고
// 있는 것**이고, 워커 심장박동은 "둘 중 어느 쪽이 깨우는지" 라벨로만
// 쓴다. 회차가 멈췄을 때만 워커 상태로 "왜 멈췄는지"를 가린다.
//
// 모르는 것은 "정상"이 아니다
// ───────────────────────────
// 회차 기록도 없고 워커도 확인 못 하면 `RUNNER_UNKNOWN`이다 — 확인하지
// 못한 것을 "돌고 있다"로 적지 않는다.
//
// 무엇을 새로 만들지 않았나
// ─────────────────────────
// 판단을 두 곳에 두지 않는다. 임계값은 기존 함수가 정한다:
//
//   · 워커가 살아 있는가  → `runtime/workerPlan.ts`의 `workerAlive`
//   · 마지막 회차가 신선한가 → `engine/dataQuality.ts`의 `assess`
//
// 이 파일은 그 둘을 합쳐 한 문장으로 만든다.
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
  /** 두 깨우기 경로(Fly 워커·외부 ticker) 전부 안 오고 회차도 멈췄다 */
  | 'RUNNER_DOWN'
  /** 깨우기 경로 상태를 확인하지 못했다 */
  | 'RUNNER_UNKNOWN'
  /** 깨우기는 오는데 **회차 기록이 하나도 없다** */
  | 'NEVER_RAN'
  /** 마지막 회차가 너무 오래됐다 */
  | 'OVERDUE'
  /** 돌고 있다 (headline 안에 어느 경로가 깨우는지 적는다) */
  | 'RUNNING';

/**
 * 누가 지금 이 회차를 깨우고 있는가.
 *
 * `paper-tick` 워크플로가 생긴 뒤로 깨우는 쪽이 둘이므로, 사용자가 화면에서
 * 보는 "돌고 있습니다"에는 **어느 쪽**이 깨우고 있는지 라벨이 붙는다.
 * 그래야 Fly 워커가 꺼져 있을 때도 "RUNNING (외부 ticker)"로 보여서,
 * 사용자가 "워커를 다시 켜야 하나" 하고 혼동하지 않는다.
 */
export type PaperRunnerSource =
  /** Fly 워커 심장박동이 신선하다 — 워커가 깨우고 있는 것으로 본다 */
  | 'WORKER'
  /** 워커는 안 오는데 회차는 신선하다 — 외부 ticker(GitHub Actions 등)가 깨우고 있다 */
  | 'EXTERNAL_TICKER'
  /** 깨우기 경로를 특정할 수 없다 (상태 모름) */
  | 'UNKNOWN'
  /** 아무도 안 깨운다 */
  | 'NONE';

export interface PaperRunnerStatus {
  code: PaperRunnerCode;
  /** **지금 모의 자동매매가 돌고 있다고 말해도 되는가** */
  running: boolean;
  enabledBots: number;
  /** 마지막 회차의 신선도 (`dataQuality.assess`가 판정) */
  freshness: Freshness;
  /** 마지막 회차가 얼마나 됐나. **모르면 null** */
  ageMs: number | null;
  /** 누가 깨우고 있는가 (headline에 들어가는 라벨의 소스) */
  source: PaperRunnerSource;
  headline: string;
  reason: string;
}

const ms = (v: any): number | null => {
  if (v == null || typeof v === 'boolean') return null;
  const n = typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(n) ? n : null;
};

/**
 * 모의 자동매매 가동 상태.
 *
 * 순서가 곧 규칙이다:
 *   1. 켠 것이 없으면 고장이 아니다 → OFF
 *   2. **회차가 신선하면 누군가 깨우고 있는 것이다** → RUNNING
 *      (워커 상태로는 어느 쪽이 깨우는지 라벨만 붙인다)
 *   3. 회차가 안 신선하면 워커 상태로 "왜 멈췄는지" 가린다
 *      - 워커 상태 모름    → RUNNER_UNKNOWN
 *      - 워커 등록 안 됨   → RUNNER_DOWN
 *      - 워커 심장박동 밀림 → RUNNER_DOWN
 *      - 워커 살아 있는데 회차 없음 → NEVER_RAN
 *      - 워커 살아 있는데 회차 밀림 → OVERDUE
 *
 * 이 순서를 뒤집은 적이 있었고(워커 먼저 → 회차 나중), 그러면 외부 ticker가
 * 멀쩡히 깨우는데 "RUNNER_DOWN"으로 적힌다. 2026-11에 paper-tick 워크플로가
 * 생긴 뒤 그 판정은 거짓이 됐다.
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
   * 실행기가 없는 것이고, 뒤는 모르는 것이다. 둘을 같은 문장으로 적으면
   * 둘 중 하나는 거짓말이 된다.
   */
  heartbeatReadFailed?: boolean;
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

  // 워커 상태를 라벨 소스로 미리 계산해 둔다 (RUNNING·멈춤 양쪽에서 쓴다).
  const workerState: 'live' | 'dead' | 'none' | 'unknown' =
    i.heartbeatReadFailed === true ? 'unknown'
    : (() => {
        const lastSeenMs = ms(i.workerLastSeen);
        if (lastSeenMs == null) return 'none';
        const alive = workerAlive(i.nowMs, lastSeenMs);
        if (alive === true) return 'live';
        if (alive === false) return 'dead';
        return 'unknown';
      })();

  const base = { enabledBots, freshness: a.freshness, ageMs: a.ageMs };

  if (enabledBots === 0) {
    return {
      ...base, code: 'OFF', running: false, source: 'NONE',
      headline: '켜진 모의 봇 없음',
      reason: '봇이 하나도 켜져 있지 않습니다 — 고장이 아닙니다',
    };
  }

  // ── 1차 신호: 회차가 신선하면 **누군가 깨우고 있는 것**이다 ──
  //
  // paper-tick 워크플로가 생긴 뒤로 깨우는 쪽이 둘이라, 워커가 꺼져 있어도
  // 외부 ticker가 깨우면 회차는 신선하게 돈다. 이 사실을 가리지 않는다.
  if (a.freshness === 'FRESH' || a.freshness === 'LAGGING') {
    const source: PaperRunnerSource =
      workerState === 'live' ? 'WORKER'
      : workerState === 'dead' || workerState === 'none' ? 'EXTERNAL_TICKER'
      : 'UNKNOWN';
    const wakerLabel =
      source === 'WORKER' ? 'Fly 워커가 깨우고 있습니다'
      : source === 'EXTERNAL_TICKER'
          ? (workerState === 'dead'
              ? 'Fly 워커는 안 오지만 외부 깨우기(GitHub Actions 등)로 돌고 있습니다'
              : '등록된 Fly 워커는 없지만 외부 깨우기(GitHub Actions 등)로 돌고 있습니다')
      : '깨우는 쪽은 확인 못 했지만 회차가 신선합니다 — 어딘가가 깨우고 있는 것으로 봅니다';
    const laggingNote = a.freshness === 'LAGGING' ? ' — 평소보다 늦습니다' : '';
    return {
      ...base, code: 'RUNNING', running: true, source,
      headline: `켜진 봇 ${enabledBots}개 · 돌고 있습니다`,
      reason: `${wakerLabel} · 마지막 회차 ${formatAge(a.ageMs)} 전${laggingNote}`,
    };
  }

  // ── 회차가 안 신선하다. 왜 멈췄는지 워커 상태로 가린다 ──

  if (workerState === 'unknown') {
    return {
      ...base, code: 'RUNNER_UNKNOWN', running: false, source: 'UNKNOWN',
      headline: `켜진 봇 ${enabledBots}개 · 깨우기 상태 모름`,
      reason: '회차 기록도 신선하지 않고 Fly 워커 심장박동도 확인하지 못했습니다 — '
        + '확인하지 못한 것을 "돌고 있다"로 적지 않습니다',
    };
  }

  if (workerState === 'none') {
    return {
      ...base, code: 'RUNNER_DOWN', running: false, source: 'NONE',
      headline: `켜진 봇 ${enabledBots}개 · 등록된 실행기 없음`,
      reason: '등록된 Fly 워커가 없고 외부 ticker로도 최근 회차가 들어오지 않았습니다 — '
        + '봇을 켜 두어도 아무도 돌리지 않습니다',
    };
  }

  if (workerState === 'dead') {
    return {
      ...base, code: 'RUNNER_DOWN', running: false, source: 'NONE',
      headline: `켜진 봇 ${enabledBots}개 · 실행기 없음`,
      reason: 'Fly 워커 심장박동도 밀렸고 외부 ticker로도 최근 회차가 들어오지 않았습니다 — '
        + '봇을 켜 두어도 아무도 돌리지 않습니다',
    };
  }

  // 워커는 살아 있는데 회차가 신선하지 않다.
  if (lastRunMs == null) {
    return {
      ...base, code: 'NEVER_RAN', running: false, source: 'WORKER',
      headline: `켜진 봇 ${enabledBots}개 · 회차 기록 없음`,
      reason: 'Fly 워커는 살아 있는데 이 계정의 회차 기록이 하나도 없습니다 — '
        + '아직 한 번도 돌지 않았거나 기록을 읽지 못했습니다',
    };
  }

  return {
    ...base, code: 'OVERDUE', running: false, source: 'WORKER',
    headline: `켜진 봇 ${enabledBots}개 · 회차가 밀렸습니다`,
    reason: `Fly 워커는 살아 있는데 마지막 회차가 ${formatAge(a.ageMs)} 지났습니다`,
  };
}
