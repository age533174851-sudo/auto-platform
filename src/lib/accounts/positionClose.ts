// src/lib/accounts/positionClose.ts
//
// **못 읽은 포지션을 「청산했다」고 적지 않는다.**
//
// 실행으로 확인한 모습 — `HubState` 는 localStorage 에서 JSON 으로 올라온다.
// 포지션 한 줄의 `currentPrice` 칸이 비어 있는 장부로 긴급 탈출을 돌리면:
//
//     closedPerpPositions : 2      (실제로 값이 읽힌 것은 1건)
//     notClosed           : 0
//     realizedPnl         : NaN  → 화면은 formatKRW(NaN) = "₩0"
//     cashRecovered       : NaN  → 화면은 "현금 회수 ₩0"
//     계좌 cash / balance : NaN  → localStorage 에 NaN 이 그대로 저장된다
//     남은 포지션          : []    ← 못 읽은 줄이 장부에서 사라진다
//
// 사용자는 "정리 완료 · 손익 ₩0 · 회수 ₩0" 을 읽는다. 0 은 "움직인 돈이
// 없다"는 뜻이고, 사라진 줄은 "정리됐다"는 뜻이다 — **둘 다 거짓이고 원인은
// 하나다: 못 읽은 칸을 산수에 넣었다.**
//
// 그래서 이 파일이 **한 포지션을 닫았을 때의 값**을 판정하는 유일한 자리다.
// 수량·평단·현재가 중 하나라도 못 읽으면 `null` 이고, 호출부는 그 포지션을
// 닫지 않는다. 0 을 돌려주면 "손익 0 으로 닫았다"가 되어 같은 거짓이 된다.
//
// 손익 식은 여기서 다시 쓰지 않는다 — `positionUnrealized` 가 정본이고
// (화면도 그것을 쓴다) 이 파일은 **읽을 수 있는지만 판정해서 그 함수에
// 넘긴다.** 식을 복제하면 화면과 청산이 다른 손익을 말하는 날이 온다.
import type { HubPosition } from './types';
import { positionUnrealized } from './store';

/**
 * 돈·수량 칸 하나를 읽는다. **못 읽으면 null 이다.**
 *
 * `0` 은 "0원/0주"라는 확인된 사실이므로 통과시킨다. 빈 문자열·공백·불리언·
 * 객체·배열·NaN·Infinity 는 확인된 수가 아니다 (`Number('')` 와
 * `Number([])` 가 0 이라 `Number()` 만으로는 빈 칸이 0 으로 둔갑한다).
 */
export function moneyOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export interface CloseProceeds {
  /** 실현 손익 */
  realized: number;
  /** 회수되는 현금 (현물은 대금, 선물은 마진 + 실현손익) */
  cash: number;
}

/**
 * 포지션을 (일부 또는 전부) 닫았을 때의 실현손익과 회수 현금.
 *
 * **하나라도 못 읽으면 null** — 닫지 않는다는 뜻이다. `sellQty` 를 생략하면
 * 전량이고, 그때 `realized` 는 화면이 쓰는 `positionUnrealized` 와 같은 값이다.
 */
export function closeProceeds(p: HubPosition | null | undefined,
                              sellQty?: number): CloseProceeds | null {
  if (!p || typeof p !== 'object') return null;
  const qty = moneyOrNull(p.qty);
  const avg = moneyOrNull(p.avgPrice);
  const cur = moneyOrNull(p.currentPrice);
  if (qty === null || avg === null || cur === null) return null;

  const q = sellQty === undefined ? qty : moneyOrNull(sellQty);
  if (q === null) return null;

  // 레버리지 칸이 **있는데 못 읽히면** 1배로 단정하지 않는다 — 마진 회수액이
  // 배율로 나뉘므로, 1배로 치면 회수 현금이 몇 배로 부풀어 적힌다.
  const lev = p.leverage === undefined || p.leverage === null ? 1 : moneyOrNull(p.leverage);
  if (lev === null || lev <= 0) return null;

  // 손익은 정본 한 곳에서 낸다.
  const realized = positionUnrealized({ ...p, qty: q, avgPrice: avg, currentPrice: cur });
  const cash = p.side === 'spot' ? cur * q : (avg * q / lev) + realized;
  if (!Number.isFinite(realized) || !Number.isFinite(cash)) return null;
  return { realized, cash };
}

/**
 * 계좌의 돈 칸을 더하기 전에 읽는다. **못 읽으면 null** 이고, 호출부는 그
 * 계좌의 포지션을 건드리지 않는다 — 기준을 모르면 더한 결과도 모르는 값이다.
 * 예전에는 `(acc.cash || 0) + accCash` 였고, 못 읽은 잔고가 **회수 대금만
 * 남은 잔고**로 조용히 바뀌었다.
 */
export function accountMoneyOrNull(acc: { cash?: unknown; balance?: unknown;
                                          realizedPnl?: unknown; todayPnl?: unknown } | null | undefined)
  : { cash: number; balance: number; realizedPnl: number; todayPnl: number } | null {
  if (!acc || typeof acc !== 'object') return null;
  const cash = moneyOrNull(acc.cash);
  const balance = moneyOrNull(acc.balance);
  const realizedPnl = moneyOrNull(acc.realizedPnl);
  const todayPnl = moneyOrNull(acc.todayPnl);
  if (cash === null || balance === null || realizedPnl === null || todayPnl === null) return null;
  return { cash, balance, realizedPnl, todayPnl };
}
