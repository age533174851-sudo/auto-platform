// src/lib/markets/wallets.ts
//
// 통합 자산 — **합쳐서 보여주되 절대 섞지 않는다.**
//
//   통합 자산
//   ├─ 현물 지갑
//   │  ├─ USDT
//   │  ├─ BTC
//   │  └─ ETH
//   └─ 선물 지갑
//      ├─ 사용 가능 증거금
//      ├─ 포지션 증거금
//      └─ 미실현손익
//
// 왜 이 파일이 필요한가
// ─────────────────────
// 현물 USDT 1,000이 있고 선물 지갑이 비어 있으면, 총자산은 1,000이지만
// **선물에서 쓸 수 있는 증거금은 0이다.** 이 둘을 한 숫자로 합치는 순간
// "1,000까지 포지션을 잡을 수 있다"고 계산하게 되고, 실제로 주문을 내면
// 거부되거나 — 더 나쁘게 — 사용자가 그 크기를 믿고 전략을 짠다.
//
// 거래소에서 현물↔선물은 **이체(transfer)**를 해야 넘어간다. 화면이
// 그 사실을 지우면 안 된다.
//
// 모르는 것은 0이 아니다
// ──────────────────────
// 한쪽 지갑 조회에 실패했을 때 그쪽을 0으로 두고 합계를 내면, 총자산이
// 줄어든 것처럼 보인다. 사용자는 손실이 났다고 오해한다.
// 그래서 조회 실패는 null이고, null이 하나라도 있으면 합계도 null이다.

// 체결 한 줄의 모양은 `costBasis` 가 정본이다. **타입만** 가져온다 —
// 런타임 import 를 늘리지 않고도 칸이 갈리면 tsc 가 잡는다.
import type { SpotTrade } from './costBasis';

export interface SpotAsset {
  asset: string;
  free: number;
  locked: number;
  /** USD 환산액. 가격을 모르면 null — 0이 아니다 */
  valueUsd: number | null;
}

export interface SpotWallet {
  /** 조회에 성공했는가. false면 아래 값들은 의미 없다 */
  ok: boolean;
  assets: SpotAsset[];
  /** 현물에서 바로 쓸 수 있는 USDT */
  usdt: number;
  error?: string;
}

export interface FuturesWallet {
  ok: boolean;
  /** 지갑 잔고 (미실현손익 제외) */
  walletBalance: number;
  /** 신규 주문에 쓸 수 있는 증거금 */
  availableMargin: number;
  /**
   * **포지션 목록을 읽었는가.**
   *
   * 잔고 조회와 포지션 조회는 다른 호출이고 따로 실패한다. 예전에는
   * 포지션 조회가 실패하면 빈 배열로 바꿔서 미실현손익이 **0**이 됐다 —
   * 주문 엔진에서 몇 번이나 고쳤던 "조회 실패를 0으로 읽는" 바로 그
   * 패턴이 지갑에 남아 있었다. 0은 '손익이 없다'이고 실패는 '모른다'다.
   */
  positionsOk: boolean;
  /** 열린 포지션이 잡고 있는 증거금. **못 읽었으면 null** */
  positionMargin: number | null;
  /** 미실현 손익. **못 읽었으면 null이지 0이 아니다** */
  unrealizedPnl: number | null;
  error?: string;
}

export interface WalletTree {
  spot: SpotWallet;
  futures: FuturesWallet;
  /**
   * 현물 총 평가액(USD).
   *
   * **가격을 못 매긴 자산이 하나라도 있으면 null이다.** 예전에는 아는
   * 것만 더해서 숫자를 만들었고, 그러면 "현물 10,000"이라고 적히지만
   * 실제로는 값을 모르는 코인이 더 있는 상태였다. 부분합계는 총액이
   * 아니다 — 부분합계가 필요하면 `spotKnownValueUsd`를 쓴다.
   */
  spotValueUsd: number | null;
  /** 값을 매길 수 있었던 자산만의 합. **총액이라고 적으면 안 된다** */
  spotKnownValueUsd: number | null;
  /** 현물에서 USD 값을 못 매긴 자산 이름들 — 화면에 그대로 알려야 한다 */
  spotUnpriced: string[];
  /** 선물 순자산 = 지갑잔고 + 미실현손익. **미실현을 모르면 null** */
  futuresEquity: number | null;
  /** 총자산. 한쪽이라도 모르면 null */
  totalUsd: number | null;
  /**
   * 선물에서 지금 당장 쓸 수 있는 증거금.
   * **현물 잔고는 절대 포함되지 않는다.**
   */
  futuresUsableMargin: number | null;
  /** 현물에 있지만 선물에서 쓰려면 이체가 필요한 금액 */
  needsTransferUsd: number;
}

