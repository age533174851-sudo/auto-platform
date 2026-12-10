// scripts/test-council-retry.mjs
//
// **타임아웃 한 번이 그 AI의 그 라운드를 통째로 죽이지 않는다.**
//
// 무엇이 모자랐나
// ───────────────
// `ai-issue-council.mjs`의 Gemini 호출은 이렇게 생겼다:
//
//     if (msg.includes("HTTP 503")) { await sleep(3000); 1회 재시도 }
//
//   · `fetchJson`은 `AbortSignal.timeout(...)`을 쓴다. 시간이 넘으면
//     `TimeoutError`가 던져지는데 **그 이름에는 HTTP 코드가 없다.** 위
//     문자열 검사에 걸리지 않아 **재시도 없이 실패**했다.
//   · 재시도가 1회·고정 3초면 혼잡이 몇 초 넘게 이어질 때 그대로 끝난다.
//   · 호출 타임아웃이 60초였다. 긴 프롬프트에서 그것을 넘겼다.
//
// 라운드 완료 판정(활성 제공자 전부 R1/R2)은 **#854가 이미 고쳤다.**
// 여기서 다시 만들지 않는다 — 이 시험은 재시도·백오프·타임아웃만 본다.
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 `node --test scripts/test-*.mjs`
// 글롭에 자동으로 걸린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { backoffDelays, isTransientError, withRetry, DEFAULT_ATTEMPTS, DEFAULT_BASE_MS } from './lib/ai-retry.mjs';

// ══ 무엇을 다시 걸어 볼 것인가 ══

test('★ 타임아웃을 일시 장애로 센다 — 전에는 못 봤다', () => {
  const t = new Error('timed out');
  t.name = 'TimeoutError';
  assert.equal(isTransientError(t), true, 'AbortSignal.timeout 의 TimeoutError 를 놓쳤다');
  const a = new Error('The operation was aborted');
  a.name = 'AbortError';
  assert.equal(isTransientError(a), true);
  assert.equal(isTransientError(new Error('fetch failed: ETIMEDOUT')), true);
  assert.equal(isTransientError(new Error('socket hang up')), true);
});

test('혼잡 HTTP 코드는 일시 장애다', () => {
  for (const code of [429, 502, 503, 504]) {
    assert.equal(isTransientError(new Error(`HTTP ${code}: busy`)), true, String(code));
  }
});

test('★ 영구 오류는 재시도하지 않는다 — 재시도는 원인을 가린다', () => {
  for (const code of [400, 401, 403, 404]) {
    assert.equal(isTransientError(new Error(`HTTP ${code}: nope`)), false, String(code));
  }
  assert.equal(isTransientError(new Error('무언가 잘못됐습니다')), false);
  assert.equal(isTransientError(undefined), false);
  assert.equal(isTransientError(null), false);
});

// ══ 얼마나 기다리는가 ══

test('★ 백오프가 지수로 늘어난다 — 고정 간격이 아니다', () => {
  assert.deepEqual(backoffDelays(3, 2000), [2000, 4000]);
  assert.deepEqual(backoffDelays(4, 1000), [1000, 2000, 4000]);
  assert.deepEqual(backoffDelays(1, 2000), [], '1회 시도면 기다리지 않는다');
  assert.deepEqual(backoffDelays(0, 2000), [], '0 이하도 기다리지 않는다');
});

test('기본값이 뒤집혀 있지 않다', () => {
  assert.ok(DEFAULT_ATTEMPTS >= 2, '기본 시도가 1회면 재시도가 아니다');
  assert.ok(DEFAULT_BASE_MS > 0, '기본 간격이 0이면 백오프가 없다');
});

// ══ 실제로 다시 부르는가 ══

test('★ 일시 장애면 다시 부르고, 기다린 간격이 지수다', async () => {
  const waited = [];
  let calls = 0;
  const out = await withRetry(
    async () => { calls += 1; if (calls < 3) throw new Error('HTTP 503: busy'); return 'ok'; },
    { attempts: 3, baseMs: 2000, sleep: async (ms) => { waited.push(ms); } },
  );
  assert.equal(out, 'ok');
  assert.equal(calls, 3);
  assert.deepEqual(waited, [2000, 4000]);
});

