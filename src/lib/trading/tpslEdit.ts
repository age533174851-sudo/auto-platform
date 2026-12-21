// src/lib/trading/tpslEdit.ts
//
// **열린 모의 포지션의 손절·익절 수정 — 입력을 어떻게 읽는가.**
//
// 실제로 나던 일
// ──────────────
// 모의 포지션 카드(`terminal/BottomDock.tsx`)는 칸 값을 `Number(slIn)`으로
// 바꿔 그대로 보냈다. `65,000`처럼 쉼표를 넣으면 NaN이 되고,
// **`JSON.stringify`는 NaN을 null로 적는다.** `/api/paper/modify`에서
// null은 '지우기'다 — 걸려 있던 손절이 사라지고 화면에는 "저장했습니다"가
// 떴다. 손절을 옮기려던 사람이 손절 없는 포지션을 들고 있게 된다.
//
// 서버 쪽도 같은 종류의 구멍이 있었다: 0·음수·문자는 조용히 '그대로'로
// 읽혀서, 같이 온 다른 칸만 저장되고 "저장했습니다"가 나갔다.
//
// 규칙 — 화면과 서버가 같은 파일을 쓴다
// ─────────────────────────────────────
//   · 값이 없다(화면의 빈 칸 / 본문에 키 없음)  → 그대로 둔다
//   · 본문의 null·''                           → 지운다 (서버만. 화면은 만들지 않는다)
//   · 양의 유한수                               → 그 값으로
//   · **그 밖의 모든 것**                       → **거부한다.** 무시하지 않는다

import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

/** 화면 입력 한 칸 → 본문에 실을 값 */
type ClientField =
  | { kind: 'KEEP' }
  | { kind: 'SET'; price: number }
  | { kind: 'INVALID'; raw: string };

function clientFieldOf(raw: string | null | undefined): ClientField {
  const s = String(raw ?? '').trim();
  if (s === '') return { kind: 'KEEP' };
  // Validate before JSON erases the original spelling. The server cannot
  // reject '0x10' once the client has converted it to the ordinary number 16.
  const n = tpslPriceOrNull(s);
  if (n !== null) return { kind: 'SET', price: n };
  return { kind: 'INVALID', raw: s };
}

export interface TpslEditBody {
  positionId: string;
  stopLoss?: number;
  takeProfit?: number;
}

/**
 * 한 모양으로 둔다 — 이 저장소의 tsc 설정(strict 꺼짐)은 `ok: true/false`
 * 리터럴로 합집합을 좁히지 못한다. `ok`가 false면 `body`는 null이다.
 */
export interface TpslEditBodyResult {
  ok: boolean;
  body: TpslEditBody | null;
  /** 보내지 않은 이유. 보냈으면 빈 문자열 */
  message: string;
}

/**
 * 화면의 두 칸에서 `/api/paper/modify` 본문을 만든다.
 *
 * **한 칸이라도 못 읽으면 아무것도 보내지 않는다.** 익절만 저장하고
 * "저장했습니다"를 띄우면 사용자는 손절도 걸렸다고 읽는다.
 */
export function tpslEditBody(
  positionId: string, slRaw: string | null | undefined, tpRaw: string | null | undefined,
): TpslEditBodyResult {
  const sl = clientFieldOf(slRaw);
  const tp = clientFieldOf(tpRaw);
  for (const [label, f] of [['손절', sl], ['익절', tp]] as const) {
    if (f.kind === 'INVALID') {
      return {
        ok: false, body: null,
        message: `${label} 값 "${f.raw}"을 가격으로 읽지 못했습니다 — 저장하지 않았습니다 `
          + '(0보다 큰 숫자만, 쉼표 없이)',
      };
    }
  }
  if (sl.kind === 'KEEP' && tp.kind === 'KEEP') {
    return { ok: false, body: null, message: '손절 또는 익절 값을 입력하세요' };
  }
  const body: TpslEditBody = { positionId };
  if (sl.kind === 'SET') body.stopLoss = sl.price;
  if (tp.kind === 'SET') body.takeProfit = tp.price;
  return { ok: true, body, message: '' };
}

/** 서버가 본문의 한 칸을 읽은 결과 */
export type TpslEditValue =
  | { kind: 'KEEP' }
  | { kind: 'CLEAR' }
  | { kind: 'SET'; price: number }
  | { kind: 'INVALID' };

/**
 * `/api/paper/modify` 본문의 `stopLoss`·`takeProfit` 한 칸을 읽는다.
 *
 * 키가 없으면 그대로, null·''이면 지우기다 — **둘은 다르다.**
 * 그 밖에 양의 유한수가 아닌 것은 `INVALID`이고, 라우트는 400으로 거절한다.
 */