/**
 * 두 지갑을 하나의 트리로. 합치되 섞지 않는다.
 */
/**
 * 선물 잔고 응답에서 **USDT 지갑**을 꺼낸다.
 *
 * 왜 함수로 빼는가
 * ────────────────
 * `/api/wallets`가 이 응답을 이렇게 읽고 있었다:
 *
 *   const walletBalance = Number(b.balance ?? b.total ?? b.walletBalance) || 0;
 *   const availableMargin = Number(b.available ?? b.availableBalance) || 0;
 *
 * 그런데 `getFuturesBalance`가 돌려주는 것은 `{ success, message, balances }`다.
 * `balance`도 `available`도 **없는 이름**이다 — 둘 다 NaN이 되고, `|| 0`이
 * 그것을 0으로 만들었다. 즉 **바이낸스 선물 가용 증거금은 언제나 0.00**이었다.
 * 화면에는 "가용 0.00 USDT · 최대 0.00"으로 떴고, 그건 '돈이 없다'로 읽힌다.
 *
 * 이름이 안 맞는 것은 타입이 잡아 주지 않는다(응답이 any로 흘렀다). 그래서
 * 여기로 빼고 테스트를 붙인다.
 *
 * **없는 자산은 0이다, 모르는 게 아니다.** getFuturesBalance는 잔고가 0인
 * 자산을 아예 빼고 준다. 목록에 USDT가 없으면 그건 조회 실패가 아니라
 * 진짜 0이다 — 여기서 null을 주면 잔고 0인 계좌가 '확인 불가'가 된다.
 */
export function usdtFromFuturesBalances(
  res: any,
): { ok: boolean; walletBalance: number; availableMargin: number; error?: string } {
  if (!res || res.success !== true) {
    return { ok: false, walletBalance: 0, availableMargin: 0, error: String(res?.message || '선물 잔고 조회 실패') };
  }
  const list = Array.isArray(res.balances) ? res.balances : null;
  if (!list) {
    // success인데 목록이 없다 — 응답 모양이 바뀐 것이다. 0으로 넘기지 않는다.
    return { ok: false, walletBalance: 0, availableMargin: 0, error: '선물 잔고 응답에 balances 목록이 없습니다' };
  }
  const row = list.find((b: any) => String(b?.asset).toUpperCase() === 'USDT');
  if (!row) return { ok: true, walletBalance: 0, availableMargin: 0 };

  const w = Number(row.balance);
  const a = Number(row.availableBalance);
  if (!Number.isFinite(w) || !Number.isFinite(a)) {
    return { ok: false, walletBalance: 0, availableMargin: 0, error: 'USDT 잔고가 숫자가 아닙니다' };
  }
  return { ok: true, walletBalance: w, availableMargin: a };
}

/**
 * **현물 잔고 목록에서 한 종목의 보유 수량을 읽는다.**
 *
 * 왜 이 판정이 여기 있어야 하나 — 2026-12-05 실측
 * ────────────────────────────────────────────────
 * 바로 위 `usdtFromFuturesBalances` 가 **선물** 잔고에 대해 이 일을
 * 하고 있다. 그 머리말이 기록한 사고가 "가용 증거금이 언제나 0.00" 이었고,
 * 고친 방법이 "이름이 안 맞는 것은 타입이 잡아 주지 않으니 여기로 빼고
 * 테스트를 붙인다" 였다.
 *
 * **현물 쪽에는 그 짝이 없었다.** 세 라우트가 각자 이렇게 적고 있었다:
 *
 *     const hit = (Array.isArray(balances) ? balances : [])
 *       .find(b => String(b.currency).toUpperCase() === base);
 *     heldQty = hit ? (Number(hit.free) || 0) + (Number(hit.locked) || 0) : 0;
 *     holdingsReadable = true;
 *
 * 실측 결과 네 가지가 다 "보유 0 · 읽었음" 이 됐다:
 *
 *  · 목록이 배열이 아니다(`{code:-1021,…}`) → `holdingsReadable: true` ·
 *    보유 0. 라우트는 `holdingsReadable ? heldQty : null` 로 막으려 했는데
 *    그 깃발이 **거짓으로 참**이라 관문이 열려 있었다
 *  · 목록이 `null` → 같다
 *  · 행은 찾았는데 `free` 가 없다(API 필드명 변경이 이 모양이다) → 보유 0
 *  · `free: ''` → 보유 0
 *
 * **없는 자산은 0이다, 모르는 게 아니다** — 위 선물 함수가 세운 그 규칙을
 * 그대로 쓴다. 목록을 읽었고 그 종목이 없으면 그건 진짜 0 이다.
 */
