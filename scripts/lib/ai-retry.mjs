// scripts/lib/ai-retry.mjs
//
// **일시 장애를 영구 실패로 적지 않는다 — 그리고 그 반대도 하지 않는다.**
//
// 무엇이 모자랐나
// ───────────────
// `ai-issue-council.mjs`의 Gemini 호출은 일시 혼잡(`HTTP 503` 등)에
// **고정 2초 · 1회**만 재시도했다. 그리고 **타임아웃은 재시도 대상이
// 아니었다**:
//
//   · `fetchJson`은 `AbortSignal.timeout(...)`을 쓴다. 시간이 넘으면
//     `TimeoutError`가 던져지는데, 그 이름은 `HTTP 503`을 찾는 문자열
//     검사에 걸리지 않는다. 그래서 **타임아웃 한 번이 그 AI의 그 라운드를
//     통째로 실패로 만들었다.**
//   · 재시도가 1회·고정 간격이면 혼잡이 몇 초 넘게 이어질 때 그대로 끝난다.
//
// 그래서 **지수 백오프**로 여러 번 시도하고, **타임아웃도 일시 장애로**
// 센다. `sleep`을 주입받아 시험에서 실제로 기다리지 않는다.
//
// 무엇을 재시도하지 않는가
// ────────────────────────
// `HTTP 400`·`401`·`403`·`404` 같은 영구 오류는 재시도하지 않는다. 몇 번
// 더 불러도 같은 답이 오고, 재시도는 **원인을 가린다.** `404`는 호출부가
// 모델 교체로 따로 다룬다.
//
// `429`·`502`·`504`는 기존 호출부가 이미 일시 장애로 다루고 있었다. 그
// 판단을 좁히지 않는다 — 좁히면 지금 되던 우회가 죽는다.

/** 기본 간격. 환경변수로 덮을 수 있게 호출부에서 넘긴다. */
export const DEFAULT_BASE_MS = 2000;
/** 기본 시도 횟수 (첫 호출 + 재시도). */
export const DEFAULT_ATTEMPTS = 3;

/**
 * 이 오류가 **다시 걸어 볼 만한** 것인가.
 *
 * 타임아웃은 이름으로 본다 — `AbortSignal.timeout()`은 `TimeoutError`를,
 * 중단은 `AbortError`를 던지고, 둘 다 메시지에 HTTP 코드가 없다.
 */
export function isTransientError(err) {
  const name = String(err?.name ?? "");
  const msg = String(err?.message ?? "");
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (/\b(?:timed?\s?out|timeout|aborted)\b/i.test(msg)) return true;
  if (/\bETIMEDOUT\b|\bECONNRESET\b|socket hang up/i.test(msg)) return true;
  return /HTTP (?:429|502|503|504)\b/.test(msg);
}

/**
 * 지수 백오프 간격. `attempts`번 시도하면 기다리는 횟수는 `attempts - 1`이다.
 *
 * base=2000, attempts=3 → `[2000, 4000]`
 */
export function backoffDelays(attempts = DEFAULT_ATTEMPTS, baseMs = DEFAULT_BASE_MS) {
  const n = Math.max(1, Math.floor(Number(attempts) || 1));
  const base = Math.max(0, Math.floor(Number(baseMs) || 0));
  const out = [];
  for (let i = 0; i < n - 1; i += 1) out.push(base * 2 ** i);
  return out;
}

/**
 * 일시 장애면 지수 백오프로 다시 부른다.
 *
 * **영구 오류는 첫 번에 그대로 던진다.** 마지막 시도까지 실패하면 **마지막
 * 오류를 그대로** 던진다 — 재시도가 원인을 삼키지 않는다.
 *
 * @param {() => Promise<any>} fn 부를 것
 * @param {object} [o]
 * @param {number} [o.attempts]   첫 호출을 포함한 시도 횟수
 * @param {number} [o.baseMs]     첫 대기 간격
 * @param {(ms:number)=>Promise<void>} [o.sleep] 기다리는 방법 (시험에서 주입)
 * @param {(i:{attempt:number,delayMs:number,error:Error})=>void} [o.onRetry]
 * @param {(e:Error)=>boolean} [o.isRetryable]
 */
export async function withRetry(fn, o = {}) {
  const attempts = Math.max(1, Math.floor(Number(o.attempts ?? DEFAULT_ATTEMPTS) || 1));
  const delays = backoffDelays(attempts, o.baseMs ?? DEFAULT_BASE_MS);
  const nap = typeof o.sleep === "function"
    ? o.sleep
    : (ms) => new Promise((r) => setTimeout(r, ms));
  const retryable = typeof o.isRetryable === "function" ? o.isRetryable : isTransientError;

  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (e) {
      lastErr = e;
      if (!retryable(e)) throw e;               // 영구 오류 — 가리지 않는다
      if (attempt === attempts) throw e;        // 더 시도할 것이 없다
      const delayMs = delays[attempt - 1] ?? 0;
      if (typeof o.onRetry === "function") o.onRetry({ attempt, delayMs, error: e });
      await nap(delayMs);
    }
  }
  throw lastErr;                                 // 닿지 않는다 — 위에서 전부 던진다
}
