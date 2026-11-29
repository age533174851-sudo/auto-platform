// src/lib/engine/paperRunnerStatus.test.ts
//
// **이 시험이 지키는 것:**
// 1. "모른다"가 "돌고 있다"로 바뀌지 않는다 (예전 핵심).
// 2. 회차가 실제로 신선하게 들어오면, 어느 깨우기 경로가 살아 있는지와
//    상관없이 "돌고 있다"로 적는다 — paper-tick 워크플로가 생긴 뒤에도
//    옛 판정이 "RUNNER_DOWN"이라고 거짓으로 적던 자리(2026-11-29).
//
// 두 깨우기 경로 (2026-11 이후)
// ─────────────────────────────
//   · Fly 워커 → /api/paper/exit-monitor
//   · GitHub Actions paper-tick.yml → /api/paper/exit-monitor (15분마다)
//
// 두 경로 중 어느 쪽이 깨우더라도 `paper_automation_runs`에 같은 행이
// 남는다. 그래서 "회차가 신선하다"는 사실은 **깨우기 경로를 특정하지
// 않고도** RUNNING을 증명한다. 워커 심장박동은 "어느 쪽이 깨우는지" 라벨
// (source)로만 쓴다.
import { test, eq, assert } from '../../test/harness';
import { paperRunnerStatus, UNKNOWN_INTERVAL_MS } from './paperRunnerStatus';

const NOW = 1_800_000_000_000;
const base = {
  nowMs: NOW, enabledBots: 2,
  workerLastSeen: NOW - 5_000,
  lastRunAt: NOW - 20_000,
  shortestIntervalSec: 60,
};

