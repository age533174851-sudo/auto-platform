#!/usr/bin/env node
import { councilOutcome } from "./lib/council-outcome.mjs";
import { isTransientError, withRetry } from "./lib/ai-retry.mjs";
import { roundKey, roundsDone, shouldSkipRun } from "./lib/council-rounds.mjs";
const GITHUB_API = "https://api.github.com";

const EVENT_NAME = (process.env.EVENT_NAME || "workflow_dispatch").trim();
const REPO = (process.env.GITHUB_REPOSITORY || "age533174851-sudo/auto-platform").trim();
const ISSUE_NUMBER = Number(process.env.ISSUE_NUMBER || "724");
const BASE_BRANCH = (process.env.BASE_BRANCH || "main").trim();

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";

const rawGeminiModel = (process.env.GEMINI_MODEL || "").trim();
let geminiModel =
  !rawGeminiModel || rawGeminiModel === "gemini-2.5-flash"
    ? "gemini-3.8-flash"
    : rawGeminiModel;
let cachedGeminiModels = null;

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
// 60초를 넘기는 일이 있었고, 그때 `TimeoutError`가 그 AI의 그 라운드를
// 통째로 실패로 만들었다. 120초로 넓히고, 넘더라도 아래 재시도가 받는다.
const HTTP_TIMEOUT_MS = Math.max(1000, Number(process.env.COUNCIL_HTTP_TIMEOUT_MS || 120_000));
/** 일시 장애 재시도: 첫 호출을 포함한 시도 횟수와 첫 대기 간격 */
const RETRY_ATTEMPTS = Math.max(1, Number(process.env.COUNCIL_RETRY_ATTEMPTS || 3));
const RETRY_BASE_MS = Math.max(0, Number(process.env.COUNCIL_RETRY_BASE_MS || 2000));
/** 예비 모델을 몇 개까지 돌려 볼지 */
const GEMINI_FALLBACK_LIMIT = Math.max(0, Number(process.env.GEMINI_FALLBACK_LIMIT || 4));
/** 완료된 (AI, 라운드) 짝을 세기 위해 훑는 댓글 수 */
const ROUND_CENSUS_LIMIT = Math.max(6, Number(process.env.COUNCIL_ROUND_CENSUS || 40));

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

function rankGeminiModel(id) {
  if (/^gemini-3.*flash/i.test(id) && !/lite/i.test(id)) return 1;
  if (/^gemini-3.*flash-lite/i.test(id)) return 2;
  if (/^gemini-3.*pro/i.test(id)) return 3;
  if (/^gemini-2\.5-flash$/i.test(id)) return 4;
  if (/^gemini-2\.5-flash-lite/i.test(id)) return 5;
  if (/^gemini-2\.5-pro/i.test(id)) return 6;
  if (/flash/i.test(id)) return 7;
  return 8;
}

