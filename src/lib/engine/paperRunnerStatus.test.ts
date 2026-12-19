// src/lib/engine/paperRunnerStatus.test.ts
//
// **이 시험이 지키는 것: "모른다"가 "돌고 있다"로 바뀌지 않는다.**
//
// 2026-11-16에 "모의매매 돌고 있냐"는 질문에 답하지 못했다. 화면은
// "켜져 있다"까지만 말했고, 그걸 깨우는 Fly 워커가 살아 있는지는 아무
// 데도 없었다. 워커가 꺼져 있으면 봇을 켜 두어도 **한 건도 돌지 않는다.**
import { test, eq, assert } from '../../test/harness';
import {
  paperRunnerStatus, UNKNOWN_INTERVAL_MS,
  NO_RUN_RECORD_HEADLINE, NO_RUN_RECORD_REASON,
} from './paperRunnerStatus';

const NOW = 1_800_000_000_000;
const base = {
  nowMs: NOW, enabledBots: 2,
  workerLastSeen: NOW - 5_000,
  lastRunAt: NOW - 20_000,
  shortestIntervalSec: 60,
};

export function runPaperRunnerStatusTests() {
  console.log('[모의 자동매매 가동 — 모르는 것을 "돌고 있다"로 적지 않는다]');

  test('켜진 봇이 있고 실행기가 살아 있고 회차가 신선하면 돌고 있다', () => {
    const s = paperRunnerStatus(base);
    eq(s.code, 'RUNNING');
    eq(s.running, true);
    eq(s.enabledBots, 2);
  });

  for (const [label, heartbeat] of [
    ['행 없음', { workerLastSeen: null }],
    ['오래된 심장박동', { workerLastSeen: NOW - 86_400_000 }],
    ['조회 실패', { workerLastSeen: NOW - 5_000, heartbeatReadFailed: true }],
    ['시각 해석 불가', { workerLastSeen: 'invalid' }],
  ] as const) {
    test(`예약 경로·${label}: 과거 완료만으로 현재 가동을 확정하지 않는다`, () => {
      const s = paperRunnerStatus({ ...base, ...heartbeat, allowScheduledFallback: true });
      eq(s.code, 'RUNNER_UNKNOWN');
      eq(s.running, false);
      eq(s.freshness, 'FRESH');
      eq(s.ageMs, 20_000);
      assert(/최근 평가/.test(s.headline), s.headline);
      assert(/마지막 완료/.test(s.reason) && /현재 가동.*미확인/.test(s.reason), s.reason);
    });
  }

  test('예약 선언의 15분 간격으로 1분 봇의 지연을 숨기지 않는다', () => {
    const s = paperRunnerStatus({ ...base, workerLastSeen: null,
      allowScheduledFallback: true, lastRunAt: NOW - 15 * 60_000 });
    eq(s.code, 'OVERDUE');
    eq(s.running, false);
    eq(s.freshness, 'STALE');
    eq(s.ageMs, 15 * 60_000);
    assert(/마지막 완료/.test(s.reason), s.reason);
  });

  test('예약 경로의 늦은 완료도 경과 시각을 남기고 현재 가동은 미확인이다', () => {
    const s = paperRunnerStatus({ ...base, workerLastSeen: null,
      allowScheduledFallback: true, lastRunAt: NOW - 200_000 });
    eq(s.code, 'RUNNER_UNKNOWN');
    eq(s.running, false);
    eq(s.freshness, 'LAGGING');
    eq(s.ageMs, 200_000);
  });

  test('예약 경로에서도 완료 없음과 오래된 완료를 구분한다', () => {
    const scheduled = { ...base, workerLastSeen: null, allowScheduledFallback: true };
    const never = paperRunnerStatus({ ...scheduled, lastRunAt: null });
    eq(never.code, 'NEVER_RAN');
    eq(never.running, false);
    eq(never.ageMs, null);
    const stale = paperRunnerStatus({ ...scheduled, lastRunAt: NOW - 4 * 60 * 60_000 });
    eq(stale.code, 'OVERDUE');
    eq(stale.running, false);
    eq(stale.ageMs, 4 * 60 * 60_000);
    assert(/마지막 완료/.test(stale.reason), stale.reason);
  });

  test('예약 경로가 있어도 켜진 봇이 없으면 OFF다', () => {
    const s = paperRunnerStatus({ ...base, workerLastSeen: null,
      allowScheduledFallback: true, enabledBots: 0 });
    eq(s.code, 'OFF');
    eq(s.running, false);
  });

  test('예약 경로가 있어도 살아 있는 주 실행기와 신선한 완료는 가동으로 표시한다', () => {
    const s = paperRunnerStatus({ ...base, allowScheduledFallback: true });
    eq(s.code, 'RUNNING');
    eq(s.running, true);
    eq(s.ageMs, 20_000);
  });

  test('주기를 모르는 예약 경로는 기존 보수 간격으로 기록 신선도만 판정한다', () => {
    const scheduled = { ...base, workerLastSeen: null,
      allowScheduledFallback: true, shortestIntervalSec: null };
    const recent = paperRunnerStatus({ ...scheduled, lastRunAt: NOW - 60_000 });
    eq(recent.code, 'RUNNER_UNKNOWN');
    eq(recent.running, false);
    eq(recent.freshness, 'FRESH');
    const stale = paperRunnerStatus({ ...scheduled,
      lastRunAt: NOW - (UNKNOWN_INTERVAL_MS * 10 + 1_000) });
    eq(stale.code, 'OVERDUE');
    eq(stale.running, false);
    eq(stale.freshness, 'STALE');
  });

  // ★ 이 시험이 이 파일의 이유다.
  test('★ 심장박동 조회가 실패하면 running은 false다 — 정상이라 말하지 않는다', () => {
    const s = paperRunnerStatus({ ...base, workerLastSeen: null, heartbeatReadFailed: true });
    eq(s.code, 'RUNNER_UNKNOWN');
    eq(s.running, false);
    assert(/조회하지 못했습니다/.test(s.reason), s.reason);
  });

  // **"못 읽었다"와 "없다"는 다른 사실이다.** 같은 문장으로 적으면
  // 둘 중 하나는 거짓말이 된다.
  test('조회는 됐는데 워커 행이 없으면 "모름"이 아니라 "없음"이다', () => {
    const s = paperRunnerStatus({ ...base, workerLastSeen: null });
    eq(s.code, 'RUNNER_DOWN');
    eq(s.running, false);
    assert(/등록되어 있지 않습니다/.test(s.reason), s.reason);
  });

  test('★ 실행기가 오지 않으면 켜 두어도 아무도 안 돌린다고 적는다', () => {
    // WORKER_STALE_MS보다 확실히 오래 — 하루 전
    const s = paperRunnerStatus({ ...base, workerLastSeen: NOW - 86_400_000 });
    eq(s.code, 'RUNNER_DOWN');
    eq(s.running, false);
    assert(/아무도 돌리지 않습니다/.test(s.reason), s.reason);
  });

  test('켠 봇이 없으면 고장이 아니다 — 실행기가 죽어 있어도 OFF다', () => {
    const s = paperRunnerStatus({ ...base, enabledBots: 0, workerLastSeen: NOW - 86_400_000 });
    eq(s.code, 'OFF');
    eq(s.running, false);
    assert(/고장이 아닙니다/.test(s.reason), s.reason);
  });

  test('실행기는 살아 있는데 회차 기록이 없으면 돌고 있다고 하지 않는다', () => {
    const s = paperRunnerStatus({ ...base, lastRunAt: null });
    eq(s.code, 'NEVER_RAN');
    eq(s.running, false);
    eq(s.ageMs, null);
  });

  test('마지막 회차가 주기의 10배를 넘으면 밀린 것이다', () => {
    // 주기 60초 → 600초를 넘으면 STALE
    const s = paperRunnerStatus({ ...base, lastRunAt: NOW - 601_000 });
    eq(s.code, 'OVERDUE');
    eq(s.running, false);
  });

  test('주기의 3배를 넘으면 늦었다고 적되 돌고 있는 것은 맞다', () => {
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
  });

  // 순서: 실행기가 죽었으면 회차가 신선해 보여도 RUNNER_DOWN이 먼저다.
  test('실행기가 죽었으면 회차가 신선해도 RUNNER_DOWN이다', () => {
    const s = paperRunnerStatus({
      ...base, workerLastSeen: NOW - 86_400_000, lastRunAt: NOW - 1_000,
    });
    eq(s.code, 'RUNNER_DOWN');
    eq(s.running, false);
  });

  // ══ ③ 같은 미지에 두 분기가 다른 말을 하지 않는다 ══════════════
  //
  // `lastRunAt` 이 `null` 인 것은 **「한 번도 안 돌았다」와 「못 읽었다」가
  // 구분되지 않는 상태**다. 호출부(`/api/paper/automation`)는 봇별 최신 회차
  // 조회가 실패하면 그 봇을 빈 값으로 넘기므로, `null` 을 「없음」으로 단정하면
  // 조회가 실패한 날 **있는 기록을 없다고 적는다.**
  //
  // 고치기 전 실행값(main) — 같은 입력에 분기별로 달랐다:
  //   · 실행기 살아있음 → "…회차 기록이 하나도 없습니다 — 아직 한 번도 돌지
  //                        않았거나 기록을 읽지 못했습니다"  (단정 아님)
  //   · 예약 대체       → "완료된 평가 없음" / "완료된 평가 기록이 없습니다"
  //                        (단정)
  // 아래 세 시험은 **세 경로 전부**를 같은 자(정본 상수)로 잰다.

  const NULL_RUN_PATHS: Array<[string, Record<string, unknown>]> = [
    ['실행기 살아있음', {}],
    ['심장박동 못 읽음 + 예약 대체', { heartbeatReadFailed: true, allowScheduledFallback: true }],
    ['워커 행 없음 + 예약 대체', { workerLastSeen: null, allowScheduledFallback: true }],
  ];

  test('★ 회차 null 이면 어느 분기도 「기록이 없다」고 단정하지 않는다', () => {
    // 첫 분기에서 assert 가 터지면 나머지 두 분기를 **재지 못한다.**
    // 세 경로를 전부 모아서 한 번에 적는다 — 못 잰 것을 통과로 세지 않는다.
    const bad: string[] = [];
    for (const [label, over] of NULL_RUN_PATHS) {
      const s = paperRunnerStatus({ ...base, ...over, lastRunAt: null });
      eq(s.code, 'NEVER_RAN');
      eq(s.running, false);
      eq(s.ageMs, null);
      // 「못 읽었을 수도 있다」가 반드시 적혀 있다
      if (!/읽지 못했습니다/.test(s.reason)) bad.push(`${label} reason 미지누락: ${s.reason}`);
      // 「없다」는 단정이 reason 에도 headline 에도 남아 있지 않다
      if (/기록이 없습니다|평가 없음|기록 없음/.test(s.reason)) bad.push(`${label} reason 단정: ${s.reason}`);
      if (/평가 없음|기록 없음/.test(s.headline)) bad.push(`${label} headline 단정: ${s.headline}`);
    }
    assert(bad.length === 0, bad.join(' | '));
  });

  test('★ 세 분기가 같은 정본 문장을 쓴다 — 한쪽만 고쳐질 수 없다', () => {
    const bad: string[] = [];
    for (const [label, over] of NULL_RUN_PATHS) {
      const s = paperRunnerStatus({ ...base, ...over, lastRunAt: null });
      if (!s.reason.includes(NO_RUN_RECORD_REASON)) bad.push(`${label} reason: ${s.reason}`);
      if (!s.headline.includes(NO_RUN_RECORD_HEADLINE)) bad.push(`${label} headline: ${s.headline}`);
    }
    assert(bad.length === 0, bad.join(' | '));
  });

  test('★ 회차가 있으면 그 문장을 쓰지 않는다 — 미지 문구를 아무 데나 붙이지 않는다', () => {
    // 신선한 회차
    const ok = paperRunnerStatus({ ...base, lastRunAt: NOW - 20_000 });
    eq(ok.code, 'RUNNING');
    assert(!ok.reason.includes(NO_RUN_RECORD_REASON), ok.reason);
    // 밀린 회차 — 마지막 완료 시각을 적는다
    const late = paperRunnerStatus({ ...base, lastRunAt: NOW - 601_000 });
    eq(late.code, 'OVERDUE');
    assert(!late.reason.includes(NO_RUN_RECORD_REASON), late.reason);
    assert(/마지막 회차가/.test(late.reason), late.reason);
    // 예약 대체 경로의 밀린 회차도 같다
    const lateSched = paperRunnerStatus({
      ...base, workerLastSeen: null, allowScheduledFallback: true,
      lastRunAt: NOW - 4 * 60 * 60_000,
    });
    eq(lateSched.code, 'OVERDUE');
    assert(!lateSched.reason.includes(NO_RUN_RECORD_REASON), lateSched.reason);
    assert(/마지막 완료/.test(lateSched.reason), lateSched.reason);
  });

  test('★ 회차 null 이어도 켜진 봇 0개면 OFF가 먼저다 — 미지 문구로 덮지 않는다', () => {
    for (const [label, over] of NULL_RUN_PATHS) {
      const s = paperRunnerStatus({ ...base, ...over, enabledBots: 0, lastRunAt: null });
      eq(s.code, 'OFF');
      assert(!s.reason.includes(NO_RUN_RECORD_REASON), `${label}: ${s.reason}`);
      assert(/고장이 아닙니다/.test(s.reason), `${label}: ${s.reason}`);
    }
  });
}
