// src/lib/engine/closeEvidence.ts
//
// **무엇을 근거로 "닫혔다"고 적을 수 있는가.**
//
// 실제로 있던 고장
// ────────────────
// 청산 감시(`exit-monitor`)의 CLOSE 분기가 이랬다:
//
//     const posRes = await getFuturesPositions(key, secret, testnet);
//     const list = Array.isArray(posRes?.positions) ? posRes.positions : [];
//     const pos = list.find(...);
//     if (!pos) { ok = true; }        // ← "이미 없다 — 목표 달성"
//     ...
//     status: ok ? 'CLOSED' : 'OPEN', closed_at: now
//
// `getFuturesPositions`는 실패하면 `{ success: false, message }`를
// 돌려준다 — **`positions` 칸이 아예 없다.** 그래서 인증 오류·타임아웃·
// 레이트리밋·네트워크 끊김이 전부 `list = []` → `pos = undefined` →
// `ok = true`가 되고, **아무것도 안 닫았는데 장부에 CLOSED로 적힌다.**
//
// 거래소별 문제가 아니다. 바이낸스에서 일시적인 오류가 나도 같다.
// 그리고 이 고장은 조용하다 — 로그에는 "청산 완료"가 남는다.
//
// 그리고 '주문을 냈다'와 '닫혔다'도 다르다
// ────────────────────────────────────────
// reduceOnly 시장가가 **접수**된 것과 포지션이 **없어진** 것은 다른
// 사실이다. 부분 체결로 끝날 수도 있고, 접수 뒤 거절될 수도 있다.
// 접수만 보고 CLOSED로 적으면 남은 수량이 장부에서 사라진다 —
// 보호 주문도 같이 잊힌다.
//
// 그래서 규칙 하나
// ────────────────
// **독립적인 거래소 조회가 성공해서 그 포지션이 없다고 말할 때만
// 닫힌 것이다.** 조회에 실패했으면 '모른다'이고, 모르는 것은 장부에
// 닫힘으로 적지 않는다 — 다음 주기에 다시 확인한다.

export interface PositionRead {
  /** 조회 자체가 성공했는가. **false면 아래 값들은 사실이 아니다** */
  ok: boolean;
  /** 그 심볼의 포지션이 남아 있는가. 조회 실패면 의미 없다 */
  found: boolean;
  /** 남은 수량(절대값). 못 읽으면 null */
  amount?: number | null;
  /**
   * **종목을 읽지 못한 줄 수.** 0이 아니면 "그 종목이 없다"를 증명하지
   * 못한다 — 그 줄이 바로 그 종목일 수 있다. 목록을 아예 못 받았으면
   * `undefined`(세어 본 적이 없다)이고 0이 아니다.
   */
  unreadableRows?: number;
  error?: string | null;
}

export interface CloseOrderResult {
  /** 청산 주문을 실제로 보냈는가 */
  attempted: boolean;
  /** 거래소가 접수했는가. **체결과 다르다** */
  ok: boolean;
  error?: string | null;
}

export type CloseCode =
  /** 조회 성공 · 포지션 없음 — 닫힌 것이 확인됐다 */
  | 'CLOSED_CONFIRMED'
  /** 청산 주문 뒤 조회 성공 · 포지션 없음 */
  | 'CLOSE_VERIFIED'
  /** 조회 성공 · 포지션이 남아 있다 */
  | 'STILL_OPEN'
  /** **조회에 실패했다.** 닫혔는지 모른다 */
  | 'READ_FAILED'
  /** 청산 주문이 거절됐다 */
  | 'ORDER_FAILED'
  /** 주문은 나갔는데 결과를 확인하지 못했다 — 대조가 필요하다 */
  | 'RECONCILE_REQUIRED';

export interface CloseVerdict {
  /** **장부에 CLOSED로 적어도 되는가.** 이 값만 그 판단을 한다 */
  closed: boolean;
  code: CloseCode;
  /** 사람이 거래소와 직접 맞춰 봐야 하는가 */
  needsReconcile: boolean;
  /** 다음 주기에 다시 시도해도 되는가 */
  retry: boolean;
  reason: string;
}

/**
 * 거래소 응답 → 포지션 조회 결과.
 *
 * **`positions`가 배열이 아닌 것을 '없음'으로 읽지 않는다.** 그게 이
 * 파일이 존재하는 이유다.
 */