export interface SpotHeldRead {
  /** 보유 수량(`free + locked`). **모르면 `null`** — 0 이 아니다 */
  qty: number | null;
  /** 목록 자체를 읽었는가. 배열이 아니면 `false` */
  listOk: boolean;
  /** 못 읽은 이유. 읽었으면 빈 문자열 */
  reason: string;
}

/** 유한한 `number` 만 수량이다. 경계가 `parseFloat` 으로 숫자를 만들어 주므로 여기서 다시 파싱하지 않는다 */
const amt = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/**
 * `freeOnly` 는 **팔 수 있는 수량만** 센다. 매도 계획 경로가 그것을 쓴다 —
 * 잠긴(locked) 수량은 팔 수 없으므로 더하면 팔 수 없는 양을 팔려고 한다.
 * 그때도 `free` 를 못 읽으면 `null` 이다.
 */
export function readSpotHeld(
  rows: unknown, base: string, opts?: { freeOnly?: boolean },
): SpotHeldRead {
  if (!Array.isArray(rows)) {
    return { qty: null, listOk: false,
      reason: '현물 잔고 목록을 읽지 못했습니다 — 보유 0 이라는 뜻이 아닙니다' };
  }
  const want = String(base ?? '').trim().toUpperCase();
  if (!want) {
    return { qty: null, listOk: true, reason: '종목 이름이 비어 있어 보유를 찾을 수 없습니다' };
  }

  // ★ **종목을 알 수 없는 행을 센다** (2026-12-05 자체 검수)
  // ────────────────────────────────────────────────────────
  // `#961` 검수에서 같은 모양을 지적받고, 이 함수에도 있는지 실제로 돌려
  // 확인했다. 있었다:
  //
  //     readSpotHeld([{ currency: null, free: 2, locked: 0 }], 'BTC')
  //       → { qty: 0, listOk: true }        ← "보유 0" 을 사실로 적는다
  //
  // `find` 가 못 찾은 것을 "없다"로 읽었는데, **그 행이 BTC 일 수 있다.**
  // 행이 객체가 아닌 경우(`null`·`7`)도 같다.
  //
  // ★ 종목을 **읽을 수 있는** 다른 자산은 세지 않는다. `'ETH'` 의 수량을
  //   못 읽은 것은 BTC 의 부재를 흐리지 않는다 — ETH 는 BTC 가 아니다.
  //   관문을 필요 이상으로 넓히면 멀쩡한 조회가 전부 "모름" 이 된다.
  let unknownSymbolRows = 0;
  for (const r of rows) {
    if (r == null || typeof r !== 'object') { unknownSymbolRows++; continue; }
    const cur = (r as Record<string, unknown>).currency;
    if (typeof cur !== 'string' || cur.trim() === '') unknownSymbolRows++;
  }

  const hits = rows.filter(r => r != null && typeof r === 'object'
    && String((r as Record<string, unknown>).currency ?? '').trim().toUpperCase() === want);

  if (hits.length === 0) {
    // 종목을 모르는 행이 있으면 **"없다"를 증명하지 못한다.**
    if (unknownSymbolRows > 0) {
      return { qty: null, listOk: true,
        reason: `종목을 읽지 못한 잔고 행이 ${unknownSymbolRows}건 있어 ${want} 보유 0 을 확인하지 못했습니다` };
    }
    // 목록을 다 읽었고 그 종목이 없다 — **이건 진짜 0 이다.**
    return { qty: 0, listOk: true, reason: '' };
  }

  // 같은 자산 행이 중복된 이유를 확인할 수 없으므로 첫 행이나 합계를 쓰지 않는다.
  if (hits.length !== 1) {
    return { qty: null, listOk: true,
      reason: `${want} 잔고 행이 중복되어 보유 수량을 확인하지 못했습니다` };
  }
  const h = hits[0] as Record<string, unknown>;
  const free = amt(h.free);
  const freeOnly = opts?.freeOnly === true;
  const locked = freeOnly ? 0 : amt(h.locked);
  if (free == null || locked == null) {
    return { qty: null, listOk: true,
      reason: `${want} 보유 수량이 숫자가 아닙니다 — 0 으로 세지 않습니다` };
  }
  // 찾았더라도 종목을 모르는 행이 **같은 자산의 다른 줄**일 수 있다.
  // 그러면 합계를 확인한 근거가 없다.
  if (unknownSymbolRows > 0) {
    return { qty: null, listOk: true,
      reason: `종목을 읽지 못한 잔고 행이 ${unknownSymbolRows}건 있어 ${want} 합계를 확인하지 못했습니다` };
  }
  // 각 칸은 유한한데 **합이 유한을 벗어날 수 있다**(`MAX_VALUE` 두 칸).
  // 그 값을 수량으로 돌려주면 응답의 숫자 칸이 JSON 에서 null 이 되는데
  // 화면은 "읽었다"로 읽는다.
  const qty = free + locked;
  if (!Number.isFinite(qty)) {
    return { qty: null, listOk: true,
      reason: `${want} 보유 수량의 합이 유한하지 않습니다 — 수량으로 쓰지 않습니다` };
  }
  return { qty, listOk: true, reason: '' };
}

