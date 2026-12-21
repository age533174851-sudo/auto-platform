// ─────────────────────────────────────────────────────────────
// TRAIGO Hub Accounts — Sell Actions
// "한 번에 파는 기능" / 비율 매도 / 조건 매도
// 실거래 연결 전: mock state만 갱신
// ─────────────────────────────────────────────────────────────

import type { HubState, HubAccount, HubPosition, SellScope } from './types';
import { positionUnrealized } from './store';
// 닫았을 때의 값은 `positionClose` 한 곳에서 판정한다. 예전에는 이 파일이
// 손익·회수현금 식을 직접 다시 썼고, 못 읽은 칸이 그 산수에 들어가면
// 총계와 계좌가 NaN 이 됐다 (화면은 formatKRW 로 ₩0 을 그린다).
import { closeProceeds, accountMoneyOrNull, moneyOrNull } from './positionClose';

interface MatchOptions {
  scope: SellScope;
}

// 매도 대상 포지션 필터링
export function matchPositions(state: HubState, opts: MatchOptions): HubPosition[] {
  if (!state || !Array.isArray(state.accounts)) return [];
  const all: HubPosition[] = [];
  for (const acc of state.accounts) {
    if (!acc || !Array.isArray(acc.positions)) continue;
    for (const p of acc.positions) {
      // 손익을 못 읽으면 "수익 중"도 "손실 중"도 아니다. 예전에도 결과는
      // 같았지만 `NaN > 0` 과 `NaN < 0` 이 둘 다 false 라서 **조용히** 빠졌다
      // — 읽히지 않았다는 사실이 코드에 없으면 다음 사람이 0 으로 바꾼다.
      const proceeds = closeProceeds(p);
      const pnl = proceeds === null ? null : proceeds.realized;
      switch (opts.scope) {
        case 'all':
          all.push(p); break;
        case 'shortterm_only':
          if (acc.kind === 'shortterm') all.push(p); break;
        case 'longterm_only':
          if (acc.kind === 'longterm') all.push(p); break;
        case 'crypto_perp':
          if (p.assetClass === 'crypto_perp') all.push(p); break;
        case 'stock_only':
          if (p.assetClass === 'stock' || p.assetClass === 'etf') all.push(p); break;
        case 'profit_only':
          if (pnl !== null && pnl > 0) all.push(p); break;
        case 'loss_only':
          if (pnl !== null && pnl < 0) all.push(p); break;
      }
    }
  }
  return all;
}

// 매도 실행 (mock) — ratio % 만큼 청산
export interface SellExecutionResult {
  closedCount: number;
  reducedCount: number;
  /**
   * 대상이었지만 **못 읽어서 손대지 않은** 수. 0 이 아니면 아래 합계는
   * 그 포지션들을 제외한 값이다 — 0 으로 세어 "손익 0 으로 팔았다"고
   * 적지 않는다.
   */
  unreadable: number;
  totalRealized: number;
  totalCashReturned: number;
  state: HubState;
}

export function executeSell(state: HubState, scope: SellScope, ratio: 25 | 50 | 75 | 100): SellExecutionResult {
  const targets = matchPositions(state, { scope });
  const targetIds = new Set(targets.map(t => t.id));

  let closedCount = 0;
  let reducedCount = 0;
  let unreadable = 0;
  let totalRealized = 0;
  let totalCashReturned = 0;

  const newAccounts: HubAccount[] = state.accounts.map(acc => {
    if (!acc || !Array.isArray(acc.positions)) return acc;

    // 계좌의 돈 칸을 못 읽으면 **이 계좌는 건드리지 않는다** — 기준을
    // 모르면 더한 결과도 모르는 값이다. `(acc.cash || 0) + accCash` 는
    // 못 읽은 잔고를 회수 대금만 남은 잔고로 조용히 바꿨다.
    const base = accountMoneyOrNull(acc);
    if (base === null) {
      unreadable += acc.positions.filter(p => targetIds.has(p?.id)).length;
      return acc;
    }

    let accRealized = 0;
    let accCash = 0;

    const newPositions: HubPosition[] = [];
    for (const p of acc.positions) {
      if (!targetIds.has(p.id)) {
        newPositions.push(p);
        continue;
      }
      // **못 읽은 포지션은 팔지 않는다.** 100% 매도였다면 장부에서 지워져
      // 화면에서 사라지고, 합계에는 NaN 이 섞인다.
      const qty = moneyOrNull(p.qty);
      const sellQty = qty === null ? null : qty * (ratio / 100);
      const proceeds = sellQty === null ? null : closeProceeds(p, sellQty);
      if (qty === null || sellQty === null || proceeds === null) {
        unreadable += 1;
        newPositions.push(p);
        continue;
      }
      const realized = proceeds.realized;
      const cashReturned = proceeds.cash;

      accRealized += realized;
      accCash += cashReturned;
      totalRealized += realized;
      totalCashReturned += cashReturned;

      if (ratio === 100) {
        closedCount += 1;
        // 포지션 제거
      } else {
        reducedCount += 1;
        newPositions.push({ ...p, qty: qty - sellQty });
      }
    }

    return {
      ...acc,
      positions: newPositions,
      // 읽은 값에만 더한다
      realizedPnl: base.realizedPnl + accRealized,
      todayPnl: base.todayPnl + accRealized,
      cash: base.cash + accCash,
      balance: base.balance + accRealized,
    };
  });

  const newState: HubState = {
    ...state,
    accounts: newAccounts,
    recentSellActions: [
      { at: Date.now(), scope, ratio, pnl: totalRealized },
      ...(Array.isArray(state.recentSellActions) ? state.recentSellActions.slice(0, 19) : []),
    ],
  };

  return { closedCount, reducedCount, unreadable, totalRealized, totalCashReturned, state: newState };
}

// 사람이 읽는 라벨
export const SELL_SCOPE_LABEL: Record<SellScope, string> = {
  all:            '전체 매도',
  shortterm_only: '단타 계좌만',
  longterm_only:  '장투 계좌만',
  crypto_perp:    '코인 선물만',
  stock_only:     '주식만',
  profit_only:    '수익 중인 포지션만',
  loss_only:      '손실 중인 포지션만',
};

export const SELL_SCOPE_DESC: Record<SellScope, string> = {
  all:            '모든 계좌의 모든 포지션을 청산합니다.',
  shortterm_only: '장투/현금은 그대로 두고 단타만 정리합니다.',
  longterm_only:  '장투 포지션만 매도합니다 (신중하게).',
  crypto_perp:    '코인 선물 포지션만 종료합니다.',
  stock_only:     '주식/ETF만 매도합니다.',
  profit_only:    '수익 중인 포지션만 익절합니다.',
  loss_only:      '손실 중인 포지션만 손절합니다.',
};
