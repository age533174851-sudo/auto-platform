// scripts/lib/council-rounds.mjs
//
// **부분 성공을 완료로 읽지 않는다.**
//
// 실제로 이렇게 틀렸다
// ────────────────────
// `ai-issue-council.mjs`의 예약 실행은 **마지막 댓글 하나만** 보고
// 회차를 건너뛰었다:
//
//     if (EVENT_NAME === "schedule" && last
//         && last.body.includes("[R2 | AGENT:")
//         && last.body.includes(`${BASE_BRANCH}@${shortSha}`)) return;
//
// ANTHROPIC이 R2를 남기고 GEMINI가 실패한 회차를 생각해 보자. 마지막
// 댓글은 현재 기준 커밋의 `[R2 | AGENT: ANTHROPIC]`이다. 그래서 다음
// 회차는 **회차 전체를 건너뛴다.** GEMINI는 같은 커밋에서 다시 시도되지
// 않는다 — 새 커밋이 올라오기 전까지 영구히.
//
// 즉 "AI 셋이 2라운드로 교차 검증한다"는 약속이 **한 AI의 성공으로
// 충족된 것처럼** 읽혔다. 이 저장소가 가장 경계하는 모양이다.
//
// 그래서 완료를 **AI × 라운드** 짝으로 센다. 건너뛰는 것은 활성 AI
// 전부가 R1과 R2를 **둘 다** 남긴 뒤뿐이다.
//
// 무엇을 하지 않는가
// ──────────────────
// 모델 ID·API 키·프롬프트는 건드리지 않는다. 여기서 하는 일은 **무엇이
// 아직 안 끝났는지 세는 것**뿐이다. 세지 못한 것은 "끝났다"로 적지 않는다.

/** 이 협의가 요구하는 라운드. 순서가 의미를 가진다 (R1 → R2). */
export const ROUNDS = ["R1", "R2"];

/** `GEMINI` + `R1` → `"GEMINI:R1"`. 짝을 문자열 하나로 다룬다. */
export function roundKey(providerId, round) {
  return `${String(providerId ?? "").trim().toUpperCase()}:${String(round ?? "").trim().toUpperCase()}`;
}

/**
 * 댓글 본문들에서 **이 기준 커밋에 대해 이미 올라간** (AI, 라운드) 짝을 센다.
 *
 * 머리글 모양은 `[R1 | AGENT: GEMINI]`이고, 같은 본문에 기준 커밋이
 * `` `main@abc1234` ``으로 적혀 있어야 센다. **기준 커밋이 다르면 세지
 * 않는다** — 옛 커밋의 완료를 지금의 완료로 읽으면 같은 고장이 된다.
 *
 * @param {string[]} bodies 댓글 본문 목록
 * @param {{baseBranch: string, shortSha: string}} at 기준 커밋
 * @returns {Set<string>} `"GEMINI:R1"` 꼴의 짝
 */
export function roundsDone(bodies, at) {
  const baseBranch = String(at?.baseBranch ?? "").trim();
  const shortSha = String(at?.shortSha ?? "").trim();
  const done = new Set();
  if (!baseBranch || !shortSha) return done;      // 기준을 모르면 아무것도 완료가 아니다
  const stamp = `\`${baseBranch}@${shortSha}\``;

  for (const raw of Array.isArray(bodies) ? bodies : []) {
    const body = String(raw ?? "");
    if (!body.includes(stamp)) continue;
    const m = /^\s*\[\s*(R[12])\s*\|\s*AGENT:\s*([A-Za-z0-9_-]+)\s*\]/.exec(body);
    if (!m) continue;
    done.add(roundKey(m[2], m[1]));
  }
  return done;
}

/**
 * 아직 안 끝난 (AI, 라운드) 짝. 라운드 순서를 지킨다.
 *
 * @param {string[]} activeIds 키가 등록돼 실제로 부를 수 있는 AI id
 * @param {Set<string>} done   `roundsDone()` 결과
 * @returns {{id: string, round: string}[]}
 */
export function missingRounds(activeIds, done) {
  const ids = (Array.isArray(activeIds) ? activeIds : [])
    .map((x) => String(x ?? "").trim().toUpperCase())
    .filter(Boolean);
  const have = done instanceof Set ? done : new Set();
  const out = [];
  for (const round of ROUNDS) {
    for (const id of ids) {
      if (!have.has(roundKey(id, round))) out.push({ id, round });
    }
  }
  return out;
}

/**
 * 이번 예약 실행을 건너뛰어도 되는가.
 *
 * **활성 AI 전부가 R1·R2를 둘 다 남긴 뒤에만** 건너뛴다. 하나라도
 * 남아 있으면 돈다 — 그 하나가 지난 회차에 실패한 AI다.
 *
 * `schedule`이 아닌 실행(수동·이슈·코멘트)은 사람이 지금 돌리라고 한
 * 것이므로 건너뛰지 않는다.
 *
 * @param {{eventName?: string, activeIds?: string[], done?: Set<string>}} i
 * @returns {{skip: boolean, reason: string, missing: {id:string,round:string}[]}}
 */
export function shouldSkipRun(i) {
  const eventName = String(i?.eventName ?? "").trim();
  const missing = missingRounds(i?.activeIds, i?.done);

  if (eventName !== "schedule") {
    return { skip: false, reason: `${eventName || "unknown"} 실행 — 건너뛰지 않습니다`, missing };
  }
  if (!Array.isArray(i?.activeIds) || i.activeIds.length === 0) {
    // 부를 수 있는 AI가 없는 것은 "완료"가 아니다. 호출부가 판단하게 둔다.
    return { skip: false, reason: "활성 AI가 없습니다 — 건너뛰기로 가리지 않습니다", missing };
  }
  if (missing.length === 0) {
    return { skip: true, reason: "이 기준 커밋에서 활성 AI 전부가 R1·R2를 남겼습니다", missing };
  }
  const list = missing.map((m) => `${m.id} ${m.round}`).join(", ");
  return { skip: false, reason: `아직 남은 것: ${list}`, missing };
}
