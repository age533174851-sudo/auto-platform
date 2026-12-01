#!/usr/bin/env node
import { councilOutcome } from "./lib/council-outcome.mjs";
import { isTransientError, withRetry } from "./lib/ai-retry.mjs";
const GITHUB_API = "https://api.github.com";

const EVENT_NAME = (process.env.EVENT_NAME || "workflow_dispatch").trim();
const REPO = (process.env.GITHUB_REPOSITORY || "age533174851-sudo/auto-platform").trim();
const ISSUE_NUMBER = Number(process.env.ISSUE_NUMBER || "724");
const BASE_BRANCH = (process.env.BASE_BRANCH || "main").trim();

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";

// Anthropic 한 번에 줄 토큰 상한.
//
// ★ 왜 3000에서 올렸는가 — 생각만 하고 본문을 못 냈다
// ───────────────────────────────────────────────────
// 2026-12-01T01:56Z 실행(run 46557302240) 로그:
//
//     [warn] ANTHROPIC 빈 응답 (stop_reason=max_tokens, blocks=thinking)
//     [council] 실패로 끝냅니다 — 남긴 댓글 0건
//
// `blocks=thinking`은 모델이 **생각 블록만** 내고 본문(text) 블록을 못
// 냈다는 뜻이다. `max_tokens: 3000`을 생각에 다 썼다. 그래서 3000 토큰을
// 매번 쓰고 **결과는 0자**였다 — 올리는 쪽이 오히려 덜 쓴다.
//
// 상한을 못 채우면 버리지 않고 **더 주고 다시 묻는다**(아래 callAnthropic).
const ANTHROPIC_MAX_TOKENS = Math.max(1000, Number(process.env.COUNCIL_ANTHROPIC_MAX_TOKENS || 8000));
// 재시도로 올릴 수 있는 천장. 무한정 올리지 않는다.
const ANTHROPIC_MAX_TOKENS_CAP = Math.max(
  ANTHROPIC_MAX_TOKENS,
  Number(process.env.COUNCIL_ANTHROPIC_MAX_TOKENS_CAP || 32000),
);

/** 시도마다 두 배. 1차 8000 → 2차 16000 → 3차 32000(천장). */
function anthropicBudget(attempt) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const want = ANTHROPIC_MAX_TOKENS * 2 ** (n - 1);
  return Math.min(Number.isFinite(want) ? want : ANTHROPIC_MAX_TOKENS_CAP, ANTHROPIC_MAX_TOKENS_CAP);
}

/** 본문 없이 상한에 닿은 것 — 더 주면 될 수 있으므로 일시 장애로 본다. */
function isAnthropicBudgetShort(err) {
  return err != null && err.name === "AnthropicBudgetShort";
}

const rawGeminiModel = (process.env.GEMINI_MODEL || "").trim();
let geminiModel =
  !rawGeminiModel || rawGeminiModel === "gemini-2.5-flash"
    ? "gemini-3.8-flash"
    : rawGeminiModel;

const OPENAI_MODEL = (process.env.OPENAI_MODEL || "gpt-4.1-mini").trim();

const rawAnthropicModel = (process.env.ANTHROPIC_MODEL || "").trim();
let anthropicModel =
  rawAnthropicModel === "claude-sonnet-4-20250514" ? "" : rawAnthropicModel;

const SECRET_VALUES = [GITHUB_TOKEN, GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY]
  .filter((v) => v && v.length >= 8);

for (const s of SECRET_VALUES) console.log(`::add-mask::${s}`);

