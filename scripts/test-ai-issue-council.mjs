// scripts/test-ai-issue-council.mjs
//
// `node --test scripts/test-*.mjs` (ci.yml의 글롭)에 자동으로 걸린다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { councilOutcome } from "./lib/council-outcome.mjs";
import { backoffDelays, isTransientError, withRetry } from "./lib/ai-retry.mjs";
import { ROUNDS, missingRounds, roundKey, roundsDone, shouldSkipRun } from "./lib/council-rounds.mjs";

// ══ 판정 ══

test("댓글 0건 + 호출 전부 실패 → 실패로 끝난다 (success가 아니다)", () => {
  const r = councilOutcome({ posted: 0, r1Errors: ["x", "y"], r2Errors: ["z"] });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 1);
  assert.match(r.summary, /호출이 전부 실패/);
  assert.match(r.summary, /아무 의견도 남기지 못했습니다/);
});

test("댓글 0건 + 오류도 0건 → 그래도 실패다 (조용히 아무것도 안 한 것)", () => {
  const r = councilOutcome({ posted: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 1);
  assert.match(r.summary, /쓸 내용이 0/);
});

test("댓글이 하나라도 있으면 통과 — 일부 실패는 기록으로 남는다", () => {
  const r = councilOutcome({ posted: 2, r1Errors: ["a"], keyless: ["openai"] });
  assert.equal(r.ok, true);
  assert.equal(r.exitCode, 0);
  assert.match(r.summary, /남긴 댓글 2건/);
  assert.match(r.summary, /R1 오류 1건/);
  assert.match(r.summary, /키 미등록 1건 \(openai\)/);
});

test("오류 메시지 자체를 요약에 펼치지 않는다 (건수만)", () => {
  const r = councilOutcome({ posted: 0, r1Errors: ["sk-SHOULD-NOT-APPEAR"] });
  assert.ok(!r.summary.includes("SHOULD-NOT-APPEAR"), "오류 본문이 요약에 실리면 안 된다");
});

test("이상한 입력을 통과로 읽지 않는다", () => {
  for (const bad of [undefined, null, {}, { posted: "" }, { posted: NaN }, { posted: -3 }]) {
    const r = councilOutcome(bad);
    assert.equal(r.ok, false, `입력 ${JSON.stringify(bad)}`);
  }
});

// ══ 배선 ══
//
// 판정을 만들어 놓고 스크립트가 안 부르면 워크플로는 그대로 거짓
// 초록을 켠다. 이 저장소에서 가장 자주 난 고장이 그것이라 소스에서 직접 센다.

test('★ ai-issue-council.mjs가 councilOutcome을 실제로 부르고 종료코드에 반영한다', () => {
  const src = readFileSync(new URL("./ai-issue-council.mjs", import.meta.url), "utf8");
  assert.match(src, /from\s+["']\.\/lib\/council-outcome\.mjs["']/, "모듈을 import해야 한다");
  assert.match(src, /councilOutcome\(/, "불러야 한다");
  assert.match(src, /process\.exit\(\s*outcome\.exitCode\s*\)/, "종료코드에 반영해야 한다");
});

test('★ R1 오류가 R2 댓글 각주에만 의존하지 않는다 (별도 배열로 센다)', () => {
  const src = readFileSync(new URL("./ai-issue-council.mjs", import.meta.url), "utf8");
  assert.match(src, /r1Errors/, "R1 오류를 따로 모아야 한다");
  assert.match(src, /r2Errors/, "R2 오류도 따로 모아야 한다");
});

// ══ AI × 라운드 완료 판정 ══
//
// 실제로 났던 고장: ANTHROPIC이 R2를 남기고 GEMINI가 실패한 뒤, 다음
// 예약 회차가 **마지막 댓글 하나만 보고** 전체를 건너뛰었다. GEMINI는
// 같은 기준 커밋에서 다시 시도되지 않았다. 부분 성공을 완료로 읽은 것이다.

const AT = { baseBranch: "main", shortSha: "ed00c1a" };
const body = (round, id, sha = "ed00c1a") =>
  `[${round} | AGENT: ${id}]\n- 작업: \`AUTO-${sha}\` · 기준: \`main@${sha}\` · 모델: \`m\`\n\n내용`;

test("라운드 census — 머리글과 기준 커밋이 둘 다 맞아야 센다", () => {
  const done = roundsDone([body("R1", "GEMINI"), body("R2", "ANTHROPIC")], AT);
  assert.equal(done.has(roundKey("GEMINI", "R1")), true);
  assert.equal(done.has(roundKey("ANTHROPIC", "R2")), true);
  assert.equal(done.has(roundKey("GEMINI", "R2")), false);
});

test("기준 커밋이 다른 완료는 지금의 완료가 아니다", () => {
  const done = roundsDone([body("R1", "GEMINI", "0ldc0de")], AT);
  assert.equal(done.size, 0, "옛 커밋의 R1을 현재 커밋의 완료로 셌다");
});

test("기준을 모르면 아무것도 완료가 아니다 (fail-closed)", () => {
  assert.equal(roundsDone([body("R1", "GEMINI")], { baseBranch: "", shortSha: "" }).size, 0);
  assert.equal(roundsDone([body("R1", "GEMINI")], undefined).size, 0);
  assert.equal(roundsDone(null, AT).size, 0);
});

test("본문 중간에 적힌 머리글은 센 것이 아니다", () => {
  // 인용·설명문 안의 `[R1 | AGENT: X]`가 완료를 만들면 안 된다.
  const quoted = `아래 댓글을 인용한다\n\n[R1 | AGENT: GEMINI]\n기준: \`main@ed00c1a\``;
  assert.equal(roundsDone([quoted], AT).size, 0, "머리글이 줄 맨 앞이 아닌데 셌다");
});

test("★ 부분 성공은 건너뛰기가 아니다 — 실패한 AI가 다시 돈다", () => {
  // ANTHROPIC만 R1·R2를 남긴 상태. GEMINI·OPENAI는 아직이다.
  const done = roundsDone([body("R1", "ANTHROPIC"), body("R2", "ANTHROPIC")], AT);
  const v = shouldSkipRun({
    eventName: "schedule",
    activeIds: ["GEMINI", "OPENAI", "ANTHROPIC"],
    done,
  });
  assert.equal(v.skip, false, "부분 성공을 완료로 읽어 회차를 건너뛰었다");
  assert.deepEqual(
    v.missing.map((m) => `${m.id} ${m.round}`),
    ["GEMINI R1", "OPENAI R1", "GEMINI R2", "OPENAI R2"],
  );
});

test("활성 AI 전부가 R1·R2를 남긴 뒤에만 건너뛴다", () => {
  const bodies = [];
  for (const id of ["GEMINI", "ANTHROPIC"]) for (const r of ROUNDS) bodies.push(body(r, id));
  const done = roundsDone(bodies, AT);
  assert.equal(shouldSkipRun({ eventName: "schedule", activeIds: ["GEMINI", "ANTHROPIC"], done }).skip, true);
  // 키가 하나 더 붙으면 다시 할 일이 생긴다
  assert.equal(shouldSkipRun({ eventName: "schedule", activeIds: ["GEMINI", "ANTHROPIC", "OPENAI"], done }).skip, false);
});

test("R2만 남은 상태도 건너뛰지 않는다", () => {
  const done = roundsDone([body("R1", "GEMINI"), body("R1", "ANTHROPIC"), body("R2", "ANTHROPIC")], AT);
  const v = shouldSkipRun({ eventName: "schedule", activeIds: ["GEMINI", "ANTHROPIC"], done });
  assert.equal(v.skip, false);
  assert.deepEqual(v.missing, [{ id: "GEMINI", round: "R2" }]);
});

test("예약이 아닌 실행은 건너뛰지 않는다 (사람이 지금 돌리라고 한 것)", () => {
  const bodies = [];
  for (const id of ["GEMINI"]) for (const r of ROUNDS) bodies.push(body(r, id));
  const done = roundsDone(bodies, AT);
  for (const eventName of ["workflow_dispatch", "issues", "issue_comment", ""]) {
    assert.equal(shouldSkipRun({ eventName, activeIds: ["GEMINI"], done }).skip, false, eventName);
  }
});

test("활성 AI가 0이면 건너뛰기로 가리지 않는다", () => {
  const v = shouldSkipRun({ eventName: "schedule", activeIds: [], done: new Set() });
  assert.equal(v.skip, false, "부를 AI가 없는 것을 '완료'로 적었다");
});

test("라운드 순서를 지킨다 — R1 전부가 R2보다 먼저다", () => {
  const m = missingRounds(["A", "B"], new Set());
  assert.deepEqual(m.map((x) => `${x.id}${x.round}`), ["AR1", "BR1", "AR2", "BR2"]);
});

// ══ 일시 장애 재시도 ══

test("타임아웃을 일시 장애로 센다 — 전에는 못 봤다", () => {
  const t = new Error("timed out");
  t.name = "TimeoutError";
  assert.equal(isTransientError(t), true, "AbortSignal.timeout 의 TimeoutError 를 놓쳤다");
  const a = new Error("The operation was aborted");
  a.name = "AbortError";
  assert.equal(isTransientError(a), true);
  assert.equal(isTransientError(new Error("fetch failed: ETIMEDOUT")), true);
});

test("혼잡 HTTP 코드는 일시 장애다", () => {
  for (const code of [429, 502, 503, 504]) {
    assert.equal(isTransientError(new Error(`HTTP ${code}: busy`)), true, String(code));
  }
});

test("영구 오류는 재시도하지 않는다 — 원인을 가리지 않는다", () => {
  for (const code of [400, 401, 403, 404]) {
    assert.equal(isTransientError(new Error(`HTTP ${code}: nope`)), false, String(code));
  }
  assert.equal(isTransientError(new Error("무언가 잘못됐습니다")), false);
  assert.equal(isTransientError(undefined), false);
});

test("백오프가 지수로 늘어난다 — 고정 간격이 아니다", () => {
  assert.deepEqual(backoffDelays(3, 2000), [2000, 4000]);
  assert.deepEqual(backoffDelays(4, 1000), [1000, 2000, 4000]);
  assert.deepEqual(backoffDelays(1, 2000), [], "1회 시도면 기다리지 않는다");
});

test("일시 장애면 다시 부르고, 기다린 간격이 지수다", async () => {
  const waited = [];
  let calls = 0;
  const err = new Error("HTTP 503: busy");
  const out = await withRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw err;
      return "ok";
    },
    { attempts: 3, baseMs: 2000, sleep: async (ms) => { waited.push(ms); } },
  );
  assert.equal(out, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(waited, [2000, 4000]);
});

test("영구 오류는 첫 번에 그대로 던진다 (기다리지 않는다)", async () => {
  const waited = [];
  let calls = 0;
  await assert.rejects(
    () => withRetry(async () => { calls += 1; throw new Error("HTTP 404: gone"); },
      { attempts: 3, baseMs: 2000, sleep: async (ms) => { waited.push(ms); } }),
    /HTTP 404/,
  );
  assert.equal(calls, 1, "영구 오류에 재시도했다");
  assert.deepEqual(waited, []);
});

test("재시도를 소진하면 마지막 오류를 그대로 던진다", async () => {
  let calls = 0;
  await assert.rejects(
    () => withRetry(async () => { calls += 1; throw new Error(`HTTP 503: try ${calls}`); },
      { attempts: 3, baseMs: 1, sleep: async () => {} }),
    /try 3/,
  );
  assert.equal(calls, 3);
});

// ══ 배선 ══
//
// 판정을 만들어 놓고 스크립트가 안 부르면 워크플로는 그대로 거짓 초록을
// 켠다. 단정은 **주석을 벗긴 코드**에만 대고 돌린다 — 이 파일과 스크립트
// 머리말이 옛 코드를 인용하므로, 원문 글자로 단정하면 머리말이 단정을
// 만족시킨다(이 저장소가 이미 겪은 결함이다).

const councilCode = (() => {
  const raw = readFileSync(new URL("./ai-issue-council.mjs", import.meta.url), "utf8");
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join("\n");
})();

test("★ 재시도·라운드 판정 모듈을 실제로 import한다", () => {
  assert.match(councilCode, /from\s+["']\.\/lib\/ai-retry\.mjs["']/, "재시도 모듈을 import해야 한다");
  assert.match(councilCode, /from\s+["']\.\/lib\/council-rounds\.mjs["']/, "라운드 모듈을 import해야 한다");
});

test("★ 호출 타임아웃이 120초다 — 60초 하드코딩이 남아 있지 않다", () => {
  assert.match(councilCode, /COUNCIL_HTTP_TIMEOUT_MS\s*\|\|\s*120_000/, "기본 120초여야 한다");
  assert.match(councilCode, /AbortSignal\.timeout\(\s*HTTP_TIMEOUT_MS\s*\)/, "상수를 써야 한다");
  assert.doesNotMatch(councilCode, /AbortSignal\.timeout\(\s*60_000\s*\)/, "60초 하드코딩이 남아 있다");
});

test("★ Gemini 호출이 지수 백오프 재시도를 지난다", () => {
  assert.match(councilCode, /withRetry\(/, "withRetry 로 감싸야 한다");
  assert.match(councilCode, /baseMs:\s*RETRY_BASE_MS/, "백오프 간격을 넘겨야 한다");
  assert.doesNotMatch(councilCode, /일시 혼잡 — 2초 후 1회 재시도/, "고정 2초·1회 재시도가 남아 있다");
});

test("★ 건너뛰기가 AI×라운드 판정을 지난다 — 마지막 댓글 하나로 정하지 않는다", () => {
  assert.match(councilCode, /roundsDone\(/, "완료 census 를 불러야 한다");
  assert.match(councilCode, /shouldSkipRun\(/, "건너뛰기 판정을 불러야 한다");
  assert.match(councilCode, /done\.has\(roundKey\(p\.id,\s*["']R1["']\)\)/, "R1 중복 호출을 막아야 한다");
  assert.match(councilCode, /done\.has\(roundKey\(p\.id,\s*["']R2["']\)\)/, "R2 중복 호출을 막아야 한다");
  assert.doesNotMatch(
    councilCode,
    /includes\(["']\[R2 \| AGENT:["']\)/,
    "마지막 댓글 하나로 건너뛰던 옛 판정이 남아 있다",
  );
});

test("★ R2 재료가 지난 회차의 R1도 포함한다", () => {
  // `fresh` 는 1분 이내 댓글만 본다. census 의 R1 을 합치지 않으면
  // R1만 성공한 AI 는 다음 회차에 R2 를 돌 재료가 없다.
  assert.match(councilCode, /censusR1/, "census 의 R1 을 모아야 한다");
  assert.match(councilCode, /new Set\(\[\s*\.\.\.fetchedR1/, "세 출처를 합쳐야 한다");
  assert.doesNotMatch(
    councilCode,
    /fetchedR1\.length > 0 \? fetchedR1 : r1PostedBodies/,
    "지난 회차 R1 을 버리던 옛 선택이 남아 있다",
  );
});
