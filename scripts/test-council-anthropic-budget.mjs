#!/usr/bin/env node
// 오프라인 탐침 — Anthropic 이 "생각만 하고 본문을 못 낸" 응답을 버리지
// 않고 토큰 예산을 올려 다시 묻는지 본다. 실제 API 호출·자격증명·운영
// 변경 없음.  사용: node --test scripts/test-council-anthropic-budget.mjs
//
// 왜 이 탐침이 있는가 — 실제로 회차가 통째로 날아갔다
// ────────────────────────────────────────────────────
// 2026-12-01T01:56Z 실행(run 46557302240, head e069b158) 로그:
//
//     [warn] ANTHROPIC 빈 응답 (stop_reason=max_tokens, blocks=thinking)
//     [council] 실패로 끝냅니다 — 남긴 댓글 0건
//     [info] R1 댓글이 없어 R2를 건너뜁니다.
//
// `blocks=thinking`은 모델이 생각 블록만 내고 본문(text) 블록을 못 냈다는
// 뜻이다. `max_tokens: 3000`을 생각에 다 썼다. 그때 코드는 빈 문자열을
// **조용히** 돌려줬고, 그래서 재시도도 없었고 회차가 의견 0건으로 끝났다.
//
// 3000 토큰을 쓰고 결과가 0자이면 그건 아끼는 것이 아니다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { isTransientError, withRetry } from './lib/ai-retry.mjs';
import { councilOutcome } from './lib/council-outcome.mjs';

const sourcePath = fileURLToPath(new URL('./ai-issue-council.mjs', import.meta.url));
const source = readFileSync(sourcePath, 'utf8');

// 프로브는 지역 모듈 경계만 주입한다. 스크립트에 새 import 가 생기면 이
// 표에 올려야 하고, 올리지 않으면 아래 단정이 RED 가 된다.
const INJECTABLE = new Map([
  ['./lib/council-outcome.mjs', { councilOutcome }],
  ['./lib/ai-retry.mjs', { isTransientError, withRetry }],
]);
const importLine = /^import\s+\{([^}]*)\}\s+from\s+["']([^"']+)["'];?$/gm;
const injected = {};
let stripped = 0;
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
assert.doesNotMatch(executable, /^import\s/m, 'No import statement may survive into the VM');

const head = 'e069b158bd4f6c44460cb9e52ce42ca4d2cbab5a';

/**
 * ANTHROPIC 하나만 켜고 회차를 돌린다.
 * @param replies `/v1/messages` 응답을 순서대로 돌려주는 배열
 */
async function observe(replies) {
  const posted = [];
  const budgets = [];
  const logs = [];
  const env = {
    EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: 'fixture/repo',
    ISSUE_NUMBER: '724', BASE_BRANCH: 'main', GITHUB_TOKEN: 'fixture-github-only',
    ANTHROPIC_API_KEY: 'fixture-anthropic-only', ANTHROPIC_MODEL: 'fixture-claude',
  };
  const response = data => (
    data && typeof data.__status === 'number'
      ? { ok: false, status: data.__status, text: async () => 'fixture failure' }
      : { ok: true, status: 200, text: async () => JSON.stringify(data) }
  );
  const fetch = async (address, options = {}) => {
    const url = new URL(address);
    const method = options.method ?? 'GET';
    if (url.origin === 'https://api.github.com') {
      const base = '/repos/fixture/repo';
      if (url.pathname === `${base}/branches/main` && method === 'GET') {
        return response({ commit: { sha: head } });
      }
      if (url.pathname === `${base}/issues/724` && method === 'GET') {
        return response({ body: 'Offline council fixture', comments: 0 });
      }
      if (url.pathname === `${base}/issues/724/comments`) {
        if (method === 'POST') {
          const body = JSON.parse(options.body).body;
          posted.push(body);
          return response({ id: posted.length, body });
        }
        if (method === 'GET') return response([]);
      }
      if (url.pathname === `${base}/pulls` && method === 'GET') return response([]);
    }
    if (url.origin === 'https://api.anthropic.com' && url.pathname === '/v1/messages' && method === 'POST') {
      budgets.push(JSON.parse(options.body).max_tokens);
      const next = replies[Math.min(budgets.length - 1, replies.length - 1)];
      return response(next);
    }
    throw new Error(`탐침이 모르는 주소: ${method} ${address}`);
  };

  const context = vm.createContext({
    ...injected, fetch, URL, console: { log: (...a) => logs.push(a.join(' ')) },
    process: { env, exit: () => {}, argv: ['node', 'ai-issue-council.mjs'] },
    setTimeout, clearTimeout, AbortSignal, Date, JSON, Math, Number, String, Boolean,
    Array, Object, Error, RegExp, Promise, encodeURIComponent, decodeURIComponent,
  });
  try {
    await vm.runInContext(executable, context, { filename: 'ai-issue-council.mjs' });
  } catch { /* main() 이 실패로 끝낼 수 있다 — 관측값으로 판단한다 */ }
  // main() 이 비동기라 끝날 때까지 한 틱 이상 기다린다.
  for (let i = 0; i < 40 && budgets.length === 0; i += 1) await new Promise(r => setTimeout(r, 25));
  await new Promise(r => setTimeout(r, 50));
  return { posted, budgets, logs };
}