/**
 * **평가액을 낼 수 있는 현물 잔고만 골라 낸다.**
 *
 * `pricing.totalValueUsd` 는 "값을 못 구한 자산이 하나라도 있으면 null" 을
 * 지키는데, 호출부가 **수량을 0 으로 접어 넣으면 그 보호가 무력화된다** —
 * 0 × 가격 = 0 은 유한한 숫자이므로 총액이 그대로 나온다.
 *
 * 실측: BTC 0.5 와 `free: NaN` 인 ETH 를 넣으면 총 평가액이 **$50,000**
 * 으로 단정됐다. 그러면 BTC 비중이 100% 로 보이고, `pricing.ts` 주석이
 * 적어 둔 대로 "리밸런싱이 그 비중을 근거로 팔아버린다."
 *
 * 그래서 못 읽은 행은 **빼고 세기만 한다.** 하나라도 있으면 호출부가
 * 총액을 `null` 로 둬야 한다 — `unreadable` 이 그 신호다.
 */
export interface SpotAmountsRead {
  /** 수량을 읽은 자산만. `pricing.RawAsset` 과 구조가 같다 */
  assets: { asset: string; free: number; locked: number }[];
  /** 수량을 못 읽은 행 수. **목록 자체를 못 읽었으면 `null`**(0 이 아니다) */
  unreadable: number | null;
}

export function readSpotAmounts(rows: unknown): SpotAmountsRead {
  if (!Array.isArray(rows)) return { assets: [], unreadable: null };
  const assets: { asset: string; free: number; locked: number }[] = [];
  let unreadable = 0;
  const counts = new Map<string, number>();
  for (const r of rows) {
    const cur = r != null && typeof r === 'object' ? r.currency : null;
    if (typeof cur !== 'string' || !cur.trim()) continue;
    const asset = cur.trim().toUpperCase();
    counts.set(asset, (counts.get(asset) ?? 0) + 1);
  }
  for (const r of rows) {
    if (r == null || typeof r !== 'object') { unreadable++; continue; }
    const o = r as Record<string, unknown>;
    const asset = typeof o.currency === 'string' ? o.currency.trim().toUpperCase() : '';
    const free = amt(o.free);
    const locked = amt(o.locked);
    if (!asset || counts.get(asset) !== 1 || free == null || locked == null) { unreadable++; continue; }
    assets.push({ asset, free, locked });
  }
  return { assets, unreadable };
}

/** 못 읽은 잔고가 하나라도 있으면 총 평가액은 **모름**이다 */
export function spotTotalKnown(read: SpotAmountsRead | null | undefined): boolean {
  if (read == null) return false;
  return read.unreadable === 0;
}

