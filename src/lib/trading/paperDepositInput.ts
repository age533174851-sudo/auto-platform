// src/lib/trading/paperDepositInput.ts
//
// **모의 충전 금액을 화면에서 읽는 규칙 — 서버와 같은 정본이다.**
//
// `/api/paper/account` 의 deposit 은 금액을 `positionAmountOrNull` 로 읽는다
// (#1036). 그런데 `PaperWallet` 은 본문을 `Number(amount)` 로 만들어 보냈다:
// 입력 `'0x10'` → 본문 `{"amount":16}` → 16 USDT 충전, 초기자본도 같이 오른다.
// 서버 관문은 본문에 이미 평범한 숫자가 있었기 때문에 막지 못했다 — 앞의
// 관문이 뒤의 관문이 볼 증거를 지웠다(#1042 주식 · #1044 COIN-M 와 같은 고장).
//
// 읽는 규칙을 여기서 다시 쓰지 않고 서버와 같은 함수를 부른다.
import { positionAmountOrNull } from '../engine/closeEvidence';

/** 충전할 수 있는 금액이면 그 수, 아니면 null. **모름을 0 으로 접지 않는다** */
export function paperDepositAmountOrNull(raw: unknown): number | null {
  const n = positionAmountOrNull(raw);
  return n != null && n > 0 ? n : null;
}
