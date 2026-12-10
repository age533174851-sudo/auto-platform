// src/lib/portfolio/paperClosedWindow.ts
//
// **창을 전체로 적지 않는다.**
//
// `/api/paper/positions`는 청산 포지션을 `.limit(20)`으로 읽는다. 그 20행을
// `paperClosedSummary`에 넣으면 `closedCount` · `winRate` · `totalPnl`이
// 나오는데, **이름은 전체처럼 읽히고 값은 최근 20건 창의 것**이다.
//
// 실행으로 확인한 모습 — 청산 50건(30승 +100 · 20패 −50)이고 최근 20건이
// 전부 패배인 장부에 실제 라우트를 돌렸다:
//
//     account.totalPnl  = +2000     ← 같은 응답
//     stats.totalPnl    = −1000     ← 같은 응답
//     stats.closedCount =    20     (실제 50)
//     stats.winRate     =     0 %   (실제 60 %)
//
// 한 응답이 전체 실현손익을 **+2000과 −1000으로 동시에** 적었다. 어느 칸을
// 읽었는지에 따라 화면은 반대 부호의 성과를 그린다. 지금은 `stats`를 읽는
// 화면이 없어서 눈에 안 보이지만, 승률 한 줄을 그리려는 다음 사람이 가장
// 먼저 집는 칸이 저 셋이다.
//
// 그래서 **창의 값과 전체의 값을 이름으로 가른다.** 창이 상한에 닿았으면
// 전체는 이 조회로 알 수 없고, 모르는 것은 `null`이다 — 0도, 창의 값도
// 아니다. 전체 실현손익이 필요한 화면은 같은 응답의 `account.totalPnl`을
// 읽는다 (계좌 행이 그 정본이다).
//
// 줄별 판정은 여기서 다시 쓰지 않는다 — `paperClosedSummary` 한 곳이고,
// 이 파일은 **그 요약에 「전체인가」만 덧붙인다.**
import { paperClosedSummary, type PaperClosedSummary } from './stats';

/**
 * 최근 청산 조회 창의 상한.
 *
 * **조회(`.limit`)와 창 판정이 같은 수를 쓴다.** 두 자리에 숫자를 따로
 * 적으면 한쪽만 바뀌는 날 창이 전체로 둔갑한다 — 그 실패 지점을 없앤다.
 */
export const PAPER_CLOSED_WINDOW = 20;

export interface PaperClosedWindowStats {
  /** 창에 들어온 청산 줄 수. **전체 청산 횟수가 아니다** */
  windowCount: number;
  /** 손익을 못 읽은 줄 수. 0이 아니면 창 합계·창 승률도 null이다 */
  unknownPnlCount: number;
  /** 창 안의 승률(%). 못 읽은 줄이 있거나 창이 비면 null */
  windowWinRate: number | null;
  /** 창 안의 실현손익 합계. 못 읽은 줄이 있으면 null */
  windowPnl: number | null;
  /** 전체 청산 횟수. 창이 잘렸으면 **null — 창의 줄 수가 아니다** */
  closedCount: number | null;
  /** 전체 승률(%). 창이 잘렸으면 null */
  winRate: number | null;
  /** 전체 실현손익. 창이 잘렸으면 null */
  totalPnl: number | null;
  /** 전체값을 적지 못한 이유. null이면 **창이 전체였다** */
  truncatedReason: string | null;
}

/** 전체값을 못 적을 때 어디를 읽어야 하는지 같이 적는다 */
const WHERE_TOTAL_IS = ' — 전체 실현손익은 같은 응답의 `account.totalPnl`입니다';

/**
 * 창(`limit`)으로 받은 청산 목록을 **창의 값과 전체의 값으로 나눠** 적는다.
 *
 * 받은 줄 수가 상한보다 적으면 그 조회가 전체를 본 것이므로 전체값을 적고,
 * 상한에 닿았으면 더 있을 수 있으니 전체는 `null`이다. 상한 자체를 못 읽으면
 * **전체라고 단정하지 않는다.**
 */
export function paperClosedWindowStats(
  rows: readonly any[] | null | undefined,
  windowLimit: number = PAPER_CLOSED_WINDOW,
): PaperClosedWindowStats {
  const w: PaperClosedSummary = paperClosedSummary(rows);
  const limit = typeof windowLimit === 'number' && Number.isFinite(windowLimit) && windowLimit > 0
    ? Math.floor(windowLimit) : null;
  // 상한을 못 읽었으면 `complete`는 false다 — 모르는 쪽으로 닫는다.
  const complete = limit != null && w.closedCount < limit;
  return {
    windowCount: w.closedCount,
    unknownPnlCount: w.unknownPnlCount,
    windowWinRate: w.winRate,
    windowPnl: w.totalPnl,
    closedCount: complete ? w.closedCount : null,
    winRate: complete ? w.winRate : null,
    totalPnl: complete ? w.totalPnl : null,
    truncatedReason: complete ? null
      : limit == null
        ? '청산 조회 상한을 읽지 못해 전체 청산 통계를 알 수 없습니다' + WHERE_TOTAL_IS
        : `최근 ${limit}건 창으로만 읽어 전체 청산 통계를 알 수 없습니다` + WHERE_TOTAL_IS,
  };
}