function redact(text) {
  let safe = String(text || "");
  for (const s of SECRET_VALUES) safe = safe.split(s).join("[REDACTED]");
  return safe
    .replace(/\bAIza[0-9A-Za-z\-_]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\bsk-(?:proj-|ant-)?[0-9A-Za-z\-_]{16,}\b/g, "[REDACTED_KEY]")
    .replace(/\bgh[pousr]_[0-9A-Za-z]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bgithub_pat_[0-9A-Za-z_]{20,}\b/g, "[REDACTED_TOKEN]");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// **한 번의 호출이 기다리는 시간.** AI 스튜디오(Gemini)는 긴 프롬프트에서
// 60초를 넘기는 일이 있었고, 그때 `AbortSignal.timeout`이 던지는
// `TimeoutError`는 아래 재시도 판정의 `HTTP 503` 문자열 검사에 걸리지
// 않았다 — **타임아웃 한 번이 그 AI의 그 라운드를 통째로 실패로 만들었다.**
const HTTP_TIMEOUT_MS = Math.max(1000, Number(process.env.COUNCIL_HTTP_TIMEOUT_MS || 120_000));
/** 일시 장애 재시도: 첫 호출을 포함한 시도 횟수와 첫 대기 간격 */
const RETRY_ATTEMPTS = Math.max(1, Number(process.env.COUNCIL_RETRY_ATTEMPTS || 3));
const RETRY_BASE_MS = Math.max(0, Number(process.env.COUNCIL_RETRY_BASE_MS || 2000));

async function fetchJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${redact(text).slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const ghHeaders = () => ({
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${GITHUB_TOKEN}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "traigo-ai-council",
  "Content-Type": "application/json",
});

async function getLatestComments(owner, repo, total, limit = 12) {
  if (!total) return [];
  const lastPage = Math.max(1, Math.ceil(total / 100));
  let list = await fetchJson(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${ISSUE_NUMBER}/comments?per_page=100&page=${lastPage}`,
    { headers: ghHeaders() },
  );
  if (list.length < limit && lastPage > 1) {
    const prev = await fetchJson(
      `${GITHUB_API}/repos/${owner}/${repo}/issues/${ISSUE_NUMBER}/comments?per_page=100&page=${lastPage - 1}`,
      { headers: ghHeaders() },
    );
    list = [...prev, ...list];
  }
  return list.slice(-limit);
}

async function getAllOpenPrs(owner, repo, maxPages = 5) {
  const all = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = await fetchJson(
      `${GITHUB_API}/repos/${owner}/${repo}/pulls?state=open&per_page=100&page=${page}`,
      { headers: ghHeaders() },
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function postComment(owner, repo, body) {
  return fetchJson(`${GITHUB_API}/repos/${owner}/${repo}/issues/${ISSUE_NUMBER}/comments`, {
    method: "POST",
    headers: ghHeaders(),
    body: JSON.stringify({ body: redact(body) }),
  });
}

async function resolveGeminiModel() {
  const list = await fetchJson("https://generativelanguage.googleapis.com/v1beta/models?pageSize=50", {
    headers: { "x-goog-api-key": GEMINI_API_KEY },
  });
  const names = (list?.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => String(m.name || "").replace(/^models\//, ""))
    .filter(Boolean);
  const picked =
    names.find((id) => /^gemini-3.*flash/i.test(id)) ||
    names.find((id) => /gemini.*flash/i.test(id) && !/2\.5|2\.0|1\.5/i.test(id)) ||
    names.find((id) => /flash/i.test(id)) ||
    names[0];
  if (!picked) throw new Error("Gemini 사용 가능한 모델을 찾지 못했습니다.");
  console.log(`[info] Gemini 모델 자동 선택: ${picked}`);
  geminiModel = picked;
  return picked;
}

async function requestGemini(model, system, user) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const data = await fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
    }),
  });
  const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("\n").trim();
  if (!text) console.log(`[warn] GEMINI 빈 응답 (finishReason=${data?.candidates?.[0]?.finishReason || "unknown"})`);
  return text;
}

async function callGemini(system, user) {
  // **일시 장애는 지수 백오프로 다시 부른다.** 전에는 `HTTP 503`만 보고
  // 고정 3초·1회였다. 타임아웃(`TimeoutError`)은 그 문자열 검사에 걸리지
  // 않아 **재시도 없이 실패**했고, 혼잡이 3초를 넘으면 그대로 끝났다.
  // 판정과 백오프는 `lib/ai-retry.mjs` 한 곳에 있다.
  const noteRetry = ({ attempt, delayMs, error }) => {
    const why = redact(String(error?.message || error?.name || error)).slice(0, 140);
    console.log(`[info] GEMINI(${geminiModel}) 일시 장애 ${attempt}차 — ${delayMs}ms 후 재시도: ${why}`);
  };
  try {
    return await withRetry(() => requestGemini(geminiModel, system, user), {
      attempts: RETRY_ATTEMPTS, baseMs: RETRY_BASE_MS, sleep, onRetry: noteRetry,
    });
  } catch (e) {
    // 모델이 없는 것(404)은 일시 장애가 아니다 — 다시 걸어도 같은 답이
    // 온다. 쓸 수 있는 모델을 다시 고르고 그쪽으로 한 번 간다.
    if (String(e.message || "").includes("HTTP 404")) {
      await resolveGeminiModel();
      return await withRetry(() => requestGemini(geminiModel, system, user), {
        attempts: RETRY_ATTEMPTS, baseMs: RETRY_BASE_MS, sleep, onRetry: noteRetry,
      });
    }
    // 영구 오류(400·401·403 …)는 그대로 던진다. 재시도는 원인을 가린다.
    throw e;
  }
}

async function callOpenAI(system, user) {
  const data = await fetchJson("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
  });
  const text = data?.choices?.[0]?.message?.content?.trim() || "";
  if (!text) console.log(`[warn] OPENAI 빈 응답 (finish_reason=${data?.choices?.[0]?.finish_reason || "unknown"})`);
  return text;
}

async function resolveAnthropicModel() {
  const list = await fetchJson("https://api.anthropic.com/v1/models?limit=20", {
    headers: {
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
  });
  const ids = (list?.data || []).map((m) => m.id).filter(Boolean);
  const picked =
    ids.find((id) => /sonnet/i.test(id)) ||
    ids.find((id) => /claude/i.test(id)) ||
    ids[0];
  if (!picked) throw new Error("Anthropic 사용 가능한 모델을 찾지 못했습니다.");
  console.log(`[info] Anthropic 모델 자동 선택: ${picked}`);
  anthropicModel = picked;
  return picked;
}

async function requestAnthropic(model, system, user, maxTokens = ANTHROPIC_MAX_TOKENS) {
  const data = await fetchJson("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: user }],
    }),
  });
  const text = (data?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  if (!text) {
    const types = (data?.content || []).map((b) => b.type).join(",") || "none";
    const stop = data?.stop_reason || "unknown";
    console.log(`[warn] ANTHROPIC 빈 응답 (stop_reason=${stop}, blocks=${types}, max_tokens=${maxTokens})`);
    // 상한에 닿아서 비었으면 **더 주면 될 수 있다.** 조용히 빈 문자열을
    // 돌려주면 위에서 "의견 없음"이 되어 회차가 통째로 날아간다.
    if (stop === "max_tokens") {
      const err = new Error(`ANTHROPIC 본문 없이 상한(${maxTokens})에 닿았습니다`);
      err.name = "AnthropicBudgetShort";
      throw err;
    }
  }
  return text;
}

async function callAnthropic(system, user) {
  if (!anthropicModel) await resolveAnthropicModel();
  return await withRetry(
    async (attempt) => {
      const budget = anthropicBudget(attempt);
      try {
        return await requestAnthropic(anthropicModel, system, user, budget);
      } catch (e) {
        if (String(e.message).includes("HTTP 404")) {
          await resolveAnthropicModel();
          return await requestAnthropic(anthropicModel, system, user, budget);
        }
        throw e;
      }
    },
    {
      // 일시 장애(503·타임아웃)와 **상한 부족**을 둘 다 다시 묻는다.
      isRetryable: (e) => isAnthropicBudgetShort(e) || isTransientError(e),
      onRetry: ({ attempt, delayMs, error }) => {
        const why = isAnthropicBudgetShort(error)
          ? `본문 없이 상한에 닿음 → ${anthropicBudget(attempt + 1)}로 올려 다시 묻습니다`
          : String(error?.message || error);
        console.log(`[warn] ANTHROPIC ${attempt}차 — ${delayMs}ms 후 재시도: ${why}`);
      },
    },
  );
}

const PROVIDERS = [
  { id: "GEMINI", key: GEMINI_API_KEY, get model() { return geminiModel; }, call: callGemini },
  { id: "OPENAI", key: OPENAI_API_KEY, get model() { return OPENAI_MODEL; }, call: callOpenAI },
  { id: "ANTHROPIC", key: ANTHROPIC_API_KEY, get model() { return anthropicModel || "auto"; }, call: callAnthropic },
];

const COUNCIL_SYSTEM_PROMPT = [
  "너는 TRAIGO(age533174851-sudo/auto-platform)의 7개 AI 동등 협업자 중 하나다.",
  "규칙(docs/AI_COLLABORATION_RULES.md):",
  "1. 특정 AI를 총괄·최종 결정자·지시자로 취급하지 말고 동등하게 분석·설계·오류 수정·테스트·교차 검증에 참여하라.",
  "2. 의견 충돌은 추측이 아니라 실제 코드·테스트·로그·PR 상태를 근거로 비교하고, 합의되지 않은 부분은 검증 근거와 함께 기록하라.",
  "3. 연결되지 않았거나 실제 댓글이 없는 AI와 소통했다고 허위 보고하지 마라.",
  "4. 열린 PR과 동일 파일 충돌·중복 구현을 피하고, 선행 PR 충돌(#343 -> #347 -> #384 등)을 무시한 병합을 제안하지 마라.",
  "5. 비밀값 출력, main 직접 푸시, 운영 배포, 실거래 주문, 운영 DB 변경, 추가 결제는 별도 승인 범위이므로 절대 실행·지시하지 마라.",
  "6. 한국어로 간결하게 작성하되 반드시 아래 5개 항목을 포함하라:",
  "   - 실제 수행한 작업",
  "   - 확인된 문제와 해결 방안",
  "   - 다른 AI와의 의견 차이",
  "   - 변경 파일과 테스트 (없으면 '없음 — 검토 회차'와 확인한 커밋/PR 근거 명시)",
  "   - 다음에 수행할 작업",
].join("\n");

// A partial council round is not a completed round. Never combine old runs.
function councilComment(body, branch, sha) {
  const [header, metadata, ...rest] = String(body || "").split("\n");
  const round = /^\[(R[12]) \| AGENT: (GEMINI|OPENAI|ANTHROPIC)\]$/.exec(header);
  if (!round || !metadata || !rest.join("\n").trim()) return null;
  const fields = /^- 작업: `[^`]+` · 기준: `([^`]+)` · 모델: `[^`]+` · 실행ID: `([^`]+)`$/.exec(metadata);
  if (!fields || fields[1] !== branch + "@" + sha) return null;
  return { round: round[1], provider: round[2], runId: fields[2] };
}

function scheduledRoundComplete(recent, active, branch, sha) {
  if (!active.length || sha === "unknown") return false;
  const last = recent.at(-1);
  // Only GitHub Actions' own structured comments count, not a human quotation.
  if (last?.user?.login !== "github-actions[bot]") return false;
  const end = councilComment(last.body, branch, sha);
  if (!end || end.round !== "R2") return false;
  const completed = new Set();
  for (const c of recent) {
    if (c.user?.login !== last.user.login) continue;
    const info = councilComment(c.body, branch, sha);
    if (info?.runId === end.runId) completed.add(info.provider + ":" + info.round);
  }
  return active.every(p => completed.has(p.id + ":R1") && completed.has(p.id + ":R2"));
}

async function main() {
  const [owner, repo] = REPO.split("/");

  const branch = await fetchJson(`${GITHUB_API}/repos/${owner}/${repo}/branches/${BASE_BRANCH}`, { headers: ghHeaders() });
  const shortSha = (branch?.commit?.sha || "unknown").slice(0, 7);
  const taskId = (process.env.TASK_ID || "").trim() || `AUTO-${shortSha}`;
  const runId = `${taskId}-${Date.now().toString(36)}`;

  const issue = await fetchJson(`${GITHUB_API}/repos/${owner}/${repo}/issues/${ISSUE_NUMBER}`, { headers: ghHeaders() });
  const recent = await getLatestComments(owner, repo, issue?.comments || 0, 12);

  const active = PROVIDERS.filter((p) => p.key.trim());
  if (active.length === 0) throw new Error("등록된 AI API 키가 없습니다.");
  if (EVENT_NAME === "schedule" && scheduledRoundComplete(recent, active, BASE_BRANCH, shortSha)) {
    console.log("[skip] 같은 실행에서 활성 제공자 모두 R1/R2 완료 — 새 댓글·커밋 없음");
    return;
  }

  const prs = await getAllOpenPrs(owner, repo, 5);
  const prScopeNote = prs.length >= 500 ? "조회 상한 500건 도달" : "조회된 열린 PR";
  const context = [
    `저장소: ${REPO} · 기준 커밋: ${BASE_BRANCH}@${shortSha} · 작업 번호: ${taskId}`,
    `\n### 이슈 #${ISSUE_NUMBER} 본문\n${redact(issue?.body || "").slice(0, 3500)}`,
    `\n### 최근 댓글\n${recent.map((c) => `[@${c.user?.login}] ${redact(c.body || "").slice(0, 600)}`).join("\n---\n") || "(없음)"}`,
    `\n### 열린 PR (${prs.length}건 · ${prScopeNote})\n${prs.map((p) => `- #${p.number} (${p.head?.ref}): ${p.title}`).join("\n") || "- 없음"}`,
  ].join("\n");

  const keyless = PROVIDERS.filter((p) => !p.key.trim()).map((p) => p.id);
  const skipped = PROVIDERS.filter((p) => !p.key.trim()).map((p) => `- ${p.id}: API 키 미등록`);

  let posted = 0;
  const r1Errors = [];
  const r2Errors = [];
  const r1PostedBodies = [];

  for (const p of active) {
    try {
      const out = await p.call(
        COUNCIL_SYSTEM_PROMPT,
        `작업 ${taskId}에 대한 1라운드(R1) 분석·점검 의견을 5개 필수 공유 항목 형식에 맞춰 작성하라.\n\n${context}`,
      );
      if (!out) continue;
      const body = `[R1 | AGENT: ${p.id}]\n- 작업: \`${taskId}\` · 기준: \`${BASE_BRANCH}@${shortSha}\` · 모델: \`${p.model}\` · 실행ID: \`${runId}\`\n\n${out}`;
      await postComment(owner, repo, body);
      r1PostedBodies.push(redact(body));
      posted += 1;
    } catch (e) {
      const msg = redact(e.message);
      r1Errors.push(msg);
      skipped.push(`- ${p.id} R1 오류: ${msg}`);
      console.error(`[error] ${p.id} R1 실패: ${msg}`);
    }
  }

  // Only opinions successfully posted during this exact execution are peers.
  // Do not reuse old comments with the same taskId or accidentally omit a local post.
  const r1List = r1PostedBodies;

  if (r1List.length === 0) {
    console.log("[info] R1 댓글이 없어 R2를 건너뜁니다.");
  }

  for (const p of active) {
    if (r1List.length === 0) break;
    const peers = r1List.filter((b) => !b.startsWith(`[R1 | AGENT: ${p.id}]`));
    const own = r1List.filter((b) => b.startsWith(`[R1 | AGENT: ${p.id}]`));
    const target = peers.length > 0
      ? peers.join("\n\n---\n\n")
      : own.length > 0
        ? `(다른 AI 댓글이 없어 아래 본인 R1 제안을 스스로 반박·검증하라)\n\n${own.join("\n\n")}`
        : "";
    if (!target.trim()) continue;

    try {
      const out = await p.call(
        COUNCIL_SYSTEM_PROMPT,
        `작업 ${taskId} (${BASE_BRANCH}@${shortSha}) 2라운드(R2) 교차 검증·반론·보완 의견을 5개 필수 공유 항목 형식에 맞춰 작성하라. 실제로 기록된 R1 댓글만 인용하고 미참여 AI와 소통했다고 적지 마라.\n\n${target}`,
      );
      if (!out) continue;
      const note = skipped.length ? `\n\n#### 미참여/오류 기록\n${skipped.join("\n")}` : "";
      await postComment(owner, repo, `[R2 | AGENT: ${p.id}]\n- 작업: \`${taskId}\` · 기준: \`${BASE_BRANCH}@${shortSha}\` · 모델: \`${p.model}\` · 실행ID: \`${runId}\`\n\n${out}${note}`);
      posted += 1;
    } catch (e) {
      const msg = redact(e.message);
      r2Errors.push(msg);
      console.error(`[error] ${p.id} R2 실패: ${msg}`);
    }
  }

  return councilOutcome({ posted, r1Errors, r2Errors, keyless });
}

main()
  .then((outcome) => {
    if (!outcome) return;
    console.log(`[council] ${outcome.summary}`);
    if (!outcome.ok) {
      console.error(`[council] 실패로 끝냅니다 — ${outcome.summary}`);
      process.exit(outcome.exitCode);
    }
  })
  .catch((e) => {
    console.error(redact(e?.stack || e?.message || e));
    process.exit(1);
  });
