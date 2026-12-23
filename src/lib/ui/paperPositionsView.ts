// src/lib/ui/paperPositionsView.ts
//
// 터미널 「포지션」 탭(모의)에 **무엇을 그릴지** 정한다.
//
// 무엇이 있었나
// ─────────────
// `usePaperAccount`(PaperWallet.tsx)는 갱신이 실패하면 `err`를 채우고
// 방금까지 보던 포지션 목록은 **남겨 둔다** — 지우면 "포지션 없음"과
// 구별되지 않는다(`refreshState.ts`와 같은 이유). 그런데 `BottomDock`은
// `err`를 **목록이 비었을 때만** 그렸다. 한 번이라도 포지션을 읽은 뒤
// 조회가 실패하면 낡은 목록이 아무 표시 없이 「지금의 포지션」으로 남았다.
// 이미 닫힌 포지션이 열린 것처럼 보인다.
//
// 낡은 값을 남기는 것은 맞다. **낡았다고 적지 않는 것**이 틀렸다.

export const PAPER_POSITIONS_EMPTY_TEXT = '열린 모의 포지션이 없습니다';

export type PaperPositionsView<P> =
  | { kind: 'EMPTY'; text: string }
  | { kind: 'LIST'; positions: readonly P[]; staleNotice: string | null };

export function paperPositionsView<P>(positions: readonly P[], err: string): PaperPositionsView<P> {
  // 비었고 실패했으면 「없음」이 아니라 실패를 적는다 — 못 읽은 것이다.
  if (positions.length === 0) {
    return { kind: 'EMPTY', text: err || PAPER_POSITIONS_EMPTY_TEXT };
  }
  return {
    kind: 'LIST', positions,
    staleNotice: err ? `${err} — 아래는 마지막으로 읽은 포지션입니다` : null,
  };
}
