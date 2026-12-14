// src/lib/paper/engine.ts
// Virtual paper trading account — local-only, no network.
// Tracks cash, positions, realized/unrealized PnL, history.

const STORE_KEY = 'tg_paper_account_v1';
const INITIAL_CASH = 10_000_000; // 1천만원 시작
const FEE_RATE = 0.001; // 0.1%

export interface PaperPosition {
  symbol:    string;
  name:      string;
  qty:       number;
  avgPrice:  number;   // 평균 매입가
  openedAt:  number;
}

export interface PaperOrder {
  id:       string;
  ts:       number;
  symbol:   string;
  name:     string;
  side:     'buy' | 'sell';
  price:    number;
  qty:      number;
  value:    number;     // qty * price
  fee:      number;
  realized?:number;     // sell only
  realizedPct?: number;
}

export interface PaperAccount {
  cash:        number;
  initialCash: number;
  positions:   PaperPosition[];
  orders:      PaperOrder[];   // most recent first
  createdAt:   number;
}

export interface OrderResult {
  ok:       boolean;
  error?:   string;
  account?: PaperAccount;
  order?:   PaperOrder;
}

/* ── Storage ── */
export function loadAccount(): PaperAccount {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const a = JSON.parse(raw);
      return {
        cash:        Number(a?.cash) || 0,
        initialCash: Number(a?.initialCash) || INITIAL_CASH,
        positions:   Array.isArray(a?.positions) ? a.positions : [],
        orders:      Array.isArray(a?.orders) ? a.orders : [],
        createdAt:   Number(a?.createdAt) || Date.now(),
      };
    }
  } catch {}
  return createFresh();
}

export function saveAccount(account: PaperAccount): void {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(account)); } catch {}
}

export function createFresh(): PaperAccount {
  const a: PaperAccount = {
    cash:        INITIAL_CASH,
    initialCash: INITIAL_CASH,
    positions:   [],
    orders:      [],
    createdAt:   Date.now(),
  };
  saveAccount(a);
  return a;
}

export function resetAccount(): PaperAccount {
  return createFresh();
}

/* ── Orders ── */
export function placeOrder(
  account: PaperAccount,
  args: { symbol: string; name?: string; side: 'buy' | 'sell'; price: number; qty: number }
): OrderResult {
  const { symbol, side } = args;
  const name = args.name || symbol;
  const price = Number(args.price);
  const qty   = Number(args.qty);

  if (!Number.isFinite(price) || price <= 0) {
    return { ok: false, error: '가격이 유효하지 않습니다' };
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    return { ok: false, error: '수량이 유효하지 않습니다' };
  }

  const value = price * qty;
  const fee   = value * FEE_RATE;
  const cost  = side === 'buy' ? value + fee : 0;
  const idx   = account.positions.findIndex(p => p.symbol === symbol);

  if (side === 'buy') {
    if (account.cash < cost) {
      return { ok: false, error: `잔고 부족 (필요 ${Math.round(cost).toLocaleString()}원, 보유 ${Math.round(account.cash).toLocaleString()}원)` };
    }
    const next = { ...account };
    next.cash = account.cash - cost;
    if (idx >= 0) {
      const cur = account.positions[idx];
      const totalQty = cur.qty + qty;
      const totalCost = cur.qty * cur.avgPrice + qty * price;
      next.positions = account.positions.map((p, i) => i === idx ? {
        ...p, qty: totalQty, avgPrice: totalCost / totalQty,
      } : p);
    } else {
      next.positions = [...account.positions, { symbol, name, qty, avgPrice: price, openedAt: Date.now() }];
    }
    const order: PaperOrder = {
      id: 'o-' + Date.now().toString(36),
      ts: Date.now(),
      symbol, name, side, price, qty, value, fee,
    };
    next.orders = [order, ...account.orders].slice(0, 200);
    saveAccount(next);
    return { ok: true, account: next, order };
  }

  // SELL
  if (idx < 0) {
    return { ok: false, error: '보유하지 않은 종목입니다' };
  }
  const cur = account.positions[idx];
  if (cur.qty < qty - 1e-9) {
    return { ok: false, error: `보유 수량 부족 (보유 ${cur.qty}, 매도 시도 ${qty})` };
  }

  const proceeds = value - fee;
  // 매수 수수료도 이 거래의 비용이다. 평단(avgPrice)은 수수료 없는 가격이고
  // 매수 수수료는 매수 금액 × FEE_RATE였으므로, 파는 수량 몫의 매수
  // 수수료는 정확히 avgPrice × qty × FEE_RATE다 — 새 필드 없이 옛 기록에도
  // 맞는다. 빼지 않으면 실제로 잃은 거래가 이긴 거래(+)로 적힌다.
  const buyFee = cur.avgPrice * qty * FEE_RATE;
  const realized = (price - cur.avgPrice) * qty - fee - buyFee;
  const realizedPct = cur.avgPrice > 0 ? ((price - cur.avgPrice) / cur.avgPrice) * 100 : 0;

  const next = { ...account };
  next.cash = account.cash + proceeds;
  const remainQty = cur.qty - qty;
  if (remainQty < 1e-9) {
    next.positions = account.positions.filter((_, i) => i !== idx);
  } else {
    next.positions = account.positions.map((p, i) => i === idx ? { ...p, qty: remainQty } : p);
  }
  const order: PaperOrder = {
    id: 'o-' + Date.now().toString(36),
    ts: Date.now(),
    symbol, name, side, price, qty, value, fee,
    realized, realizedPct,
  };
  next.orders = [order, ...account.orders].slice(0, 200);
  saveAccount(next);
  return { ok: true, account: next, order };
}

