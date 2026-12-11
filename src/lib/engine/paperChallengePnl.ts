// src/lib/engine/paperChallengePnl.ts
//
// **챌린지 한 줄이 「거래로 번 돈」을 적으려면 무엇을 읽어야 하는가.**
//
// 챌린지 카드의 수익률은 오래 `((balance − initial_equity) / initial_equity)`
// 였다. `balance`는 **현금**이고 총자산이 아니다. 그래서 거래로 번 돈이 0인
// 경우에도 숫자가 나왔다 (기준 main `42e1ee90` 실측):
//
//   포지션을 열어 증거금 3,000이 묶였다  →  **−30%**   (잃은 것이 없다)
//   51,258.32를 충전했다                →  **+512.58%** (번 것이 없다)
//
// 뒤의 수치가 이슈 #592의 제목에 적힌 그 숫자다.
//
// 판정은 여기서 짓지 않는다 — 모의 장부 쪽이 쓰는 정본 둘을 그대로 쓴다.
// `paperEquityOf`가 현금·증거금·평가손익을 합쳐 총자산을 내고(포지션 하나라도
// 평가손익을 모르면 **전체를 null로** 돌린다), `paperReturnVerdict`가 입출금이
// 섞였는지 보고 수익률을 적어도 되는지 정한다. 이 파일은 **읽어 오는 일만** 한다.
//
// 이 모듈이 두 라우트(`/api/paper/challenge`, `/api/paper/challenge/[id]`)에
// 같이 쓰인다. 같은 판단이 두 곳에 있으면 언젠가 갈린다.
import { paperEquityOf } from '../portfolio/paperAccount';

/** `challengeView`의 세 번째 인자에 그대로 넣는 몫 */
export interface ChallengePnlPieces {
  realizedPnl: number | string | null | undefined;
  unrealizedPnl: number | string | null | undefined;
  totalEquity: number | string | null | undefined;
}

/** 챌린지가 쓰는 계좌 줄에서 읽는 칸. `*`를 쓰지 않는다 — 읽는 것을 적어 둔다 */
export const CHALLENGE_ACCOUNT_COLS =
  'id, balance, initial_balance, total_pnl, started_at';

/** 평가손익을 내려면 필요한 포지션 칸 */
export const CHALLENGE_POSITION_COLS =
  'id, paper_account_id, symbol, side, fill_price, quantity, notional, leverage, margin';

/**
 * 계좌 줄 + 그 계좌의 열린 포지션 → 「거래로 번 돈」을 낼 몫.
 *
 * **현재가를 받지 않는다.** 그래서 열린 포지션이 있으면 평가손익이 `null`이
 * 되고, 정본이 수익률 대신 「계산 불가」를 돌려준다. 짐작한 가격으로 수익률을
 * 적는 것보다 **모른다고 적는 것**이 맞다 — 그 반대가 이 결함의 원인이었다.
 */
export function challengePnlOf(
  account: any,
  positions: any[] | null | undefined,
): ChallengePnlPieces | undefined {
  // 계좌 줄을 못 읽었으면 몫을 만들지 않는다. `undefined`를 받은
  // `challengeView`는 수익률을 적지 않고 이유를 적는다.
  if (account == null || typeof account !== 'object') return undefined;
  const rows = Array.isArray(positions) ? positions : [];
  const eq = paperEquityOf({
    account: account as any,
    // `paperEquityOf`는 평가손익이 `null`인 포지션이 하나라도 있으면
    // 합계를 `null`로 돌린다 — 현재가를 안 받았으므로 열린 포지션이 있으면
    // 그 경로를 탄다.
    positions: rows.map((p: any) => ({ ...p, unrealizedPnl: null })) as any,
  });
  return {
    // 실현손익은 계좌 줄의 누적값이다. SQL이 `total_pnl = total_pnl + 실현`으로
    // 더하므로 **충전에 면역**이고 수수료가 이미 빠져 있다. 다시 빼지 않는다.
    realizedPnl: account?.total_pnl,
    unrealizedPnl: eq.unrealizedPnl,
    totalEquity: eq.totalEquity,
  };
}
