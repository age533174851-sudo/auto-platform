// scripts/lib/council-state.mjs
export const REQUIRED_ROUNDS = ['R1', 'R2'];

/**
 * 이슈 #724 댓글 목록에서 특정 커밋(commitSha)에 대한 AI별 R1/R2 완료 여부를 추출합니다.
 * 댓글 헤더 규약 예시: [R1 | AGENT: GEMINI] ... (기준 커밋: ed00c1a)
 */
export function parseAgentCompletion(comments, commitSha, activeAgents = ['GEMINI', 'ANTHROPIC']) {
  const shortSha = String(commitSha || '').slice(0, 7);
  const state = {};

  for (const agent of activeAgents) {
    state[agent] = { R1: false, R2: false };
  }

  for (const comment of comments || []) {
    const body = String(comment?.body || '');
    if (shortSha && !body.includes(shortSha)) continue;

    // 오류 기록만 남은 댓글이나 빈 본문은 완료로 인정하지 않음
    if (body.includes('오류:') && !body.includes('## ')) continue;

    for (const agent of activeAgents) {
      for (const round of REQUIRED_ROUNDS) {
        const headerPattern = new RegExp(`\\[${round}\\s*\\|\\s*AGENT:\\s*${agent}\\]`, 'i');
        if (headerPattern.test(body)) {
          state[agent][round] = true;
        }
      }
    }
  }

  return state;
}

/**
 * 부분 성공 vs 전체 성공을 구분하고, 이번 회차에 실행할 대상(missing)만 반환합니다.
 */
export function evaluateCouncilPlan(completionState, activeAgents = ['GEMINI', 'ANTHROPIC']) {
  const missing = [];
  let completedCount = 0;
  const totalSlots = activeAgents.length * REQUIRED_ROUNDS.length;

  for (const agent of activeAgents) {
    const agentState = completionState[agent] || { R1: false, R2: false };
    for (const round of REQUIRED_ROUNDS) {
      if (agentState[round]) {
        completedCount += 1;
      } else {
        missing.push({ agent, round });
      }
    }
  }

  let status = 'none';
  if (completedCount === totalSlots) status = 'full_success';
  else if (completedCount > 0) status = 'partial_success';

  return {
    status,             // 'full_success' | 'partial_success' | 'none'
    shouldSkip: status === 'full_success',
    missing,            // [{ agent: 'GEMINI', round: 'R1' }, ...]
    completedCount,
    totalSlots,
  };
}

/**
 * 기존 councilOutcome 계약을 유지하면서 부분/전체 성공 및 오류를 집계합니다.
 */
export function buildCouncilOutcome({ planBefore, runResults, errors }) {
  const succeededThisRun = runResults.filter((r) => r.ok).length;
  const totalCompleted = planBefore.completedCount + succeededThisRun;
  const isFullSuccess = totalCompleted >= planBefore.totalSlots;

  return {
    status: isFullSuccess ? 'success' : totalCompleted > 0 ? 'partial' : 'failed',
    completedSlots: totalCompleted,
    totalSlots: planBefore.totalSlots,
    executed: runResults.map((r) => `${r.agent}:${r.round}:${r.ok ? 'ok' : 'fail'}`),
    errors: errors || [],
  };
}