/* ── Metrics ── */

/** 시세로 볼 수 있는 값인가 — 0·음수·NaN·Infinity는 시세가 아니다 */
function usableMark(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

export interface HoldingMark {
  /** 현재가를 확인했는가 */
  priced:    boolean;
  /** 확인한 현재가. 못 받았으면 null — 평단으로 메우지 않는다 */
  markPrice: number | null;
  /** 평가액. 시세가 없으면 **평단 기준**이다(`priced`로 구분한다) */
  value:     number;
  /** 평가손익. 시세가 없으면 null — 0으로 적으면 본전으로 읽힌다 */
  pnl:       number | null;
  pnlPct:    number | null;
}

/**
 * 보유 한 줄의 평가.
 *
 * 예전 화면은 현재가가 없으면 평단을 현재가로 대신 써서 `+₩0 (+0.00%)`를
 * 그렸다. 확인하지 못한 손익은 0이 아니다.
 */
export function holdingMark(
  p: PaperPosition,
  priceLookup: (symbol: string) => number | null
): HoldingMark {
  const mark = usableMark(priceLookup(p.symbol));
  if (mark == null) {
    return { priced: false, markPrice: null, value: p.avgPrice * p.qty, pnl: null, pnlPct: null };
  }
  return {
    priced: true,
    markPrice: mark,
    value: mark * p.qty,
    pnl: (mark - p.avgPrice) * p.qty,
    pnlPct: p.avgPrice > 0 ? ((mark - p.avgPrice) / p.avgPrice) * 100 : null,
  };
}

export function calcMetrics(
  account: PaperAccount,
  priceLookup: (symbol: string) => number | null
): {
  totalEquity: number;
  positionValue: number;
  pnl: number;
  pnlPct: number;
  realized: number;
  unrealized: number;
  winRate: number;
  /** 현재가를 못 받아 평단 기준으로 계산된 종목. 비어 있지 않으면 위 평가값은 추정이다 */
  unpricedSymbols: string[];
} {
  const safe = Array.isArray(account?.positions) ? account.positions : [];
  let positionValue = 0;
  let unrealized = 0;
  const unpricedSymbols: string[] = [];
  safe.forEach(p => {
    const m = holdingMark(p, priceLookup);
    positionValue += m.value; // 시세가 없으면 평단 기준 — unpricedSymbols로 그 사실을 말한다
    if (m.pnl != null) unrealized += m.pnl;
    else unpricedSymbols.push(p.symbol);
  });
  const totalEquity = account.cash + positionValue;
  const initialCash = account.initialCash || INITIAL_CASH;
  const pnl = totalEquity - initialCash;
  const pnlPct = initialCash > 0 ? (pnl / initialCash) * 100 : 0;

  const sells = (Array.isArray(account.orders) ? account.orders : []).filter(o => o.side === 'sell' && o.realized !== undefined);
  const wins = sells.filter(o => (o.realized ?? 0) > 0);
  const realized = sells.reduce((s, o) => s + (o.realized ?? 0), 0);
  const winRate = sells.length > 0 ? (wins.length / sells.length) * 100 : 0;

  return { totalEquity, positionValue, pnl, pnlPct, realized, unrealized, winRate, unpricedSymbols };
}
