#!/usr/bin/env node
// Offline acceptance probe for #771. Runs the actual council script; no API calls,
// real credentials, production edits, or replacement scheduling logic.
// Usage: node --test scripts/test-ai-council-schedule-retry.mjs
// Exit 1 means the source still violates the retry contract, not a provider outage.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { isTransientError, withRetry } from './lib/ai-retry.mjs';
import { councilOutcome } from './lib/council-outcome.mjs';

const sourcePath = fileURLToPath(new URL('./ai-issue-council.mjs', import.meta.url));
const source = readFileSync(sourcePath, 'utf8');
// 프로브는 지역 모듈 경계만 주입한다. 스크립트에 새 import가 생기면 이 표에
// 올려야 하고, 올리지 않으면 아래 단정이 RED가 된다 — 조용히 통과하지 않는다.
const INJECTABLE = new Map([
  ['./lib/council-outcome.mjs', { councilOutcome }],
  ['./lib/ai-retry.mjs', { isTransientError, withRetry }],
]);
const importLine = /^import\s+\{([^}]*)\}\s+from\s+["']([^"']+)["'];?$/gm;
assert.match(source, /^import\s+\{/m, 'Probe loader must be reviewed if script imports change');
const injected = {};
let stripped = 0;
// Only the module boundary is injected. All production branches and main() run.
const executable = source.replace(importLine, (line, names, spec) => {
  const mod = INJECTABLE.get(spec);
  assert.ok(mod, `Probe loader must inject every script import: ${spec}`);
  for (const raw of names.split(',')) {
    const name = raw.trim();
    if (!name) continue;
    assert.ok(name in mod, `Probe loader must inject ${name} from ${spec}`);
    injected[name] = mod[name];
  }
  stripped += 1;
  return `/* ${names.trim().replace(/\s+/g, ' ')} injected by offline probe */`;
});
assert.ok(stripped >= 1, 'Probe loader must strip the imports it injects');
assert.equal(injected.councilOutcome, councilOutcome, 'councilOutcome must stay injected');
assert.doesNotMatch(executable, /^import\s/m, 'No import statement may survive into the VM');
const head = 'ed00c1a4fbd7b2a64ab00413d6dda88936b4ed05';
const task = 'AUTO-ed00c1a';
const comment = (provider, round, run = 'previous-run', sha = head.slice(0, 7)) => ({
  user: { login: 'github-actions[bot]' },
  body: `[${round} | AGENT: ${provider}]\n- 작업: \`${task}\` · 기준: \`main@${sha}\` · 모델: \`fixture\`${run === null ? '' : ` · 실행ID: \`${run}\``}\n\nFixture opinion.`,
});
const round = (providers, id = 'previous-run', sha) => [
  ...providers.map(p => comment(p, 'R1', id, sha)),
  ...providers.map(p => comment(p, 'R2', id, sha)),
];
const active = ['GEMINI', 'ANTHROPIC'];
const cases = [
  { name: 'Claude-only previous round retries Gemini at the same HEAD',
    comments: round(['ANTHROPIC']), expect: 'run' },
  { name: 'All active providers completed R1/R2 in one run: skip',
    comments: round(active), expect: 'skip' },
  { name: 'Different run IDs cannot be combined into a completed round',
    comments: [...round(['GEMINI'], 'run-a'), ...round(['ANTHROPIC'], 'run-b')], expect: 'run' },
  { name: 'Missing run ID is insufficient completion evidence',
    comments: round(active, null), expect: 'run' },
  { name: 'R2 without the same providers R1 must retry',
    comments: active.map(p => comment(p, 'R2')), expect: 'run' },
  { name: 'New HEAD must run even after a complete previous round',
    comments: round(active, 'previous-run', 'aaaaaaa'), expect: 'run' },
  { name: 'A newly enabled provider must join the next round',
    comments: round(active), providers: [...active, 'OPENAI'], expect: 'run' },
  { name: 'Manual dispatch still runs after a complete round',
    comments: round(active), event: 'workflow_dispatch', expect: 'run' },
  { name: 'No configured providers must report configuration failure',
    comments: round(active), providers: [], expect: 'configuration-error' },
  { name: 'A human quotation cannot complete a round', comments: round(active).map(c => ({ ...c, user: { login: 'human' } })), expect: 'run' },
  { name: 'A newer human comment wakes the council', comments: [...round(active), { user: { login: 'human' }, body: 'Please review this change.' }], expect: 'run' },
  { name: 'Headers in an opinion body are not completion evidence', comments: [...round(['ANTHROPIC']).slice(0, 1), { ...comment('ANTHROPIC', 'R2'), body: comment('ANTHROPIC', 'R2').body + '\n[R1 | AGENT: GEMINI]\n[R2 | AGENT: GEMINI]' }], expect: 'run' },
];

async function observe(spec) {
  const configured = spec.providers ?? active;
  const posted = [];
  const calls = { GEMINI: 0, OPENAI: 0, ANTHROPIC: 0 };
  const geminiModels = [];
  const logs = [];
  const exits = [];
  const unexpected = [];
  const env = {
    EVENT_NAME: spec.event ?? 'schedule', GITHUB_REPOSITORY: 'fixture/repo',
    ISSUE_NUMBER: '724', BASE_BRANCH: 'main', GITHUB_TOKEN: 'fixture-github-only',
    ANTHROPIC_MODEL: 'fixture-claude', GEMINI_MODEL: spec.geminiModel ?? 'fixture-gemini',
  };
  for (const id of configured) env[`${id}_API_KEY`] = `fixture-${id}-only`;
  const response = data => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
  const fetch = async (address, options = {}) => {
    const url = new URL(address);
    const method = options.method ?? 'GET';
    if (url.origin === 'https://api.github.com') {
      const base = '/repos/fixture/repo';
      if (url.pathname === `${base}/branches/main` && method === 'GET') {
        return response({ commit: { sha: head } });
      }
      if (url.pathname === `${base}/issues/724` && method === 'GET') {
        return response({ body: 'Offline council fixture', comments: spec.comments.length });
      }
      if (url.pathname === `${base}/issues/724/comments`) {
        if (method === 'POST') {
          const body = JSON.parse(options.body).body;
          posted.push({ body, user: { login: 'github-actions[bot]' } });
          return response({ id: posted.length, body });
        }
        if (method === 'GET') {
          return response(url.searchParams.has('since') ? posted : spec.comments);
        }
      }
      if (url.pathname === `${base}/pulls` && method === 'GET') return response([]);
    }
    if (url.origin === 'https://generativelanguage.googleapis.com') {
      if (url.pathname === '/v1beta/models' && method === 'GET') {
        return response({ models: [{ name: 'models/fixture-gemini', supportedGenerationMethods: ['generateContent'] }] });
      }
      if (url.pathname.endsWith(':generateContent') && method === 'POST') {
        calls.GEMINI++;
        const model = url.pathname.split('/').at(-1).split(':')[0];
        geminiModels.push(model);
        const status = spec.geminiStatus?.(model, calls.GEMINI) ?? (spec.failGemini ? 503 : 200);
        if (status !== 200) return { ok: false, status, text: async () => 'fixture unavailable' };
        return response({ candidates: [{ content: { parts: [{ text: 'Offline Gemini fixture opinion' }] } }] });
      }
    }
    if (url.origin === 'https://api.anthropic.com' && url.pathname === '/v1/messages' && method === 'POST') {
      calls.ANTHROPIC++;
      return response({ content: [{ type: 'text', text: 'Offline Claude fixture opinion' }] });
    }
    if (url.origin === 'https://api.openai.com' && url.pathname === '/v1/chat/completions' && method === 'POST') {
      calls.OPENAI++;
      return response({ choices: [{ message: { content: 'Offline OpenAI fixture opinion' } }] });
    }
    // No real fetch is imported or reachable through this injected boundary.
    unexpected.push(`${method} ${url.origin}${url.pathname}`);
    throw new Error(`Unexpected offline request: ${unexpected.at(-1)}`);
  };
  const context = vm.createContext({
    fetch, ...injected, URL,
    AbortSignal: { timeout: () => undefined },
    setTimeout: callback => { callback(); return 0; },
    process: { env, exit: code => { exits.push(code); } },
    console: { log: (...v) => logs.push(v.join(' ')), error: (...v) => logs.push(v.join(' ')) },
  });
  const completion = new vm.Script(executable, { filename: sourcePath }).runInContext(context, { timeout: 2000 });
  assert.equal(typeof completion?.then, 'function', 'Actual main() promise must execute');
  await completion;
  assert.deepEqual(unexpected, [], 'Fixture drift must not look like an expected script failure');
  const skipped = logs.some(v => v.startsWith('[skip]'));
  const ranEveryProvider = configured.length > 0 && configured.every(id => calls[id] >= 2);
  const pass = spec.expect === 'partial'
    ? !skipped && calls.GEMINI > 0 && calls.ANTHROPIC === 2 && posted.length === 2 && exits.length === 0
    : spec.expect === 'skip'
    ? skipped && posted.length === 0 && Object.values(calls).every(n => n === 0) && exits.length === 0
    : spec.expect === 'configuration-error'
      ? !skipped && exits.includes(1) && posted.length === 0 && logs.some(v => v.includes('등록된 AI API 키가 없습니다'))
      : !skipped && ranEveryProvider && posted.length === configured.length * 2 && exits.length === 0;
  return { name: spec.name, expected: spec.expect, pass, skipped, calls, geminiModels, posted: posted.length, postedComments: posted, exits };
}

for (const spec of cases) {
  test(spec.name, async () => {
    const result = await observe(spec);
    assert.equal(result.pass, true, JSON.stringify(result));
  });
}
test('503 partial round is retried next schedule and completed round then skips', async () => {
  const first = await observe({ name: '503', comments: [], failGemini: true, expect: 'partial' });
  assert.equal(first.pass, true, JSON.stringify(first));
  const second = await observe({ name: 'recovery', comments: first.postedComments, expect: 'run' });
  assert.equal(second.pass, true, JSON.stringify(second));
  const third = await observe({ name: 'done', comments: second.postedComments, expect: 'skip' });
  assert.equal(third.pass, true, JSON.stringify(third));
});

const FLASH = 'gemini-3.8-flash';
const LITE = 'gemini-3.5-flash-lite';

test('Gemini uses Flash-Lite on the last attempt and records the actual model in both rounds', async () => {
  const result = await observe({
    comments: [], geminiModel: 'gemini-2.5-flash', expect: 'run',
    geminiStatus: model => model === FLASH ? 503 : 200,
  });
  assert.deepEqual(result.geminiModels, [FLASH, FLASH, LITE, LITE]);
  assert.equal(result.pass, true, JSON.stringify(result));
  const comments = result.postedComments.filter(c => /^\[R[12] \| AGENT: GEMINI\]/.test(c.body));
  assert.equal(comments.length, 2);
  for (const { body } of comments) assert.ok(body.includes(LITE));
});

test('Gemini stays on Flash if it recovers on its first retry', async () => {
  const result = await observe({
    comments: [], geminiModel: FLASH, expect: 'run',
    geminiStatus: (_model, attempt) => attempt === 1 ? 503 : 200,
  });
  assert.deepEqual(result.geminiModels, [FLASH, FLASH, FLASH]);
  assert.equal(result.pass, true, JSON.stringify(result));
});

test('A missing Flash-Lite does not restart retries or acquire a different model', async () => {
  const result = await observe({
    comments: [], geminiModel: FLASH, expect: 'partial',
    geminiStatus: model => model === FLASH ? 503 : 404,
  });
  assert.deepEqual(result.geminiModels, [FLASH, FLASH, LITE, FLASH, FLASH, LITE]);
  assert.equal(result.pass, true, JSON.stringify(result));
});

test('A Gemini permission error does not trigger a retry or change models', async () => {
  const result = await observe({
    comments: [], geminiModel: FLASH, expect: 'partial', geminiStatus: () => 403,
  });
  assert.deepEqual(result.geminiModels, [FLASH, FLASH]);
  assert.equal(result.pass, true, JSON.stringify(result));
});
