// src/lib/accounts/manual.ts
// 수동 등록 계좌 — 은행/토스/증권/코인현물/코인선물/기타
// 비로그인 → localStorage. 자동 업데이트 안 됨 (직접 입력/수정)

export type ManualAccountType = 'bank' | 'toss' | 'stock' | 'coin_spot' | 'coin_futures' | 'etc';

export interface ManualHolding {
  id:        string;
  symbol:    string;
  name?:     string;
  qty:       number;
  avgPrice:  number;
  curPrice:  number;
  leverage?: number;          // 선물
  side?:     'long' | 'short';
}

export interface ManualAccount {
  id:          string;
  name:        string;
  institution: string;
  type:        ManualAccountType;
  cashBalance: number;
  currency:    'KRW' | 'USD' | 'USDT';
  holdings:    ManualHolding[];
  createdAt:   number;
  updatedAt:   number;
}

const KEY = 'tg_manual_accounts_v1';

/**
 * 수동 계좌 **현금 입력 슬라이더 범위** — 통화별.
 *
 * 왜 상수로 빼는가 — DCA_DEFAULTS와 같은 이유.
 * 화면이 자기 사본을 들면 언젠가 둘이 어긋나고, 틀린 기본값이 보인다.
 *
 * 왜 통화별로 따로인가 — 10,000 KRW 와 10,000 USD 는 서로 다른 돈이다.
 * 한 범위를 양쪽에 돌려쓰면 한 쪽에서는 슬라이더가 못 움직이고
 * 다른 쪽에서는 자릿수 하나 어긋나도 clamp 가 안 걸린다.
 *
 * 왜 max 를 이 값으로 잡았나 — **clamp 가 자릿수 하나 어긋난 입력을 잡는
 * 것**이 이 교체의 주 이유다 (PR #948 참고). 1,000만원을 1억으로 적는 일이
 * 생길 때 화면이 그대로 받으면 사용자는 자기 숫자가 들어간 줄 안다.
 * 넉넉히 잡되 전형적인 자릿수 오타(0 하나 더)는 잡히게. 1억 (KRW) · 10만
 * (USD/USDT) 이 그 경계다. 10억 KRW · 100만 USD 를 넘는 잔고는 수동
 * 등록보다 거래소 API 연결을 쓰는 게 자연스럽다 — 그래서 상한을 그에
 * 맞춰 잡는다. 바깥은 **거부가 아니라 clamp** 한다 (`SliderField`의 설계).
 *
 * min 0 인 이유 — 선물·대차 계좌는 현금 0 으로 시작할 수 있다. 0 을 막으면
 * 빈 계좌 등록이 안 된다.
 */
export const MANUAL_ACCOUNT_CASH_DEFAULTS: Record<ManualAccount['currency'], { min: number; max: number; step: number }> = {
  KRW:  { min: 0, max: 1_000_000_000, step: 10_000 },
  USD:  { min: 0, max: 1_000_000,     step: 10 },
  USDT: { min: 0, max: 1_000_000,     step: 10 },
};

export const ACCOUNT_TYPE_LABEL: Record<ManualAccountType, string> = {
  bank: '은행', toss: '토스', stock: '증권',
  coin_spot: '코인 현물', coin_futures: '코인 선물', etc: '기타',
};

export const ACCOUNT_TYPE_COLOR: Record<ManualAccountType, string> = {
  bank: '#3B82F6', toss: '#0064FF', stock: '#10B981',
  coin_spot: '#F7931A', coin_futures: '#7C3AED', etc: 'var(--t-sub)',
};

export function loadManualAccounts(): ManualAccount[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function persist(accounts: ManualAccount[]): void {
  if (typeof window === 'undefined') return;
  try { window.localStorage.setItem(KEY, JSON.stringify(accounts)); } catch {}
}

export function saveManualAccount(acc: ManualAccount): ManualAccount[] {
  const list = loadManualAccounts();
  const idx = list.findIndex(a => a.id === acc.id);
  acc.updatedAt = Date.now();
  if (idx >= 0) list[idx] = acc; else list.push(acc);
  persist(list);
  return list;
}

export function deleteManualAccount(id: string): ManualAccount[] {
  const list = loadManualAccounts().filter(a => a.id !== id);
  persist(list);
  return list;
}

export interface AccountValuation {
  cash: number; holdingsValue: number; cost: number;
  total: number; pnl: number; pnlPct: number;
}

export function valuateAccount(acc: ManualAccount): AccountValuation {
  let holdingsValue = 0, cost = 0;
  for (const h of acc.holdings) {
    const positionCost = h.avgPrice * h.qty;
    cost += positionCost;
    if (acc.type === 'coin_futures') {
      const lev = h.leverage && h.leverage > 0 ? h.leverage : 1;
      const isShort = h.side === 'short';
      const diff = isShort ? (h.avgPrice - h.curPrice) : (h.curPrice - h.avgPrice);
      const pnl = h.avgPrice > 0 ? (diff / h.avgPrice) * positionCost * lev : 0;
      holdingsValue += positionCost + pnl;
    } else {
      holdingsValue += h.curPrice * h.qty;
    }
  }
  const total = acc.cashBalance + holdingsValue;
  const pnl = holdingsValue - cost;
  const pnlPct = cost > 0 ? (pnl / cost) * 100 : 0;
  return { cash: acc.cashBalance, holdingsValue, cost, total, pnl, pnlPct };
}

export function valuateAll(accounts: ManualAccount[]) {
  let totalAssets = 0, totalPnl = 0;
  const byType: Record<string, number> = {};
  for (const acc of accounts) {
    const v = valuateAccount(acc);
    totalAssets += v.total; totalPnl += v.pnl;
    byType[acc.type] = (byType[acc.type] || 0) + v.total;
  }
  return { totalAssets, byType, totalPnl };
}

export function muid(): string {
  return `ma_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}