export function readPositions(
  res: any, symbol: string,
): PositionRead {
  // 어댑터마다 성공 표시가 다르다: `{ok}` 또는 `{success}`.
  // **둘 다 없고 배열도 아니면 실패로 본다** — 모르는 모양을 성공으로
  // 읽으면 이 파일이 막으려는 고장이 그대로 돌아온다.
  const okFlag = res?.ok === true || res?.success === true;
  const list = Array.isArray(res?.positions) ? res.positions : null;
  if (!okFlag || list == null) {
    return {
      // 목록을 못 받았으니 **세어 본 적이 없다.** 0으로 적지 않는다.
      ok: false, found: false, amount: null, unreadableRows: undefined,
      error: String(res?.error || res?.message || '포지션 조회 실패'),
    };
  }

  const want = norm(symbol);
  // **어느 종목을 묻는지 모르면 "닫혔다"고 답할 수 없다.**
  // 실측(2026-12-05): `symbol`이 `''`·`'   '`·`null`·`undefined`·`0`이면
  // 어떤 줄과도 안 맞아 `found: false`가 되고, 정상 목록과 함께
  // `CLOSED_CONFIRMED`가 나왔다. 빈 질문에 대한 "없음"은 증거가 아니다.
  //
  // ★ 타입도 본다 — **아래 줄 판정과 같은 규칙이어야 한다.** 처음 고칠
  //   때 `norm()` 결과만 봤더니 `symbol: 0`이 `'0'`이 되어 관문을
  //   통과했고, 정상 목록과 함께 다시 `CLOSED_CONFIRMED`가 나왔다
  //   (실측). 줄에는 "비어 있지 않은 문자열만 종목"을 걸고 질문에는 안
  //   걸면, 고친 결함이 한 겹 위에 그대로 남는다.
  if (typeof symbol !== 'string' || want === '') {
    return {
      ok: false, found: false, amount: null, unreadableRows: 0,
      error: '어느 종목을 조회해야 하는지 알 수 없습니다 — 빈 종목으로는 닫힘을 증명하지 못합니다',
    };
  }

  let amount: number | null = null;
  let found = false;
  // ★ **종목을 읽지 못한 줄을 세어 둔다.** 아래 관문이 쓰는 값이다.
  let unreadableRows = 0;
  for (const p of list) {
    if (p == null || typeof p !== 'object') { unreadableRows++; continue; }
    const raw = (p as any).symbol ?? (p as any).contract;
    // 종목은 **비어 있지 않은 문자열**일 때만 읽은 것이다. 숫자나 객체가
    // 오면(API 필드형 변경이 이 모양이다) 어느 종목인지 모르는 줄이다.
    if (typeof raw !== 'string' || norm(raw) === '') { unreadableRows++; continue; }
    if (norm(raw) !== want) continue;
    const a = positionAmountOrNull((p as any).amount ?? (p as any).size);
    // **수량을 못 읽은 것을 0으로 보지 않는다.** 줄이 있다는 것 자체가
    // 포지션이 있다는 뜻이다.
    if (a == null) { found = true; amount = null; break; }
    if (Math.abs(a) > 0) { found = true; amount = Math.abs(a); break; }
  }

  // ★ **못 찾았는데 종목 미상 줄이 있으면 "없다"가 아니라 "모른다"다.**
  //
  // 실측(2026-12-05) — 이 관문이 없을 때 나온 답:
  //   { ok: true, positions: [{ amount: 0.5 }] }          → CLOSED_CONFIRMED
  //   { ok: true, positions: [{ symbol: '', amount: .5 }] } → CLOSED_CONFIRMED
  //   { ok: true, positions: [{ symbol: 12345, … }] }     → CLOSED_CONFIRMED
  //   { ok: true, positions: [null] }                     → CLOSED_CONFIRMED
  //   { ok: true, positions: ['BTCUSDT 0.5'] }            → CLOSED_CONFIRMED
  // 전부 `retry: false`였다 — 다음 주기에 다시 보지도 않는다.
  //
  // 이 파일이 맨 위에 적어 둔 규칙이 그것을 금지한다: **조회가 성공해서
  // 그 포지션이 없다고 말할 때만 닫힌 것이다.** 종목을 못 읽은 줄은
  // 그 포지션일 수 있으므로 "없다"를 말한 것이 아니다.
  //
  // 같은 파일이 **수량**은 이미 "있다·모른다"로 옳게 처리했다(위 분기).
  // 종목에만 그 규율이 안 걸려 있었다.
  //
  // `found`가 참이면 이 관문을 통과시킬 필요가 없다 — 이미 닫지 않는다.
  if (!found && unreadableRows > 0) {
    return {
      ok: false, found: false, amount: null, unreadableRows,
      error: `포지션 목록에 종목을 읽지 못한 줄이 ${unreadableRows}개 있습니다`
        + ` — 그 줄이 ${want}일 수 있어 "없다"를 증명하지 못합니다`,
    };
  }
  return { ok: true, found, amount, unreadableRows, error: null };
}