async function listGeminiModels() {
  if (Array.isArray(cachedGeminiModels) && cachedGeminiModels.length > 0) {
    return cachedGeminiModels;
  }
  const list = await fetchJson("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100", {
    headers: { "x-goog-api-key": GEMINI_API_KEY },
  });
  const names = (list?.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => String(m.name || "").replace(/^models\//, ""))
    .filter((id) => /^gemini-/i.test(id) && !/embedding|imagen|veo|tts|audio|image|robotics|computer-use|live/i.test(id));

  names.sort((a, b) => rankGeminiModel(a) - rankGeminiModel(b) || b.localeCompare(a));
  cachedGeminiModels = names;
  return names;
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
  if (!text) console.log(`[warn] GEMINI(${model}) 빈 응답 (finishReason=${data?.candidates?.[0]?.finishReason || "unknown"})`);
  return text;
}

async function callGemini(system, user) {
  const tried = new Set();
  const attempt = async (model) => {
    tried.add(model);
    return await requestGemini(model, system, user);
  };
  const noteRetry = (model) => ({ attempt: n, delayMs, error }) => {
    const why = redact(String(error?.message || error?.name || error)).slice(0, 140);
    console.log(`[info] GEMINI(${model}) 일시 장애 ${n}차 — ${delayMs}ms 후 재시도: ${why}`);
  };

  try {
    // **타임아웃도 일시 장애로 센다.** 전에는 `HTTP 503` 문자열만 봤고,
    // `AbortSignal.timeout`이 던지는 `TimeoutError`는 거기에 안 걸렸다.
    return await withRetry(() => attempt(geminiModel), {
      attempts: RETRY_ATTEMPTS,
      baseMs: RETRY_BASE_MS,
      sleep,
      onRetry: noteRetry(geminiModel),
    });
  } catch (e) {
    const msg = String(e.message || "");
    const is404 = msg.includes("HTTP 404");
    // 영구 오류(400·401·403 …)는 우회하지 않는다 — 원인을 가린다.
    if (!is404 && !isTransientError(e)) throw e;

    console.log(
      `[warn] GEMINI(${geminiModel}) ${is404 ? "모델 없음" : "재시도 소진"} — 예비 모델 우회 시도`,
    );
    let lastErr = e;
    const models = await listGeminiModels().catch(() => []);
    const candidates = models.filter((id) => !tried.has(id)).slice(0, GEMINI_FALLBACK_LIMIT);
    for (const fallback of candidates) {
      try {
        console.log(`[info] GEMINI 예비 모델 시도: ${fallback}`);
        const res = await withRetry(() => attempt(fallback), {
          attempts: RETRY_ATTEMPTS,
          baseMs: RETRY_BASE_MS,
          sleep,
          onRetry: noteRetry(fallback),
        });
        geminiModel = fallback;
        console.log(`[info] GEMINI 우회 성공 — 현재 모델 전환: ${fallback}`);
        return res;
      } catch (fbErr) {
        lastErr = fbErr;
        console.log(`[warn] GEMINI 예비 모델(${fallback}) 실패: ${redact(String(fbErr.message || fbErr)).slice(0, 140)}`);
      }
    }
    throw lastErr;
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

async function requestAnthropic(model, system, user) {
  const data = await fetchJson("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 5000,
      system,
      messages: [{ role: "user", content: user }],
    }),
  });
  const text = (data?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  if (!text) {
    const types = (data?.content || []).map((b) => b.type).join(",") || "none";
    console.log(`[warn] ANTHROPIC 빈 응답 (stop_reason=${data?.stop_reason || "unknown"}, blocks=${types})`);
  } else if (data?.stop_reason === "max_tokens") {
    console.log("[warn] ANTHROPIC 응답이 max_tokens(5000)에 도달해 절단되었습니다.");
  }
  return text;
}

async function callAnthropic(system, user) {
  if (!anthropicModel) await resolveAnthropicModel();
  try {
    return await requestAnthropic(anthropicModel, system, user);
  } catch (e) {
    if (String(e.message).includes("HTTP 404")) {
      await resolveAnthropicModel();
      return await requestAnthropic(anthropicModel, system, user);
    }
    throw e;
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
  "6. 한국어로 작성하되 각 항목은 핵심 위주 3~5줄 이내로 간결하게 정리하고, 반드시 아래 5개 항목을 끝까지 완결하라:",
  "   - 실제 수행한 작업",
  "   - 확인된 문제와 해결 방안",
  "   - 다른 AI와의 의견 차이",
  "   - 변경 파일과 테스트 (없으면 '없음 — 검토 회차'와 확인한 커밋/PR 근거 명시)",
  "   - 다음에 수행할 작업",
].join("\n");

async function main() {
  const [owner, repo] = REPO.split("/");
  const startedAt = new Date(Date.now() - 60_000).toISOString();

  const branch = await fetchJson(`${GITHUB_API}/repos/${owner}/${repo}/branches/${BASE_BRANCH}`, { headers: ghHeaders() });
  const shortSha = (branch?.commit?.sha || "unknown").slice(0, 7);
  const taskId = (process.env.TASK_ID || "").trim() || `AUTO-${shortSha}`;
  const runId = `${taskId}-${Date.now().toString(36)}`;

  const issue = await fetchJson(`${GITHUB_API}/repos/${owner}/${repo}/issues/${ISSUE_NUMBER}`, { headers: ghHeaders() });
  const recent = await getLatestComments(owner, repo, issue?.comments || 0, 12);
  // **완료 판정은 더 넓게 본다.** AI 3곳 × 라운드 2개 = 6건이 다른 글
  // 사이에 섞여 들어오므로 12건으로는 이미 끝난 짝을 놓친다.
  const census = await getLatestComments(owner, repo, issue?.comments || 0, ROUND_CENSUS_LIMIT);
  const censusBodies = census.map((c) => String(c?.body || ""));

  const prs = await getAllOpenPrs(owner, repo, 5);
  const prScopeNote = prs.length >= 500 ? "조회 상한 500건 도달" : "전체 조회 완료";
  const prLines = prs.map(
    (p) => `- #${p.number} (${p.head?.ref}): ${String(p.title || "").slice(0, 100)}`,
  );

  const context = [
    `저장소: ${REPO} · 기준 커밋: ${BASE_BRANCH}@${shortSha} · 작업 번호: ${taskId}`,
    `\n### 이슈 #${ISSUE_NUMBER} 본문\n${redact(issue?.body || "").slice(0, 3500)}`,
    `\n### 최근 댓글\n${recent.map((c) => `[@${c.user?.login}] ${redact(c.body || "").slice(0, 600)}`).join("\n---\n") || "(없음)"}`,
    `\n### 열린 PR (총 ${prs.length}건 · ${prScopeNote})\n${prLines.join("\n") || "- 없음"}`,
  ].join("\n");

  const active = PROVIDERS.filter((p) => p.key.trim());
  const keyless = PROVIDERS.filter((p) => !p.key.trim()).map((p) => p.id);
  const skipped = PROVIDERS.filter((p) => !p.key.trim()).map((p) => `- ${p.id}: API 키 미등록`);
  if (active.length === 0) throw new Error("등록된 AI API 키가 없습니다.");

  // ── 완료는 **AI × 라운드** 짝으로 센다 ──
  //
  // 전에는 마지막 댓글 하나만 보고 건너뛰었다. ANTHROPIC이 R2를 남기고
  // GEMINI가 실패한 회차 뒤에는 **회차 전체가 건너뛰어졌고**, GEMINI는 같은
  // 기준 커밋에서 다시 시도되지 않았다. 부분 성공을 완료로 읽은 것이다.
  const done = roundsDone(censusBodies, { baseBranch: BASE_BRANCH, shortSha });
  const verdict = shouldSkipRun({
    eventName: EVENT_NAME,
    activeIds: active.map((p) => p.id),
    done,
  });
  if (verdict.skip) {
    console.log(`[skip] ${verdict.reason}`);
    return;
  }
  console.log(`[info] ${verdict.reason}`);

  let posted = 0;
  const r1Errors = [];
  const r2Errors = [];
  const r1PostedBodies = [];

  for (const p of active) {
    if (done.has(roundKey(p.id, "R1"))) {
      console.log(`[info] ${p.id} R1은 이 기준 커밋에서 이미 남겼습니다 — 다시 부르지 않습니다`);
      continue;
    }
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

  const fresh = await fetchJson(
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${ISSUE_NUMBER}/comments?per_page=100&since=${encodeURIComponent(startedAt)}`,
    { headers: ghHeaders() },
  );
  const fetchedR1 = fresh
    .map((c) => redact(c.body || ""))
    .filter((b) => b.includes("[R1 | AGENT:") && (b.includes(runId) || b.includes(`\`${taskId}\``)));
  // **지난 회차에 올라간 R1도 R2의 재료다.** `fresh`는 1분 이내 댓글만
  // 보므로, R1만 성공하고 R2가 실패한 AI는 다음 회차에 R2를 돌 재료가
  // 없어 영구히 R2를 못 남겼다. 같은 기준 커밋의 R1을 census에서 모은다.
  const stamp = `\`${BASE_BRANCH}@${shortSha}\``;
  const censusR1 = censusBodies.filter(
    (b) => /^\s*\[\s*R1\s*\|\s*AGENT:/.test(b) && b.includes(stamp),
  );
  const r1List = [...new Set([...fetchedR1, ...r1PostedBodies, ...censusR1])];

  if (r1List.length === 0) {
    console.log("[info] R1 댓글이 없어 R2를 건너뜁니다.");
  }

  for (const p of active) {
    if (r1List.length === 0) break;
    if (done.has(roundKey(p.id, "R2"))) {
      console.log(`[info] ${p.id} R2는 이 기준 커밋에서 이미 남겼습니다 — 다시 부르지 않습니다`);
      continue;
    }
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