/**
 * **체결 내역을 원가 계산에 넣을 수 있는 모양으로 읽는다.**
 *
 * `costBasis.computeCostBasis` 는 자기 주석에 계약을 적어 뒀다 —
 * *"시간 오름차순 입력을 가정한다 — 순서가 뒤집히면 원가가 틀린다."*
 * 그런데 호출부 네 곳이 전부 `time: Number(t.time) || 0` 로 읽어서,
 * **시각을 못 읽은 체결이 가장 오래된 것**이 된다. 실측(2026-12-08):
 *
 *     매수 1@100 → 매도 1@200 → 매수 1@300
 *       시각 정상        : 보유 1 · 평균가 300 · 실현손익 100
 *       매도의 time=null : 보유 2 · 평균가 200 · 실현손익 0
 *
 * `isBuyer: !!t.isBuyer` 는 더 나쁘다 — 칸이 없으면 **매도로 단정**한다:
 *
 *     매수 2@100 → (isBuyer 칸 없음) 1@500
 *       → 실현손익 400 을 지어낸다 (실제가 매수였다면 평균가 233.33 · 손익 0)
 *
 * `qty`·`price` 를 못 읽은 줄은 `computeCostBasis` 가 조용히 버리므로
 * (그 함수의 52행 `continue`), 남은 줄로 낸 평균가가 **전체 평균가로
 * 적힌다.** 2건 중 1건을 못 읽어도 응답은 평균가를 자신 있게 돌려준다.
 *
 * 그래서 이 함수는 **하나라도 못 읽으면 체결을 돌려주지 않는다.**
 * 일부로 낸 평균 원가는 평균 원가가 아니다. 호출부는 `unreadable` 을
 * 보고 평균가를 `null` 로 둬야 한다 — `spotTradesKnown` 이 그 판정이다.
 *
 * 수량을 낮추거나 사용자의 손절·익절을 건드리지 않는다. 바꾸는 것은
 * **「확인하지 못한 것을 확인했다고 적지 않는다」** 하나뿐이다.
 */
export interface SpotTradeRow extends SpotTrade {
  /** 거래소가 준 체결 시각(ms). 정렬에 쓰고, 못 읽으면 그 줄은 버려지지 않고 **거부된다** */
  time: number;
}

export interface SpotTradesRead {
  /** 시간 오름차순 체결. **하나라도 못 읽으면 빈 배열** */
  trades: SpotTradeRow[];
  /** 못 읽은 체결 줄 수. **목록 자체를 못 읽었으면 `null`**(0 이 아니다) */
  unreadable: number | null;
  /** 받은 줄 수. 목록을 못 읽었으면 0 */
  total: number;
  /** 못 읽은 이유. 전부 읽었으면 빈 문자열 */
  reason: string;
}

/**
 * 체결 칸은 거래소가 **문자열로 준다**(`myTrades` 의 `qty`·`price`·`commission`).
 * `getSpotTrades` 는 원시 통과라 여기서 판정한다. `boolean`·`null`·객체는
 * 수량이 아니다 — `Number(true) === 1` 이 가격 1 을 만들지 않게 막는다.
 */
function tradeNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function readSpotTrades(rows: unknown, base: string): SpotTradesRead {
  if (!Array.isArray(rows)) {
    return { trades: [], unreadable: null, total: 0,
      reason: '체결 내역을 읽지 못했습니다 — 거래가 없다는 뜻이 아닙니다' };
  }
  // 기초자산을 모르면 **수수료가 수량을 줄였는지** 판단할 수 없다.
  // `computeCostBasis` 는 `commissionAsset === baseAsset` 일 때만 받은
  // 수량에서 수수료를 뺀다 — 그 비교를 할 수 없으면 보유가 틀린다.
  const baseAsset = String(base ?? '').trim().toUpperCase();
  if (!baseAsset) {
    return { trades: [], unreadable: null, total: rows.length,
      reason: '기초자산 이름이 비어 있어 수수료가 수량을 줄였는지 판단할 수 없습니다' };
  }

  const read: { row: SpotTradeRow; id: number | null; at: number }[] = [];
  let unreadable = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r == null || typeof r !== 'object') { unreadable++; continue; }
    const o = r as Record<string, unknown>;
    // **`!!o.isBuyer` 로 읽지 않는다.** 칸이 없는 것은 매도가 아니다.
    if (typeof o.isBuyer !== 'boolean') { unreadable++; continue; }
    const time = tradeNum(o.time);
    const qty = tradeNum(o.qty);
    const price = tradeNum(o.price);
    const commission = tradeNum(o.commission);
    const asset = typeof o.commissionAsset === 'string' ? o.commissionAsset.trim().toUpperCase() : '';
    if (time == null || time <= 0) { unreadable++; continue; }
    if (qty == null || qty <= 0) { unreadable++; continue; }
    if (price == null || price <= 0) { unreadable++; continue; }
    // 수수료 0 은 정상이다(면제·프로모션). 음수와 못 읽은 것만 거부한다.
    if (commission == null || commission < 0) { unreadable++; continue; }
    if (!asset) { unreadable++; continue; }
    read.push({
      row: { time, isBuyer: o.isBuyer, qty, price, commission, commissionAsset: asset, baseAsset },
      id: tradeNum(o.id), at: i,
    });
  }

  if (unreadable > 0) {
    return { trades: [], unreadable, total: rows.length,
      reason: `체결 ${unreadable}건을 읽지 못해 평균 매수가를 내지 않았습니다`
            + ' — 일부로 낸 평균 원가는 평균 원가가 아닙니다' };
  }

  // 같은 밀리초에 분할 체결이 여럿 올 수 있다. 그때는 거래소가 올려 주는
  // `id` 로 가른다 — 같은 ms 의 매수와 매도는 순서가 원가를 바꾼다.
  // `id` 를 못 읽으면 받은 순서를 유지한다(지어낸 순서를 넣지 않는다).
  const trades = read
    .slice()
    .sort((a, b) => (a.row.time - b.row.time)
      || (a.id != null && b.id != null ? a.id - b.id : 0)
      || (a.at - b.at))
    .map(x => x.row);

  return { trades, unreadable: 0, total: rows.length, reason: '' };
}

/** 체결을 하나라도 못 읽었으면 평균 매수가는 **모름**이다 */
export function spotTradesKnown(read: SpotTradesRead | null | undefined): boolean {
  if (read == null) return false;
  return read.unreadable === 0;
}

export function buildWalletTree(spot: SpotWallet, futures: FuturesWallet): WalletTree {
  // ── 현물 평가액 ──
  // 가격을 못 매긴 자산이 있으면 **총액을 만들지 않는다.** 이름만 남기고
  // 숫자를 내면, 화면에는 "총자산 10,000"이 뜨는데 실제로는 값을 모르는
  // 코인이 더 있는 상태가 된다. 그건 틀린 총자산이다.
  let spotKnownValueUsd: number | null = null;
  const unpriced: string[] = [];
  if (spot.ok) {
    let sum = 0;
    for (const a of spot.assets) {
      if (a.valueUsd == null || !Number.isFinite(a.valueUsd)) { unpriced.push(a.asset); continue; }
      sum += a.valueUsd;
    }
    spotKnownValueUsd = Number.isFinite(sum) ? Number(sum.toFixed(8)) : null;
  }
  const spotValueUsd = spot.ok && unpriced.length === 0 ? spotKnownValueUsd : null;

  // 미실현손익을 못 읽었으면 순자산도 모른다. 0으로 두면 포지션이
  // 열려 있는 계좌의 순자산이 지갑잔고와 같아진다.
  const futuresEquitySum = futures.ok && futures.unrealizedPnl != null
    ? futures.walletBalance + futures.unrealizedPnl
    : null;
  const futuresEquity = futuresEquitySum != null && Number.isFinite(futuresEquitySum)
    ? Number(futuresEquitySum.toFixed(8)) : null;

  // 한쪽이라도 모르면 합계를 내지 않는다. 반쪽 합계는 틀린 합계다.
  const totalSum = spotValueUsd != null && futuresEquity != null
    ? spotValueUsd + futuresEquity
    : null;
  const totalUsd = totalSum != null && Number.isFinite(totalSum) ? totalSum : null;

  return {
    spot, futures,
    spotValueUsd,
    spotKnownValueUsd,
    spotUnpriced: unpriced,
    futuresEquity,
    totalUsd,
    // 현물 USDT를 여기 더하지 않는다. 이 한 줄이 이 파일의 존재 이유다.
    futuresUsableMargin: futures.ok ? futures.availableMargin : null,
    needsTransferUsd: spot.ok ? spot.usdt : 0,
  };
}

