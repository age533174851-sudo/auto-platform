// ─────────────────────────────────────────────────────────────
// TRAIGO Hub Accounts — Emergency Exit
// 위험한 장에서 한 번에 정리하는 "긴급 탈출 모드"
// 순서:
//   1. 모든 자동매매 봇 OFF
//   2. 레버리지 포지션 우선 시장가 종료
//   3. 모든 선물 포지션 시장가 종료
//   4. 현물/장투 매도는 사용자 선택
//   5. 결과 요약 반환
// ─────────────────────────────────────────────────────────────

import type { HubState, HubAccount, HubPosition, EmergencyResult } from './types';
// 닫았을 때의 값은 **한 곳에서** 판정한다. 예전에는 이 파일이 같은 식을
// 직접 다시 썼고(그래서 `positionUnrealized` import 는 쓰이지도 않았다),
// 못 읽은 칸이 그 산수에 들어가 NaN 이 총계와 계좌에 퍼졌다.
import { closeProceeds, accountMoneyOrNull } from './positionClose';

export interface EmergencyOptions {
  closeSpot: boolean;      // 현물도 함께 매도할지
  closeLongterm: boolean;  // 장투도 함께 매도할지
}

export interface EmergencyExecutionResult {
  result: EmergencyResult;
  state: HubState;
}

export function executeEmergency(state: HubState, opts: EmergencyOptions): EmergencyExecutionResult {
  let stoppedBots = 0;
  let closedPerpPositions = 0;
  let closedLeveraged = 0;
  let closedSpot = 0;
  let notClosed = 0;
  // 못 읽어서 손대지 않은 포지션 수. **사용자가 고른 유지와 구분한다**
  let unreadable = 0;
  let realizedPnl = 0;
  let cashRecovered = 0;

  const newAccounts: HubAccount[] = state.accounts.map(acc => {
    if (!acc) return acc;

    // 1. 봇 정지
    let newBotActive = acc.botActive;
    if (acc.botActive) {
      stoppedBots += 1;
      newBotActive = false;
    }

    // 2~4. 포지션별 청산 결정
    const remaining: HubPosition[] = [];
    let accRealized = 0;
    let accCash = 0;

    const positions = Array.isArray(acc.positions) ? acc.positions : [];

    // ── 계좌의 돈 칸을 못 읽으면 **이 계좌의 포지션은 건드리지 않는다** ──
    //
    // 기준을 모르면 더한 결과도 모르는 값이다. 봇은 그래도 멈춘다 — 그건
    // 돈 칸을 읽지 않아도 되는 일이고, 사용자가 누른 것이다.
    const base = accountMoneyOrNull(acc);
    if (base === null) {
      notClosed += positions.length;
      unreadable += positions.length;
      return { ...acc, botActive: newBotActive, positions };
    }

    // 레버리지 우선 정리 — leverage 큰 것부터 정렬
    const sorted = [...positions].sort((a, b) => (b.leverage || 0) - (a.leverage || 0));

    for (const p of sorted) {
      const isPerp = p.assetClass === 'crypto_perp';
      const isLeveraged = (p.leverage || 1) > 1;
      const isSpot = p.side === 'spot' || p.assetClass === 'crypto_spot' || p.assetClass === 'stock' || p.assetClass === 'etf';

      let shouldClose = false;
      if (isPerp || isLeveraged) {
        shouldClose = true; // 선물/레버리지는 무조건 정리
      } else if (isSpot && acc.kind === 'longterm') {
        shouldClose = opts.closeLongterm;
      } else if (isSpot) {
        shouldClose = opts.closeSpot;
      } else {
        shouldClose = true; // 그 외 (commodity 등) 모두 청산
      }

      if (!shouldClose) {
        notClosed += 1;
        remaining.push(p);
        continue;
      }

      // **못 읽은 포지션은 닫지 않는다.** 장부에서 지우면 화면에서 줄이
      // 사라져 "정리됐다"로 읽히고, NaN 이 총계에 섞여 formatKRW 가 ₩0 을
      // 그린다 — 0 은 "움직인 돈이 없다"는 뜻이다.
      const proceeds = closeProceeds(p);
      if (proceeds === null) {
        notClosed += 1;
        unreadable += 1;
        remaining.push(p);
        continue;
      }
      const r = proceeds.realized;
      const cash = proceeds.cash;

      accRealized += r;
      accCash += cash;
      realizedPnl += r;
      cashRecovered += cash;

      if (isLeveraged) closedLeveraged += 1;
      if (isPerp) closedPerpPositions += 1;
      if (isSpot && shouldClose) closedSpot += 1;
    }

    return {
      ...acc,
      botActive: newBotActive,
      positions: remaining,
      // 읽은 값에만 더한다 — `|| 0` 은 못 읽은 잔고를 **회수 대금만 남은
      // 잔고**로 조용히 바꿨다.
      realizedPnl: base.realizedPnl + accRealized,
      todayPnl: base.todayPnl + accRealized,
      cash: base.cash + accCash,
      balance: base.balance + accRealized,
    };
  });

  const result: EmergencyResult = {
    ranAt: Date.now(),
    stoppedBots,
    closedPerpPositions,
    closedLeveraged,
    closedSpot,
    notClosed,
    unreadable,
    realizedPnl,
    cashRecovered,
  };

  const newState: HubState = {
    ...state,
    accounts: newAccounts,
    emergencyMode: true,
    lastEmergencyResult: result,
  };

  return { result, state: newState };
}

// 긴급 모드 해제 (다시 매매 재개)
export function deactivateEmergency(state: HubState): HubState {
  return { ...state, emergencyMode: false };
}
