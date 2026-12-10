// Actions may fail before creating any check-run. Keep their own provenance;
// absence from /check-runs does not erase an Actions execution failure.
export async function workflowRunFacts({ api, repo, headSha, headBranch, selfRunId = null,
  perPage = 100, maxPages = 20 }) {
  const all = [], ids = new Set();
  let total = null;
  for (let page = 1; page <= maxPages; page++) {
    const r = await api(`/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}`
      + `&per_page=${perPage}&page=${page}`);
    const rows = r?.body?.workflow_runs, count = r?.body?.total_count;
    if (!r?.ok || !Array.isArray(rows) || !Number.isSafeInteger(count) || count < 0
        || (total !== null && total !== count)) return null;
    total = count;
    for (const row of rows) {
      if (!row || !Number.isSafeInteger(row.id) || row.id <= 0 || ids.has(row.id)
          || !Number.isSafeInteger(row.workflow_id) || row.workflow_id <= 0
          || !Number.isSafeInteger(row.run_number) || row.run_number <= 0
          || !Number.isSafeInteger(row.run_attempt) || row.run_attempt <= 0
          || row.head_sha !== headSha || typeof row.head_branch !== 'string'
          || typeof row.path !== 'string' || !row.path || typeof row.event !== 'string' || !row.event
          || typeof row.status !== 'string' || !row.status
          || !(row.conclusion === null || typeof row.conclusion === 'string')) return null;
      ids.add(row.id);
      all.push(row);
    }
    if (all.length > total || (rows.length < perPage && all.length !== total)) return null;
    if (all.length !== total) continue;

    // A new execution supersedes older executions of this same workflow/event,
    // never another event (notably pull_request_target) or another workflow.
    const latest = new Map();
    for (const row of all) {
      if (headBranch && row.head_branch !== headBranch) continue;
      // Dispatch inputs are not in this envelope. Different manual runs are
      // not proof of an equivalent configuration, so never erase their failure.
      const key = JSON.stringify([row.workflow_id, row.event, row.head_branch,
        row.event === 'workflow_dispatch' ? row.id : null]);
      const previous = latest.get(key);
      if (previous && row.run_number === previous.run_number && row.id !== previous.id) return null;
      if (!previous || row.run_number > previous.run_number) {
        latest.set(key, row);
      }
    }
    return [...latest.values()]
      .filter(row => !(String(row.id) === String(selfRunId) && row.status !== 'completed'))
      .map(row => ({ name: `workflow:${row.path} (${row.event})`, status: row.status,
        conclusion: row.conclusion, headSha: row.head_sha, source: 'workflow_run',
        runId: row.id, workflowId: row.workflow_id, runAttempt: row.run_attempt }));
  }
  // The bounded read could not prove completeness. Partial is not empty/green.
  return null;
}
