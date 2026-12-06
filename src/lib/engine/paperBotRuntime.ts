/** Per-bot execution facts, distinct from the shared worker heartbeat. */
export interface PaperBotRun {
  state: string; created_at: string; finished_at: string | null;
  lease_until?: string | null; result: { code?: string; message?: string } | null;
}
export interface PaperBotRuntime {
  code: string; label: string; reason: string; lastEvaluatedAt: string | null;
  resultCode: string | null;
}
/** An account's request is the bot list; the legacy default switch controls one bot. */
export function paperBotRequestLabel(bots: ReadonlyArray<{ enabled: boolean }> | null | undefined): string {
  if (!Array.isArray(bots) || bots.some(b => !b || typeof b.enabled !== 'boolean'))
    return '반복 실행 요청 확인 불가';
  return bots.some(b => b.enabled) ? '반복 실행 요청 켜짐' : '반복 실행 정지';
}
export function paperBotRuntime(input: {
  enabled: boolean; nextRunAt: string | null; intervalSec: number;
  run: PaperBotRun | null; nowMs: number; unreadable?: boolean; lastCompletedAt?: string | null;
}): PaperBotRuntime {
  const { run } = input;
  const resultCode = run?.result?.code ?? null;
  const lastEvaluatedAt = input.lastCompletedAt ?? run?.finished_at ?? null;
  const view = (code: string, label: string, reason: string): PaperBotRuntime =>
    ({ code, label, reason, resultCode, lastEvaluatedAt });
  if (input.unreadable) return view('UNKNOWN', '평가 조회 실패', '마지막 평가 결과를 읽지 못했습니다.');
  if (!input.enabled) return view('OFF', '정지', run?.result?.message ?? '서버 반복이 꺼져 있습니다.');
  if (run?.state === 'CLAIMED') {
    const lease = Date.parse(run.lease_until ?? '');
    return Number.isFinite(lease) && lease > input.nowMs
      ? view('EVALUATING', '평가 중', '서버가 이 봇의 평가를 처리하고 있습니다.')
      : view('RECOVERY_PENDING', '재시도 대기', '이전 평가의 임대가 만료되었습니다. 다음 호출에서 같은 회차를 복구합니다.');
  }
  const due = Date.parse(input.nextRunAt ?? '');
  const grace = Math.max(60, Number.isFinite(input.intervalSec) ? input.intervalSec : 60) * 1000;
  if (Number.isFinite(due) && input.nowMs > due + grace)
    return view('OVERDUE', '평가 지연', `예정 시각이 지났습니다. 마지막 결과: ${run?.result?.message ?? '완료된 평가 없음'}`);
  if (!run) return view('NEVER_RAN', '첫 평가 대기', '스위치는 켜졌지만 완료된 서버 평가는 아직 없습니다.');
  if (run.state !== 'DONE' || !resultCode)
    return view('INCOMPLETE', '평가 미완료', run.result?.message ?? '서버 회차가 완료되지 않았습니다.');
  const label = resultCode === 'ENTERED' ? '모의 체결 완료'
    : resultCode === 'WAIT' ? '평가 정상 · 관망'
    : /FAILED|UNAVAILABLE/.test(resultCode) ? '평가 실패' : '진입 보류';
  return view(resultCode, label, run.result?.message ?? '평가 사유가 기록되지 않았습니다.');
}