export function readTpslEditValue(v: unknown): TpslEditValue {
  if (v === undefined) return { kind: 'KEEP' };
  if (v === null || v === '') return { kind: 'CLEAR' };
  // `Number(true) === 1` · `Number([]) === 0` — 숫자·문자 말고는 받지 않는다.
  if (typeof v !== 'number' && typeof v !== 'string') return { kind: 'INVALID' };
  // 수로 읽는 일은 **아래 `tpslPriceOrNull` 한 곳**이 한다. 이 자리에
  // `Number(v)` 를 따로 쓰고 있었고, 그래서 아래 함수와 같은 규칙이라고
  // 적어 둔 것이 실제로는 두 벌이었다.
  const price = tpslPriceOrNull(v);
  return price !== null ? { kind: 'SET', price } : { kind: 'INVALID' };
}

// ══════════════ 방향을 무엇에 대고 보는가 ══════════════
//
// `/api/paper/modify`는 "롱 손절이 기준가 위면 걸자마자 발동한다"를 막는다.
// 그 기준가는 **지금 시세**가 정본이고, 시세를 못 읽으면 진입가로라도 본다 —
// 아무 검사 없이 통과시키면 조회가 실패한 순간에만 즉시 발동값이 걸리는
// 길이 생긴다.
//
// 그런데 **진입가 칸도 못 읽을 수 있다.** `paper_positions.entry_price`는
// `NUMERIC NOT NULL`이지만 `CHECK`가 없어 **스키마가 0을 허용한다**(010).
// 라우트는 그 자리를 `Number(pos.entry_price) || null`로 읽었고, 그래서
// `0`·`null`·`''`·`'abc'`에서 **기준가가 없어 검사가 아예 돌지 않는데**
// 응답은 "진입가 기준으로만 확인했습니다"라고 적었다. 확인하지 않은 것을
// 확인했다고 적는 것이 이 저장소에서 가장 비싼 종류의 거짓이다.
//
// `Number(true)`는 1이다. 참/거짓이 진입가 칸에 오면 **기준가 1**이 되어,
// 지어낸 값에 방향을 대고 판정한다. 그래서 위 `readTpslEditValue`가
// 본문 칸에 쓰는 것과 **같은 규칙**을 여기서도 쓴다 — 규칙이 칸마다 다르면
// 언젠가 갈린다.

/**
 * 가격 칸 하나. **양의 유한수만.** 참/거짓·빈칸·문자는 `null`.
 *
 * 수로 읽는 규칙은 `positionAmountOrNull` **정본 하나**를 쓴다. 예전에는
 * 이 자리가 `Number(v)` 였고, `Number` 는 진법 표기를 수로 돌려준다.
 * 그래서 같은 「가격」질문에 이 파일과 `barPrice`(`trading/candleSeries.ts`)
 * 가 다르게 답했다 — main 9568d19a 에서 `/api/paper/modify` 를 직접 돌려
 * 잰 값 (LONG · 진입가 100):
 *
 *   `stopLoss: '16'`      → 200 · 저장된 stop_loss 16   ← 사용자가 적은 값
 *   `stopLoss: '0x10'`    → 200 · 저장된 stop_loss 16   ← 적지 않은 값이 손절가가 된다
 *   `stopLoss: '0b10000'` → 200 · 저장된 stop_loss 16
 *   `stopLoss: '0o20'`    → 200 · 저장된 stop_loss 16
 *   (같은 `'0x10'` 을 `barPrice` 는 `null` 로 거부한다)
 *
 * 정상 입력은 그대로다 — `16` · `'16'` · `'16.5'` · `'1.6e1'` · `' 16 '`.
 * 0 과 음수도 그대로 거절한다: 가격이 아니라 못 읽은 것이다.
 */
export function tpslPriceOrNull(v: unknown): number | null {
  const n = positionAmountOrNull(v);
  return n !== null && n > 0 ? n : null;
}

export type TpslReference =
  /** 지금 시세로 본다 — 발동 감시기와 같은 값이다 */
  | { kind: 'MARK'; price: number }
  /** 시세를 못 읽어 진입가로 본다. **느슨한 검사다** */
  | { kind: 'ENTRY'; price: number }
  /** 기준가가 없다 — **검사할 수 없다** */
  | { kind: 'NONE' };

/**
 * 방향 검사의 기준가를 고른다. **값을 지어내지 않는다.**
 *
 * 둘 다 못 읽으면 `NONE`이고, 그때 라우트는 **저장하지 않는다** —
 * 검사하지 못한 것을 "확인했습니다"로 적는 길을 막는다.
 */
export function tpslReference(mark: unknown, entryPrice: unknown): TpslReference {
  const m = tpslPriceOrNull(mark);
  if (m !== null) return { kind: 'MARK', price: m };
  const e = tpslPriceOrNull(entryPrice);
  if (e !== null) return { kind: 'ENTRY', price: e };
  return { kind: 'NONE' };
}

/** 화면에 그대로 적는 한 줄. 기준가가 없으면 **왜 저장하지 않았는지** */
export function tpslReferenceMessage(ref: TpslReference): string {
  if (ref.kind === 'MARK') return '저장했습니다';
  if (ref.kind === 'ENTRY') {
    return '저장했습니다 — 시세를 못 읽어 진입가 기준으로만 확인했습니다';
  }
  return '시세도 진입가도 읽지 못해 손절·익절을 바꾸지 않았습니다 — '
       + '걸자마자 발동하는 값인지 확인할 수 없었습니다';
}