/**
 * 빈 값·boolean·배열을 0으로 접지 않고 부호 있는 십진 수량만 읽는다.
 *
 * **공개한 이유.** `/api/strategies/combined` 이 포지션 수량을
 * `Number(p.amount) || 0` 으로 읽고 있었다 — 못 읽은 줄이 0 이 되어
 * 헤지 상태가 "유지되고 있습니다" 로 나왔다. 같은 판정을 두 벌로
 * 만들지 않도록 이 한 곳을 쓰게 한다.
 */
export function positionAmountOrNull(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
  const value = Number(text);
  // 표현 범위 아래의 양수/음수를 확인된 0으로 바꾸지 않는다.
  if (!Number.isFinite(value) || (value === 0 && /[1-9]/.test(text.split(/[eE]/)[0]))) return null;
  return value;
}

/** `BTC_USDT` · `BTC/USDT` · `btcusdt` 를 한 모양으로 */
function norm(s: any): string {
  return String(s ?? '').toUpperCase().replace(/[_/\-\s]/g, '');
}

/**
 * 이 거래를 장부에 닫힘으로 적어도 되는가.
 *
 * 순서가 곧 의미다:
 *   1. **조회에 실패했으면 끝이다.** 그 뒤 값은 전부 근거가 못 된다
 *   2. 포지션이 없으면 닫힌 것이다 — 독립적인 거래소 증거다
 *   3. 청산 주문을 보냈으면, 보낸 뒤의 조회로 확인한다
 */
export function closeVerdict(i: {
  before: PositionRead;
  order?: CloseOrderResult | null;
  after?: PositionRead | null;
}): CloseVerdict {
  // 1. 청산 전 조회부터 실패했다.
  if (!i.before.ok) {
    return {
      closed: false, code: 'READ_FAILED', needsReconcile: true, retry: true,
      reason: `포지션을 조회하지 못했습니다 (${i.before.error || '사유 없음'}) — `
        + '조회 실패는 "닫혔다"가 아닙니다. 장부를 그대로 두고 다음 주기에 다시 확인합니다',
    };
  }

  // 2. 조회는 됐고 포지션이 없다. **이것이 닫힘의 증거다.**
  if (!i.before.found) {
    return {
      closed: true, code: 'CLOSED_CONFIRMED', needsReconcile: false, retry: false,
      reason: '거래소 조회에서 이 포지션이 없습니다 — 이미 닫혀 있습니다',
    };
  }

  // 3. 포지션은 있는데 청산 주문을 안 보냈다.
  const order = i.order ?? null;
  if (!order || !order.attempted) {
    return {
      closed: false, code: 'STILL_OPEN', needsReconcile: false, retry: true,
      reason: `포지션이 남아 있습니다${i.before.amount != null ? ` (${i.before.amount})` : ''} — 청산 주문을 보내지 않았습니다`,
    };
  }

  // 4. 주문이 거절됐다.
  if (!order.ok) {
    return {
      closed: false, code: 'ORDER_FAILED', needsReconcile: false, retry: true,
      reason: `청산 주문이 거절됐습니다: ${order.error || '사유 없음'}`,
    };
  }

  // 5. 주문은 접수됐다. **접수는 체결이 아니다** — 확인해야 한다.
  const after = i.after ?? null;
  if (!after || !after.ok) {
    return {
      closed: false, code: 'RECONCILE_REQUIRED', needsReconcile: true, retry: true,
      reason: '청산 주문은 접수됐지만 그 뒤 포지션을 확인하지 못했습니다 — '
        + '접수는 체결이 아니므로 닫힘으로 적지 않습니다. 거래소와 대조가 필요합니다',
    };
  }
  if (after.found) {
    return {
      closed: false, code: 'STILL_OPEN', needsReconcile: false, retry: true,
      reason: `청산 주문 뒤에도 포지션이 남아 있습니다${after.amount != null ? ` (${after.amount})` : ''} — `
        + '부분 체결일 수 있습니다. 다음 주기에 남은 수량을 다시 닫습니다',
    };
  }
  return {
    closed: true, code: 'CLOSE_VERIFIED', needsReconcile: false, retry: false,
    reason: '청산 주문 뒤 조회에서 포지션이 사라졌습니다 — 닫힘을 확인했습니다',
  };
}

/**
 * 장부의 `exit_reason`에 남길 한 줄.
 *
 * **닫지 못한 이유가 장부에 남아야 한다.** 로그에만 있으면 아무도 안
 * 보고, 다음 사람은 "왜 아직 OPEN이지"를 처음부터 다시 조사한다.
 */
export function exitReasonLine(base: any, v: CloseVerdict): string {
  const head = String(base ?? '').trim();
  if (v.closed) return head.slice(0, 300);
  const tag = v.needsReconcile ? 'RECONCILE_REQUIRED' : v.code;
  return `${head}${head ? ' — ' : ''}[${tag}] ${v.reason}`.slice(0, 300);
}