/**
 * 이 금액으로 선물 주문을 낼 수 있는가.
 *
 * 현물에 돈이 아무리 많아도 선물 증거금이 부족하면 못 낸다.
 * 그 사실을 계산이 아니라 문장으로 돌려준다 — 숫자만 주면 호출자가
 * 또 자기 방식으로 합친다.
 */
export interface MarginCheck {
  ok: boolean;
  reason?: string;
  /** 부족분. 이체하면 되는 금액 */
  shortfallUsd?: number;
}

export function canOpenFutures(tree: WalletTree, requiredMarginUsd: number): MarginCheck {
  // 모양이 다른 응답이 와도 **화면이 죽지 않게** 한다.
  //
  // 예전에는 `tree.futures.ok`를 바로 읽었다. `/api/wallets`가 예전 모양을
  // 돌려주거나(배포 중 버전이 섞일 때) 오류 객체를 주면 여기서 TypeError가
  // 나고, 이 함수는 주문판 렌더 중에 불리므로 **터미널 전체가 흰 화면**이
  // 된다. 증거금을 모르는 것과 화면이 사라지는 것은 전혀 다른 문제다.
  if (!tree || typeof tree !== 'object' || !(tree as any).futures) {
    return { ok: false, reason: '지갑 정보를 읽지 못해 주문 가능 여부를 알 수 없습니다' };
  }
  if (tree.futures.ok !== true) {
    return { ok: false, reason: '선물 지갑을 확인하지 못해 주문 가능 여부를 알 수 없습니다' };
  }
  if (!Number.isFinite(requiredMarginUsd) || requiredMarginUsd <= 0) {
    return { ok: false, reason: '필요 증거금이 유효하지 않습니다' };
  }

  const avail = tree.futures.availableMargin;
  if (requiredMarginUsd <= avail) return { ok: true };

  const shortfall = requiredMarginUsd - avail;
  const inSpot = tree.spot?.ok ? tree.spot.usdt : 0;

  // 현물에 돈이 있다는 사실은 알려주되, 그것이 증거금이 아니라는 것도 같이 말한다.
  const hint = inSpot >= shortfall
    ? ` 현물 지갑에 ${inSpot.toFixed(2)} USDT가 있습니다 — 선물로 이체해야 사용됩니다.`
    : '';

  return {
    ok: false,
    shortfallUsd: shortfall,
    reason: `선물 증거금이 ${shortfall.toFixed(2)} USDT 부족합니다 ` +
            `(가용 ${avail.toFixed(2)} / 필요 ${requiredMarginUsd.toFixed(2)}).${hint}`,
  };
}

/**
 * 현물 자산을 큰 것부터. 0인 것은 이미 걸러진 상태를 가정한다.
 *
 * 비중은 **값을 매길 수 있는 자산 안에서만** 낸다. 못 매긴 자산을
 * 분모에서 빼지 않으면 비중 합이 100%를 넘거나 모자란다.
 */
export function spotAllocation(spot: SpotWallet): { asset: string; valueUsd: number; pct: number }[] {
  if (!spot.ok) return [];
  const priced = spot.assets.filter(a => a.valueUsd != null && Number.isFinite(a.valueUsd)) as (SpotAsset & { valueUsd: number })[];
  const total = priced.reduce((s, a) => s + a.valueUsd, 0);
  if (!Number.isFinite(total) || total <= 0) return [];
  return priced
    .map(a => ({ asset: a.asset, valueUsd: a.valueUsd, pct: (a.valueUsd / total) * 100 }))
    .sort((a, b) => b.valueUsd - a.valueUsd);
}

/** 조회 실패를 나타내는 값. 0으로 채운 지갑과 구분된다 */
export const SPOT_UNAVAILABLE: SpotWallet = { ok: false, assets: [], usdt: 0 };
export const FUTURES_UNAVAILABLE: FuturesWallet = {
  ok: false, walletBalance: 0, availableMargin: 0,
  // **0이 아니라 null이다.** 조회 실패를 '손익 0'으로 읽지 않는다.
  positionsOk: false, positionMargin: null, unrealizedPnl: null,
};