const thinkingOnly = { content: [{ type: 'thinking', thinking: '…' }], stop_reason: 'max_tokens' };
const realAnswer = { content: [{ type: 'text', text: 'Offline Claude fixture opinion' }], stop_reason: 'end_turn' };
const emptyEndTurn = { content: [], stop_reason: 'end_turn' };

test('★ 생각만 하고 본문을 못 내면 예산을 올려 다시 묻는다', async () => {
  const { budgets } = await observe([thinkingOnly, realAnswer]);
  assert.ok(budgets.length >= 2,
    `한 번 비었다고 버렸다 — 호출 ${budgets.length}회 (예산 ${budgets.join(', ')})`);
  assert.ok(budgets[1] > budgets[0],
    `다시 물었지만 예산이 그대로다: ${budgets.join(' -> ')}`);
  assert.equal(budgets[1], budgets[0] * 2, `예산이 두 배가 아니다: ${budgets.join(' -> ')}`);
});

test('★ 예전 상한 3000 으로 되돌아가지 않았다', async () => {
  const { budgets } = await observe([realAnswer]);
  assert.ok(budgets.length >= 1, '호출이 없었다');
  assert.ok(budgets[0] >= 8000,
    `첫 예산이 ${budgets[0]} — 3000 으로는 생각에 다 쓰고 본문이 안 나왔다`);
});

test('★ 다시 물어서 받은 본문으로 실제 댓글을 남긴다', async () => {
  const { posted, budgets } = await observe([thinkingOnly, realAnswer]);
  assert.ok(budgets.length >= 2, '재시도가 없었다');
  assert.ok(posted.length >= 1,
    '본문을 받고도 댓글이 0건이다 — 회차가 그대로 날아간다');
  assert.ok(posted.some(b => b.includes('AGENT: ANTHROPIC')),
    `ANTHROPIC 의견이 안 올라갔다: ${posted.length}건`);
});

// 대조군 — 상한 때문이 아닌 빈 응답까지 다시 묻지는 않는다.
// 무엇을 해도 다시 묻는 코드는 재시도가 아니라 낭비다.
test('★ 상한 때문이 아닌 빈 응답은 다시 묻지 않는다 (대조군)', async () => {
  const { budgets } = await observe([emptyEndTurn]);
  assert.equal(budgets.length, 1,
    `stop_reason=end_turn 인데 ${budgets.length}회 불렀다 — 무엇이든 재시도하고 있다`);
});

// 대조군 — `isRetryable` 이 실제로 **거르는지** 본다.
//
// 위 대조군(end_turn)은 예외를 던지지 않아 `isRetryable` 을 타지 않는다.
// 그래서 `isRetryable: () => true` 로 바꿔도 안 빨개졌다(실측: M3 GREEN).
// 영구 오류(HTTP 400)는 예외를 던지므로 거름망을 실제로 지나간다.
// 400 을 세 번 더 묻는 코드는 재시도가 아니라 돈을 세 배로 쓰는 것이다.
test('★ 영구 오류(HTTP 400)는 다시 묻지 않는다 (대조군)', async () => {
  const { budgets } = await observe([{ __status: 400 }]);
  assert.equal(budgets.length, 1,
    `HTTP 400 인데 ${budgets.length}회 불렀다 — 거름망 없이 무엇이든 재시도한다`);
});

// 대조군 — 일시 장애(503)는 **거름망을 통과해야** 한다.
// 상한 부족만 재시도하도록 좁혀 버리면 #862 가 고친 503 재시도가 죽는다.
test('★ 일시 장애(HTTP 503)는 여전히 다시 묻는다 (대조군)', async () => {
  const { budgets } = await observe([{ __status: 503 }, realAnswer]);
  assert.ok(budgets.length >= 2,
    `503 을 ${budgets.length}회만 불렀다 — 503 재시도가 죽었다`);
});

test('예산 상한은 환경변수로 바꿀 수 있고 천장이 있다', () => {
  // 상수 자체를 글자로 확인한다 — VM 밖에서 값을 꺼낼 수 없다.
  assert.match(source, /COUNCIL_ANTHROPIC_MAX_TOKENS\b/,
    '예산을 환경변수로 못 바꾼다');
  assert.match(source, /COUNCIL_ANTHROPIC_MAX_TOKENS_CAP\b/,
    '예산 천장이 없다 — 재시도가 무한정 올린다');
});