test('★ 타임아웃도 실제로 다시 부른다', async () => {
  let calls = 0;
  const out = await withRetry(
    async () => {
      calls += 1;
      if (calls === 1) { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; }
      return 'ok';
    },
    { attempts: 3, baseMs: 1, sleep: async () => {} },
  );
  assert.equal(out, 'ok');
  assert.equal(calls, 2, '타임아웃에 재시도하지 않았다');
});

test('★ 영구 오류는 첫 번에 그대로 던진다 (기다리지 않는다)', async () => {
  const waited = [];
  let calls = 0;
  await assert.rejects(
    () => withRetry(async () => { calls += 1; throw new Error('HTTP 404: gone'); },
      { attempts: 3, baseMs: 2000, sleep: async (ms) => { waited.push(ms); } }),
    /HTTP 404/,
  );
  assert.equal(calls, 1, '영구 오류에 재시도했다');
  assert.deepEqual(waited, []);
});

test('재시도를 소진하면 마지막 오류를 그대로 던진다', async () => {
  let calls = 0;
  await assert.rejects(
    () => withRetry(async () => { calls += 1; throw new Error(`HTTP 503: try ${calls}`); },
      { attempts: 3, baseMs: 1, sleep: async () => {} }),
    /try 3/,
  );
  assert.equal(calls, 3);
});

test('onRetry 가 몇 차·얼마 기다리는지 받는다 (로그에 남길 재료)', async () => {
  const seen = [];
  await assert.rejects(() => withRetry(
    async () => { throw new Error('HTTP 503'); },
    { attempts: 3, baseMs: 10, sleep: async () => {}, onRetry: (i) => seen.push(i) },
  ));
  assert.deepEqual(seen.map((s) => [s.attempt, s.delayMs]), [[1, 10], [2, 20]]);
});

// ══ 배선 ══
//
// 모듈을 만들어 놓고 스크립트가 안 부르면 예전 그대로다. 단정은 **주석을
// 벗긴 코드**에만 대고 돌린다 — 이 파일과 스크립트 머리말이 옛 코드를
// 인용하므로, 원문 글자로 단정하면 머리말이 단정을 만족시킨다.

const code = (() => {
  const raw = readFileSync(new URL('./ai-issue-council.mjs', import.meta.url), 'utf8');
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n');
})();

test('★ 호출 타임아웃이 120초다 — 60초 하드코딩이 남아 있지 않다', () => {
  assert.match(code, /COUNCIL_HTTP_TIMEOUT_MS\s*\|\|\s*120_000/, '기본 120초여야 한다');
  assert.match(code, /AbortSignal\.timeout\(\s*HTTP_TIMEOUT_MS\s*\)/, '상수를 써야 한다');
  assert.doesNotMatch(code, /AbortSignal\.timeout\(\s*60_000\s*\)/, '60초 하드코딩이 남아 있다');
});

test('★ Gemini 호출이 지수 백오프를 지난다 — 고정 3초·1회가 남아 있지 않다', () => {
  assert.match(code, /from\s+["']\.\/lib\/ai-retry\.mjs["']/, '재시도 모듈을 import하지 않는다');
  assert.match(code, /withRetry\(/, 'withRetry 로 감싸지 않는다');
  assert.match(code, /baseMs:\s*RETRY_BASE_MS/, '백오프 간격을 넘기지 않는다');
  assert.doesNotMatch(code, /503 혼잡 — 3초 후 1회 재시도/, '고정 3초·1회 재시도가 남아 있다');
  assert.doesNotMatch(code, /await sleep\(3000\)/, '고정 3초 대기가 남아 있다');
});

test('★ 404 는 재시도가 아니라 모델 교체로 다룬다 (구분이 사라지지 않았다)', () => {
  assert.match(code, /HTTP 404/, '404 분기가 사라졌다');
  assert.match(code, /resolveGeminiModel\(\)/, '모델을 다시 고르지 않는다');
});

test('★ #854 가 고친 라운드 완료 판정을 건드리지 않았다', () => {
  // 이 PR은 재시도·타임아웃만 바꾼다. 완료 판정은 main 것을 그대로 둔다.
  assert.match(code, /활성 제공자 모두 R1\/R2 완료/, '#854 의 완료 판정이 사라졌다');
});
