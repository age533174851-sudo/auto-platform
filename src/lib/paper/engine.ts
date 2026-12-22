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

/** 보유 한 줄의 평가. 시세를 모르면 **전부 null**이다 */
export interface PaperHoldingValue {
  price:  number | null;
  value:  number | null;
  pnl:    number | null;
  pnlPct: number | null;
}

/**
 * 보유 한 줄을 현재가로 평가한다.
 *
 * **시세를 모르면 평단으로 대신하지 않는다.** 예전에는 `?? p.avgPrice`로
 * 채웠고, 그러면 평가손익이 정확히 0이 되어 화면에 「+₩0 (0.00%)」이
 * 적혔다 — 모르는 손익을 「본전」으로 적은 것이다. 화면의 줄 평가와
 * 상단 합계(`calcMetrics`)가 **이 함수 하나**를 쓴다.
 */
export function valuePaperHolding(
  p: Pick<PaperPosition, 'symbol' | 'qty' | 'avgPrice'>,
  priceLookup: (symbol: string) => number | null,
): PaperHoldingValue {
  const cur = priceLookup(p.symbol);
  const qty = Number(p.qty);
  const avg = Number(p.avgPrice);
  if (cur == null || !Number.isFinite(cur) || cur <= 0 || !Number.isFinite(qty) || !Number.isFinite(avg)) {
    return { price: null, value: null, pnl: null, pnlPct: null };
  }
  return {
    price:  cur,
    value:  cur * qty,
    pnl:    (cur - avg) * qty,
    pnlPct: avg > 0 ? ((cur - avg) / avg) * 100 : null,
  };
}

/**
 * 장부 요약.
 *
 * 평가가 들어가는 칸(`totalEquity`·`positionValue`·`unrealized`·`pnl`·
 * `pnlPct`)은 **보유 하나라도 시세를 모르면 null**이다. 아는 것만 더하면
 * 모르는 종목을 0원으로 친 것이 된다. 몇 줄을 몰랐는지는 `unpriced`가 말한다.
 * 닫은 거래가 없으면 `winRate`도 null이다 — 0%는 「다 졌다」는 뜻이다.
 */
export function calcMetrics(
  account: PaperAccount,
  priceLookup: (symbol: string) => number | null
): {
  totalEquity: number | null;
  positionValue: number | null;
  pnl: number | null;
  pnlPct: number | null;
  realized: number;
  unrealized: number | null;
  winRate: number | null;
  unpriced: number;
} {
  const safe = Array.isArray(account?.positions) ? account.positions : [];
  let positionValue = 0;
  let unrealized = 0;
  let unpriced = 0;
  safe.forEach(p => {
    const v = valuePaperHolding(p, priceLookup);
    if (v.value == null || v.pnl == null) { unpriced++; return; }
    positionValue += v.value;
    unrealized += v.pnl;
  });
  const initialCash = account.initialCash || INITIAL_CASH;
  const known = unpriced === 0;
  const totalEquity = known ? account.cash + positionValue : null;
  const pnl = totalEquity != null ? totalEquity - initialCash : null;
  const pnlPct = pnl != null && initialCash > 0 ? (pnl / initialCash) * 100 : null;

  const sells = (Array.isArray(account.orders) ? account.orders : []).filter(o => o.side === 'sell' && o.realized !== undefined);
  const wins = sells.filter(o => (o.realized ?? 0) > 0);
  const realized = sells.reduce((s, o) => s + (o.realized ?? 0), 0);
  const winRate = sells.length > 0 ? (wins.length / sells.length) * 100 : null;

  return {
    totalEquity,
    positionValue: known ? positionValue : null,
    pnl, pnlPct, realized,
    unrealized: known ? unrealized : null,
    winRate, unpriced,
  };
}
