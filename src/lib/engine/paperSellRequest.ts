// src/lib/engine/paperSellRequest.ts
//
// **얼마를 팔라는 것인지 읽는 한 곳.**
//
// 비율과 수량 중 **정확히 하나**여야 한다. 둘 다 오는데 하나를 골라 주면
// 사용자가 누른 적 없는 수량이 나간다. 둘 다 없으면 무엇을 팔라는지 모른다.
// 둘 다 거부다 — 추측하지 않는다.
//
// **수로 읽는 일은 정본 하나로 한다.**
// ────────────────────────────────────
// 예전에는 `Number(body.percent)` · `Number(body.quantity)` 였다. `Number()` 는
// 수가 아닌 것도 수로 만든다 — 그래서 사용자가 적은 적 없는 양이 팔렸다
// (main ee08802a 에서 이 함수와 `sellPlan.sellGate` 를 실제로 돌려 잰 값):
//
//   { percent: '0b1100100' }  → 비율 100 → **전량 매도**
//   { percent: '0o144' }      → 비율 100 → **전량 매도**
//   { percent: [100] }        → 비율 100 → **전량 매도** (배열이 수가 됐다)
//   { percent: '0x32' }       → 비율 50
//   { quantity: '0x10' }      → 16개 (16진수 글자가 수가 됐다)
//   { quantity: [50] }        → 50개
//
// 수량 칸은 `inputMode="decimal"` 이지만 그것은 자판 힌트일 뿐이어서 붙여넣기를
// 막지 않는다. 그래서 화면에서 수량 칸에 `0x10` 을 넣으면 `sellGate` 가
// `ready: true` 를 주고 16개가 팔렸다 — 서버 경로와 화면 경로가 **같은 이 함수**를
// 쓰기 때문에 한 곳을 고치면 둘 다 막힌다.
//
// `1e2` 는 그대로 100 으로 읽는다. 정본이 지수 표기를 받고, 사람이 수량 칸에
// 적을 수 있는 꼴이다 — 이 회차에서 바뀌지 않았다.
import { positionAmountOrNull } from './closeEvidence';

export type SellAmount =
  | { ok: true; percent: number | null; quantity: number | null }
  | { ok: false; code: 'AMBIGUOUS' | 'BAD_PERCENT' | 'BAD_QUANTITY'; reason: string };

const present = (v: any): boolean => v != null && v !== '' && typeof v !== 'boolean';

export function sellAmountOf(body: any): SellAmount {
  const hasPct = present(body?.percent);
  const hasQty = present(body?.quantity);

  // 둘 다이거나 둘 다 아니면 거부. `===`로 한 번에 본다.
  if (hasPct === hasQty) {
    return { ok: false, code: 'AMBIGUOUS', reason: '비율과 수량 중 하나만 보내세요' };
  }

  if (hasPct) {
    // 못 읽은 것과 범위를 벗어난 것을 **다르게 적는다.** `0x32` 를 두고
    // "0보다 크고 100 이하여야 합니다" 라고 말하면 사유가 거짓이다.
    const p = positionAmountOrNull(body.percent);
    if (p == null) {
      return { ok: false, code: 'BAD_PERCENT', reason: '비율을 수로 읽지 못했습니다' };
    }
    if (p <= 0 || p > 100) {
      return { ok: false, code: 'BAD_PERCENT', reason: '비율은 0보다 크고 100 이하여야 합니다' };
    }
    return { ok: true, percent: p, quantity: null };
  }

  const q = positionAmountOrNull(body.quantity);
  if (q == null) {
    return { ok: false, code: 'BAD_QUANTITY', reason: '수량을 수로 읽지 못했습니다' };
  }
  if (q <= 0) {
    return { ok: false, code: 'BAD_QUANTITY', reason: '수량은 0보다 커야 합니다' };
  }
  return { ok: true, percent: null, quantity: q };
}

export function sellAmountFailed(a: SellAmount): a is Extract<SellAmount, { ok: false }> {
  return a.ok === false;
}
