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

// Conservative request reservations bound the entire R1/R2 execution, including
// failed requests, timeouts and model rediscovery. These are caps, not metered
// usage or a claim about billing. A retry never raises max_tokens.
function tokenSetting(raw, fallback, maximum) {
  const value = raw == null || raw === "" ? fallback : Number(raw);
  return Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : null;
}
const ANTHROPIC_MAX_TOKENS = tokenSetting(process.env.COUNCIL_ANTHROPIC_MAX_TOKENS, 8000, 8000);
const ANTHROPIC_MAX_TOKENS_CAP = tokenSetting(process.env.COUNCIL_ANTHROPIC_MAX_TOKENS_CAP, 32000, 32000);
const ANTHROPIC_REQUEST_TOKENS = ANTHROPIC_MAX_TOKENS !== null && ANTHROPIC_MAX_TOKENS_CAP !== null
  ? Math.min(ANTHROPIC_MAX_TOKENS, ANTHROPIC_MAX_TOKENS_CAP) : null;
const ANTHROPIC_ROUND_TOKENS = tokenSetting(process.env.COUNCIL_ANTHROPIC_ROUND_TOKENS,
  ANTHROPIC_REQUEST_TOKENS === null ? null : ANTHROPIC_REQUEST_TOKENS * 2, 16000);
let anthropicReservedTokens = 0;
let anthropicRequests = 0;
let anthropicStartedAt = null;
function anthropicRemainingMs() {
  if (anthropicStartedAt === null) anthropicStartedAt = Date.now();
  const remaining = Math.min(240000, HTTP_TIMEOUT_MS * 2) - (Date.now() - anthropicStartedAt);
  if (remaining <= 0) throw new Error("ANTHROPIC 회차 전체 대기 한도를 소진했습니다");
  return Math.min(HTTP_TIMEOUT_MS, remaining);
}
function anthropicReservation(tokens = 0) {
  anthropicRemainingMs();
  if (ANTHROPIC_REQUEST_TOKENS === null || ANTHROPIC_ROUND_TOKENS === null) {
    throw new Error("ANTHROPIC 토큰 설정은 유한한 양의 정수와 기존 상한 안이어야 합니다");
  }
  if (anthropicRequests >= Math.min(3, Math.floor(RETRY_ATTEMPTS)) * 2
      || anthropicReservedTokens + tokens > ANTHROPIC_ROUND_TOKENS) {
    throw new Error("ANTHROPIC 회차 전체 요청/토큰 예약 한도를 소진했습니다");
  }
  anthropicRequests += 1;
  anthropicReservedTokens += tokens;
}
function anthropicBudget() {
  if (ANTHROPIC_REQUEST_TOKENS === null || ANTHROPIC_ROUND_TOKENS === null) {
    throw new Error("ANTHROPIC 토큰 설정을 확인할 수 없습니다");
  }
  const remaining = ANTHROPIC_ROUND_TOKENS - anthropicReservedTokens;
  if (remaining <= 0) throw new Error("ANTHROPIC 회차 전체 토큰 예약 한도를 소진했습니다");
  return Math.min(ANTHROPIC_REQUEST_TOKENS, remaining);
}
function isAnthropicBudgetShort(err) {
  return err != null && err.name === "AnthropicBudgetShort";
}

const rawGeminiModel = (process.env.GEMINI_MODEL || "").trim();
const GEMINI_DEFAULT_MODEL = "gemini-3.8-flash";
const GEMINI_OVERLOAD_FALLBACK = "gemini-3.5-flash-lite";
let geminiModel =
  !rawGeminiModel || rawGeminiModel === "gemini-2.5-flash"
    ? GEMINI_DEFAULT_MODEL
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
  const { timeoutMs = HTTP_TIMEOUT_MS, ...request } = options;
  const signal = timeoutMs < HTTP_TIMEOUT_MS
    ? AbortSignal.timeout(timeoutMs) : AbortSignal.timeout(HTTP_TIMEOUT_MS);
  const res = await fetch(url, { ...request, signal });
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
  let model = geminiModel;
  const requestWithRetry = () => withRetry(() => requestGemini(model, system, user), {
    attempts: RETRY_ATTEMPTS,
    baseMs: RETRY_BASE_MS,
    sleep,
    onRetry: ({ attempt, delayMs, error }) => {
      const why = redact(String(error?.message || error?.name || error)).slice(0, 140);
      const failedModel = model;
      // 혼잡이 계속되면 마지막 재시도를 Flash-Lite에 사용한다.
      if (model === GEMINI_DEFAULT_MODEL && /^HTTP 503:/.test(why) && attempt === Math.floor(RETRY_ATTEMPTS) - 1) {
        model = GEMINI_OVERLOAD_FALLBACK;
      }
      console.log(`[info] GEMINI(${failedModel}) 일시 장애 ${attempt}차 — ${delayMs}ms 후 ${model} 재시도: ${why}`);
    },
  });
  let text;
  try {
    text = await requestWithRetry();
  } catch (e) {
    // 원래 모델의 404만 모델 검색으로 복구한다. 마지막 재시도의 404는 그대로 남긴다.
    if (model !== geminiModel || !/^HTTP 404:/.test(String(e?.message))) throw e;
    model = await resolveGeminiModel();
    text = await requestWithRetry();
  }
  if (text) geminiModel = model;
  return text;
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
  anthropicReservation();
  const list = await fetchJson("https://api.anthropic.com/v1/models?limit=20", {
    timeoutMs: anthropicRemainingMs(),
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

async function requestAnthropic(model, system, user, maxTokens) {
  anthropicReservation(maxTokens);
  const data = await fetchJson("https://api.anthropic.com/v1/messages", {
    timeoutMs: anthropicRemainingMs(),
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
  if (data?.stop_reason === "max_tokens") {
    const err = new Error(`ANTHROPIC 응답이 상한(${maxTokens})에서 잘렸습니다 — 완성 의견으로 게시하지 않습니다`);
    err.name = "AnthropicBudgetShort";
    throw err;
  }
  if (!text) {
    const types = (data?.content || []).map((b) => b.type).join(",") || "none";
    console.log(`[warn] ANTHROPIC 빈 응답 (stop_reason=${data?.stop_reason || "unknown"}, blocks=${types})`);
  }
  return text;
}

async function callAnthropic(system, user) {
  anthropicBudget(); // Invalid settings stop this provider before discovery.
  if (!anthropicModel) await resolveAnthropicModel();
  const attempts = Math.min(3, Math.max(1, Math.floor(RETRY_ATTEMPTS)));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await requestAnthropic(anthropicModel, system, user, anthropicBudget());
    } catch (e) {
      const missing = /^HTTP 404:/.test(String(e?.message || ""));
      if (attempt === attempts || !(missing || isAnthropicBudgetShort(e) || isTransientError(e))) throw e;
      anthropicBudget(); // Timeouts and rejections keep their reservation.
      if (missing) {
        await resolveAnthropicModel(); // Shares the same execution request cap.
      } else {
        console.log(`[warn] ANTHROPIC ${attempt}차 — 동일 상한/잔여 회차 예산 안에서 재시도: ${redact(e?.message)}`);
        await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
      }
    }
  }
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
