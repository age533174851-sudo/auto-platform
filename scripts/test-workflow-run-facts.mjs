import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { gatherFacts } from './lib/pr-facts.mjs';

const require = createRequire(import.meta.url), ts = require('typescript');
require.extensions['.ts'] = (m, f) => m._compile(ts.transpileModule(readFileSync(f, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }, fileName: f,
}).outputText, f);
const { autoMergeTechnicalGate } = require('../src/lib/ci/autoMergeGate.ts');
const ok = body => ({ ok: true, status: 200, body });
const failure = { ok: false, status: 502, body: null };
const run = (over = {}) => ({ id: 11, workflow_id: 10, path: '.github/workflows/ci.yml',
  name: 'ci', head_sha: 'head1', head_branch: 'feature', event: 'pull_request',
  run_number: 1, run_attempt: 1, status: 'completed', conclusion: 'success', ...over });
const target = over => run({ id: 22, workflow_id: 20, path: '.github/workflows/auto-merge.yml',
  name: 'auto-merge', event: 'pull_request_target', conclusion: 'startup_failure', ...over });
const page = rows => ok({ total_count: rows.length, workflow_runs: rows });

async function assess(response, { selfRunId = null, statuses = ok({ statuses: [] }) } = {}) {
  const calls = [];
  const api = async (path, init) => {
    assert.ok(!init?.method || init.method === 'GET', 'the fact collector must never mutate GitHub');
    calls.push(path);
    if (path.includes('/actions/runs?')) return typeof response === 'function' ? response(path) : response;
    if (/\/pulls\/9$/.test(path)) return ok({ number: 9, draft: false, labels: [{ name: 'auto-merge' }],
      head: { sha: 'head1', ref: 'feature' }, base: { ref: 'main', sha: 'oldBase' },
      mergeable: true, mergeable_state: 'clean' });
    if (path.includes('/git/ref/heads/main')) return ok({ object: { sha: 'base1' } });
    if (path.includes('/compare/')) return ok({ status: 'ahead' });
    if (path.includes('/check-runs')) return ok({ check_runs: [
      { name: 'verify', head_sha: 'head1', status: 'completed', conclusion: 'success' },
    ] });
    if (path.endsWith('/status')) return statuses;
    if (path.includes('/ccr/review_threads') || path.includes('/reviews')) return ok([]);
    throw Error(`unexpected read: ${path}`);
  };
  const facts = await gatherFacts({ api, graphql: null, repo: 'o/r', owner: 'o', name: 'r',
    number: 9, selfRunId, sleep: async () => {} });
  return { facts, verdict: autoMergeTechnicalGate(facts), calls };
}

for (const [name, response, code] of [
  ['a failed jobless target run cannot disappear behind green verify', page([run(), target()]), 'CHECKS_FAILED'],
  ['a queued workflow without a check run is pending', page([run(), target({ status: 'queued', conclusion: null })]), 'CHECKS_PENDING'],
  ['a latest queued execution cannot reuse its previous success', page([run(), run({ id: 12, run_number: 2, status: 'queued', conclusion: null })]), 'CHECKS_PENDING'],
  ['workflow HTTP failure is unreadable, never an empty successful list', failure, 'CHECKS_UNREADABLE'],
  ['an incomplete workflow envelope is unreadable', ok({ total_count: 0 }), 'CHECKS_UNREADABLE'],
  ['a short incomplete page is unreadable', ok({ total_count: 2, workflow_runs: [run()] }), 'CHECKS_UNREADABLE'],
  ['a response for another HEAD is unreadable', page([run({ head_sha: 'oldHead' })]), 'CHECKS_UNREADABLE'],
  ['a repeated workflow ID is not counted as complete pagination', page([run(), run()]), 'CHECKS_UNREADABLE'],
  ['conflicting executions cannot tie on a workflow run number', page([run(), run({ id: 12, conclusion: 'failure' })]), 'CHECKS_UNREADABLE'],
  ['missing completion evidence is unreadable', page([run({ conclusion: undefined })]), 'CHECKS_UNREADABLE'],
  ['a skipped workflow is not successful', page([run({ conclusion: 'skipped' })]), 'CHECKS_FAILED'],
  ['a neutral workflow is not successful', page([run({ conclusion: 'neutral' })]), 'CHECKS_FAILED'],
  ['same display names never hide failure in another workflow', page([run(), target({ name: 'ci' })]), 'CHECKS_FAILED'],
  ['normal PR success never replaces failed target execution', page([target(), target({ id: 23, event: 'pull_request', conclusion: 'success', run_number: 2 })]), 'CHECKS_FAILED'],
]) {
  test(name, async () => {
    const { verdict } = await assess(response);
    assert.equal(verdict.merge, false);
    assert.equal(verdict.code, code);
  });
}