export function runPaperRunnerStatusTests() {
  console.log('[모의 자동매매 가동 — 깨우기 경로 둘(워커·외부 ticker)을 판정이 가린다]');

  test('켜진 봇이 있고 워커가 살아 있고 회차가 신선하면 돌고 있다 (source=WORKER)', () => {
    const s = paperRunnerStatus(base);
    eq(s.code, 'RUNNING');
    eq(s.running, true);
    eq(s.source, 'WORKER');
    eq(s.enabledBots, 2);
    assert(/Fly 워커가 깨우고 있습니다/.test(s.reason), s.reason);
  });

  // ★ 이 시험이 2026-11-29에 고친 버그의 회귀 보호다.
  test('★ 워커가 죽어도 회차가 신선하면 외부 ticker로 돌고 있다 (source=EXTERNAL_TICKER)', () => {
    // WORKER_STALE_MS보다 확실히 오래 — 하루 전
    const s = paperRunnerStatus({
      ...base, workerLastSeen: NOW - 86_400_000, lastRunAt: NOW - 20_000,
    });
    eq(s.code, 'RUNNING');
    eq(s.running, true);
    eq(s.source, 'EXTERNAL_TICKER');
    assert(/외부 깨우기/.test(s.reason), s.reason);
    assert(/Fly 워커는 안 오지만/.test(s.reason), s.reason);
  });

  test('★ 등록된 워커가 없어도 회차가 신선하면 외부 ticker로 돌고 있다', () => {
    const s = paperRunnerStatus({ ...base, workerLastSeen: null, lastRunAt: NOW - 20_000 });
    eq(s.code, 'RUNNING');
    eq(s.running, true);
    eq(s.source, 'EXTERNAL_TICKER');
    assert(/등록된 Fly 워커는 없지만/.test(s.reason), s.reason);
  });

  test('심장박동 조회 실패 + 회차 신선 → RUNNING 이지만 source는 UNKNOWN', () => {
    const s = paperRunnerStatus({
      ...base, workerLastSeen: null, heartbeatReadFailed: true, lastRunAt: NOW - 20_000,
    });
    eq(s.code, 'RUNNING');
    eq(s.running, true);
    eq(s.source, 'UNKNOWN');
    assert(/회차가 신선합니다/.test(s.reason), s.reason);
  });

  // ── "모른다"가 "돌고 있다"로 바뀌지 않는다: 회차가 안 신선할 때만 적용 ──

  test('★ 심장박동 조회 실패 + 회차도 멈춤 → RUNNER_UNKNOWN (false)', () => {
    const s = paperRunnerStatus({
      ...base, workerLastSeen: null, heartbeatReadFailed: true,
      lastRunAt: NOW - 86_400_000,  // 하루 전 = STALE
    });
    eq(s.code, 'RUNNER_UNKNOWN');
    eq(s.running, false);
    assert(/확인하지 못했습니다/.test(s.reason), s.reason);
  });

  test('★ 워커 등록 없음 + 회차도 멈춤 → RUNNER_DOWN (아무도 돌리지 않음)', () => {
    const s = paperRunnerStatus({
      ...base, workerLastSeen: null, lastRunAt: NOW - 86_400_000,
    });
    eq(s.code, 'RUNNER_DOWN');
    eq(s.running, false);
    assert(/등록된 Fly 워커가 없고/.test(s.reason), s.reason);
    assert(/아무도 돌리지 않습니다/.test(s.reason), s.reason);
  });

  test('★ 워커 심장박동 밀림 + 회차도 멈춤 → RUNNER_DOWN', () => {
    const s = paperRunnerStatus({
      ...base, workerLastSeen: NOW - 86_400_000, lastRunAt: NOW - 86_400_000,
    });
    eq(s.code, 'RUNNER_DOWN');
    eq(s.running, false);
    assert(/Fly 워커 심장박동도 밀렸고/.test(s.reason), s.reason);
    assert(/아무도 돌리지 않습니다/.test(s.reason), s.reason);
  });

  test('켠 봇이 없으면 고장이 아니다 — 실행기가 죽어 있어도 OFF다', () => {
    const s = paperRunnerStatus({ ...base, enabledBots: 0, workerLastSeen: NOW - 86_400_000 });
    eq(s.code, 'OFF');
    eq(s.running, false);
    eq(s.source, 'NONE');
    assert(/고장이 아닙니다/.test(s.reason), s.reason);
  });

  test('워커는 살아 있는데 회차 기록이 없으면 NEVER_RAN이다', () => {
    const s = paperRunnerStatus({ ...base, lastRunAt: null });
    eq(s.code, 'NEVER_RAN');
    eq(s.running, false);
    eq(s.source, 'WORKER');
    eq(s.ageMs, null);
  });

  test('마지막 회차가 주기의 10배를 넘고 워커는 살아 있으면 OVERDUE다', () => {
    // 주기 60초 → 600초를 넘으면 STALE
    const s = paperRunnerStatus({ ...base, lastRunAt: NOW - 601_000 });
    eq(s.code, 'OVERDUE');
    eq(s.running, false);
    eq(s.source, 'WORKER');
  });

  test('주기의 3배를 넘으면 늦었다고 적되 돌고 있는 것은 맞다 (LAGGING · RUNNING)', () => {
    const s = paperRunnerStatus({ ...base, lastRunAt: NOW - 200_000 });
    eq(s.code, 'RUNNING');
    eq(s.running, true);
    eq(s.freshness, 'LAGGING');
    assert(/평소보다 늦습니다/.test(s.reason), s.reason);
  });

  // 봇 주기를 모를 때 `assess`의 POLLED 기본값(10초)을 그대로 쓰면
  // 1분 전 회차도 '멈춤'이 된다 — 모른다는 이유로 빨간불을 켜지 않는다.
  test('주기를 모르면 보수적인 간격을 쓴다 — 모른다고 빨간불을 켜지 않는다', () => {
    const s = paperRunnerStatus({ ...base, shortestIntervalSec: null, lastRunAt: NOW - 60_000 });
    eq(s.code, 'RUNNING');
    const stale = paperRunnerStatus({
      ...base, shortestIntervalSec: null, lastRunAt: NOW - (UNKNOWN_INTERVAL_MS * 10 + 1_000),
    });
    eq(stale.code, 'OVERDUE');
  });

  test('ISO 문자열 시각도 읽는다 — 라우트가 주는 모양 그대로', () => {
    const s = paperRunnerStatus({
      ...base,
      workerLastSeen: new Date(NOW - 5_000).toISOString(),
      lastRunAt: new Date(NOW - 20_000).toISOString(),
    });
    eq(s.code, 'RUNNING');
    eq(s.source, 'WORKER');
  });
}