test('collector retains workflow provenance and exact failure receipt', async () => {
  const { facts, calls, verdict } = await assess(page([run(), target()]));
  const recorded = facts.checks.find(c => c.source === 'workflow_run' && c.runId === 22);
  assert.equal(recorded.headSha, 'head1');
  assert.equal(recorded.conclusion, 'startup_failure');
  assert.match(recorded.name, /auto-merge\.yml.*pull_request_target/);
  assert.equal(calls.filter(p => p.includes('/actions/runs?')).length, 1);
  assert.equal(verdict.code, 'CHECKS_FAILED');
});

test('a later successful execution replaces an older cancelled execution of the same workflow/event', async () => {
  const r = await assess(page([run({ conclusion: 'cancelled' }), run({ id: 12, run_number: 2 })]));
  assert.equal(r.verdict.merge, true);
});

test('healthy workflows and a genuinely empty workflow list retain normal success', async () => {
  for (const rows of [[run()], []]) {
    const r = await assess(page(rows));
    assert.equal(r.verdict.merge, true);
    assert.equal(r.calls.filter(p => p.includes('/actions/runs?')).length, 1);
  }
});

test('only the exact active caller is excluded; its failed target sibling still blocks', async () => {
  const active = target({ id: 99, event: 'pull_request', status: 'in_progress', conclusion: null });
  assert.equal((await assess(page([run(), active]), { selfRunId: '99' })).verdict.merge, true);
  assert.equal((await assess(page([run(), active, target()]), { selfRunId: '99' })).verdict.code, 'CHECKS_FAILED');
  assert.equal((await assess(page([run(), active]))).verdict.code, 'CHECKS_PENDING');
  assert.equal((await assess(page([target({ id: 99 })]), { selfRunId: '99' })).verdict.code, 'CHECKS_FAILED');
});

test('the status-read failure protection from #837 is preserved', async () => {
  assert.equal((await assess(page([run()]), { statuses: failure })).verdict.code, 'CHECKS_UNREADABLE');
});

test('a failure on the second page cannot turn a partial list into a merge verdict', async () => {
  const first = Array.from({ length: 100 }, (_, i) => run({ id: i + 1, run_number: i + 1 }));
  const r = await assess(path => path.includes('page=2') ? failure : ok({ total_count: 101, workflow_runs: first }));
  assert.equal(r.verdict.code, 'CHECKS_UNREADABLE');
  assert.equal(r.calls.filter(p => p.includes('/actions/runs?')).length, 2);
});

test('complete pagination retains a failed target on the last page', async () => {
  const first = Array.from({ length: 100 }, (_, i) => run({ id: i + 1, run_number: i + 1 }));
  const r = await assess(path => ok({ total_count: 101,
    workflow_runs: path.includes('page=2') ? [target({ id: 101 })] : first }));
  assert.equal(r.verdict.code, 'CHECKS_FAILED');
  assert.equal(r.calls.filter(p => p.includes('/actions/runs?')).length, 2);
});

test('a changing total while paging is unreadable', async () => {
  const first = Array.from({ length: 100 }, (_, i) => run({ id: i + 1, run_number: i + 1 }));
  const r = await assess(path => ok({ total_count: path.includes('page=2') ? 102 : 101,
    workflow_runs: path.includes('page=2') ? [target({ id: 101 })] : first }));
  assert.equal(r.verdict.code, 'CHECKS_UNREADABLE');
});

test('unrelated branch executions cannot replace this PR branch result', async () => {
  const r = await assess(page([run(), target({ head_branch: 'another-feature' })]));
  assert.equal(r.verdict.merge, true);
});

test('distinct manual dispatches cannot erase an earlier failure with unobserved inputs', async () => {
  const r = await assess(page([run({ event: 'workflow_dispatch', conclusion: 'failure' }),
    run({ id: 12, run_number: 2, event: 'workflow_dispatch' })]));
  assert.equal(r.verdict.code, 'CHECKS_FAILED');
});

