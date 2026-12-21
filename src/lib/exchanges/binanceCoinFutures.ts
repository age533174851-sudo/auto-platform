// src/lib/exchanges/binanceCoinFutures.ts
//
// Binance COIN-M(코인 마진) 선물 클라이언트 — dapi.
//
// USDT-M(fapi)과 파일을 나눈 이유
// ───────────────────────────────
// 호스트가 다르고(dapi vs fapi), 수량 단위가 다르고(계약 vs 코인),
// 증거금 통화가 다르다(BTC vs USDT). 한 파일에서 baseUrl만 바꿔 쓰면
// 언젠가 fapi 함수로 COIN-M 주문을 내거나 그 반대가 된다.
//
// 실수하면 어떻게 되나: BTCUSDT(USDⓈ-M)로 계약 수량 3을 보내면 3 BTC
// 주문이 된다. 반대로 BTCUSD_PERP에 0.003을 보내면 소수 계약이라 거부된다.
// 전자는 사고고 후자는 그나마 거부다.
import { createHmac } from 'crypto';
import { numOrNull } from '../engine/orderFillFacts';
import { parseLossless, parseErrorBody } from './losslessJson';

const DAPI = 'https://dapi.binance.com';
const DAPI_TESTNET = 'https://testnet.binancefuture.com';

function base(testnet: boolean): string {
  return testnet ? DAPI_TESTNET : DAPI;
}

function sign(query: string, secret: string): string {
  return createHmac('sha256', secret).update(query).digest('hex');
}

async function dapiSigned(
  method: 'GET' | 'POST' | 'DELETE',
  path: string, key: string, secret: string, testnet: boolean,
  params: Record<string, string | number> = {},
): Promise<any> {
  const qs = new URLSearchParams({
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    timestamp: String(Date.now()),
    recvWindow: '5000',
  });
  qs.set('signature', sign(qs.toString(), secret));

  const url = `${base(testnet)}${path}?${qs}`;
  const r = await fetch(url, {
    method,
    headers: { 'X-MBX-APIKEY': key },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) {
    const err = parseErrorBody(await r.text());
    throw new Error(err.msg || `HTTP ${r.status}`);
  }
  return parseLossless(await r.text());
}

/**
 * 계약 사양. **contractSize를 여기서만 얻는다.**
 * 못 받으면 null이고, 호출자는 추측하지 않고 멈춰야 한다.
 */
export async function getCoinMContractSize(
  symbol: string, testnet = false,
): Promise<number | null> {
  try {
    const r = await fetch(`${base(testnet)}/dapi/v1/exchangeInfo`,
      { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const d = parseLossless(await r.text());
    const s = (d.symbols || []).find((x: any) =>
      String(x.symbol).toUpperCase() === symbol.toUpperCase());
    const v = Number(s?.contractSize);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch { return null; }
}

/** Mark Price. 청산 판단은 마지막 체결가가 아니라 이 값으로 한다 */
export async function getCoinMMarkPrice(
  symbol: string, testnet = false,
): Promise<number | null> {
  try {
    const r = await fetch(`${base(testnet)}/dapi/v1/premiumIndex?symbol=${symbol}`,
      { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const d = parseLossless(await r.text());
    const row = Array.isArray(d) ? d[0] : d;
    const v = parseFloat(row?.markPrice);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

export interface CoinMBalance {
  asset: string;
  /** 지갑 잔고 — **코인 단위**다 */
  balance: number;
  availableBalance: number;
  unrealizedPnl: number;
}

/**
 * COIN-M 지갑. 코인별로 따로 있다 — BTC 잔고와 ETH 잔고는 서로 못 쓴다.
 * USDT-M 지갑과도 완전히 별개다.
 */
/**
 * COIN-M 서버 시각 (epoch ms). 못 읽으면 null.
 *
 * fapi(USDⓈ-M)나 api(현물)의 시각을 쓰지 않는 이유: 호스트가 다르다.
 * 이 파일이 base()를 따로 두는 것과 같은 이유다 — 다른 호스트에 물어본
 * 시각으로 이 호스트의 recvWindow를 판정하면 그건 다른 값을 재는 것이다.
 */
export async function getCoinMServerTime(testnet = false): Promise<number | null> {
  try {
    const r = await fetch(`${base(testnet)}/dapi/v1/time`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const d = parseLossless(await r.text());
    const t = Number(d?.serverTime);
    return Number.isFinite(t) && t > 0 ? t : null;
  } catch { return null; }
}

export async function getCoinMBalances(
  key: string, secret: string, testnet = false,
): Promise<{ success: boolean; balances: CoinMBalance[]; message?: string }> {
  try {
    const d = await dapiSigned('GET', '/dapi/v1/balance', key, secret, testnet);
    const balances = (Array.isArray(d) ? d : [])
      .map((b: any) => ({
        asset: String(b.asset),
        balance: Number(b.balance) || 0,
        availableBalance: Number(b.availableBalance) || 0,
        unrealizedPnl: Number(b.crossUnPnl) || 0,
      }))
      .filter(b => b.balance !== 0 || b.availableBalance !== 0);
    return { success: true, balances };
  } catch (e: any) {
    return { success: false, balances: [], message: e?.message || 'COIN-M 잔고 조회 실패' };
  }
}

export interface CoinMPosition {
  symbol: string;
  /** 계약 수. 부호 있음 (롱 +, 숏 −) */
  contracts: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number;
  leverage: number;
  marginType: string;
  /** 미실현 손익 — **코인 단위** */
  unrealizedPnlCoin: number;
}

/**
 * **계약 수를 못 읽으면 0이 아니라 `null`이다.**
 *
 *   `Number('bad')`는 `NaN`이고 `NaN || 0`은 **0**이다. 그래서 깨진 본문이
 *   "포지션 없음"이라는 **가짜 관측**이 된다. 그 0은 라우트를 거쳐
 *   `existingPositionQty: 0`이 되고, `preTradeChecklist`는 그걸 보고
 *   보호 주문 점검을 **PASS로 적는다**:
 *
 *       if (existingPositionQty != null && Math.abs(…) === 0) {
 *         push(PROTECTIVE_ORDER, 'pass', '열린 포지션이 없어 …');
 *
 *   열려 있는 포지션에 손절이 하나도 없어도 통과한다. CLAUDE.md의
 *   "UNKNOWN을 0으로 적지 않는다"와 "증거 없이 PASS를 적지 않는다"를
 *   한 번에 밟는 자리다.
 *
 *   `parseFloat`이 아니라 `Number`를 쓴다 — `parseFloat('3XYZ')`는 3을
 *   주지만 그건 우리가 이해한 본문이 아니다.
 */
function coinMQtyOrNull(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export async function getCoinMPositions(
  key: string, secret: string, testnet = false,
): Promise<{
  success: boolean; positions: CoinMPosition[]; message?: string;
  /**
   * 계약 수를 못 읽어 **목록에서 빠진** 심볼.
   *
   *   `message`만 두면 안 된다 — 검수에서 드러난 그대로, 상위 계좌 API는
   *   성공 응답에 `message`를 싣지 않아 경고가 **경계에서 소실됐다.**
   *   부르는 쪽이 `positionsReadable`을 내릴 수 있도록 **셀 수 있는
   *   형태**로 돌려준다. 사람이 읽는 문장과 기계가 보는 값을 분리한다.
   */
  unreadable: string[];
}> {
  try {
    const d = await dapiSigned('GET', '/dapi/v1/positionRisk', key, secret, testnet);
    /** 계약 수를 못 읽은 심볼. **조용히 버리지 않는다** */
    const unreadable: string[] = [];
    const positions = (Array.isArray(d) ? d : [])
      .map((p: any) => {
        const contracts = coinMQtyOrNull(p.positionAmt);
        if (contracts === null) {
          unreadable.push(String(p?.symbol ?? '(심볼 미상)'));
          return null;
        }
        return {
          symbol: String(p.symbol),
          contracts,
          entryPrice: Number(p.entryPrice) || 0,
          markPrice: Number(p.markPrice) || 0,
          liquidationPrice: Number(p.liquidationPrice) || 0,
          leverage: Number(p.leverage) || 0,
          marginType: String(p.marginType || ''),
          unrealizedPnlCoin: Number(p.unRealizedProfit) || 0,
        };
      })
      .filter((p): p is CoinMPosition => p != null)
      .filter(p => Math.abs(p.contracts) > 0);
    // 옛 코드는 못 읽은 줄을 0으로 적었고, 그 0이 `|contracts| > 0`
    // 필터에 걸려 **목록에서 사라졌다.** 보유 중인 포지션이 화면에서
    // 없어지는 것이다. 지우는 것은 같지만 **사유를 남긴다.**
    return unreadable.length > 0
      ? { success: true, positions, unreadable,
          message: `계약 수를 읽지 못한 포지션이 있습니다 — ${unreadable.join(', ')} `
                 + '(거래소에서 직접 확인하세요. 목록에 없다고 포지션이 없는 것이 아닙니다)' }
      : { success: true, positions, unreadable };
  } catch (e: any) {
    return { success: false, positions: [], unreadable: [],
      message: e?.message || 'COIN-M 포지션 조회 실패' };
  }
}

/**
 * 계약 하나의 위험 정보. **수량이 0이어도 돌려준다.**
 *
 * `getCoinMPositions`는 `contracts !== 0`으로 걸러낸다. 목록에는 맞지만
 * **신규 진입 심볼이 목록에 없어서** 마진 모드·배율·청산가를 확인할 수 없다.
 * USDⓈ-M에서 겪은 것과 같은 함정이다(`getSymbolPositionRisk`를 따로 만든 이유):
 * 그때는 마진 모드가 unknown이 되어 모든 첫 주문이 막혔다.
 *
 * 못 읽으면 null이다 — 호출자는 추측하지 않고 멈춰야 한다.
 */
export async function getCoinMSymbolRisk(
  key: string, secret: string, symbol: string, testnet = false,
): Promise<CoinMPosition | null> {
  try {
    const d = await dapiSigned('GET', '/dapi/v1/positionRisk', key, secret, testnet, { symbol });
    // **이 계약의 줄만** 본다. 아래 "수량 있는 줄 먼저" 검색이 심볼을 보지
    // 않아, 응답에 다른 계약(ETHUSD_PERP 5계약)이 섞이면 BTCUSD_PERP를
    // 물었는데 ETH 줄이 돌아왔다 — 그 수량·방향이 보호 주문 점검, 청산가
    // 재확인, `closeCoinMPosition`의 되돌리기 주문으로 그대로 흘렀다.
    // (dapi positionRisk의 공식 파라미터는 `marginAsset`·`pair`라 `symbol`이
    // 걸러 준다고 기대할 수 없다.) 이 계약의 줄이 없으면 null — 모름이다.
    const want = symbol.toUpperCase();
    const rows = (Array.isArray(d) ? d : [d])
      .filter((p: any) => String(p?.symbol || '').toUpperCase() === want);
    // 헤지 모드에서는 같은 심볼이 LONG/SHORT 두 행으로 온다. 수량이 있는 행을
    // 먼저 고르고, 없으면 첫 행(설정값만 있는 행)을 쓴다.
    //
    // **열린 행은 읽을 수 있는 수량으로만 고른다.** 옛 코드도 결과가
    // 같았지만 이유가 달랐다 — `Number('bad') || 0`이 0이라 깨진 행이
    // "닫힌 행"으로 보였고, 그 뒤 심볼 대조에서 **다시 뽑혀** 수량 0으로
    // 내려왔다.
    const row = rows.find((p: any) => {
      const a = coinMQtyOrNull(p?.positionAmt);
      return a !== null && Math.abs(a) > 0;
    }) ?? rows.find((p: any) => String(p?.symbol || '').toUpperCase() === symbol.toUpperCase());
    if (!row) return null;
    const contracts = coinMQtyOrNull(row.positionAmt);
    // 못 읽었으면 **관측이 아니다.** 호출자는 null을 '모름'으로 읽고
    // 멈춘다 (이 함수의 주석이 약속한 그대로다).
    if (contracts === null) return null;
    return {
      symbol: String(row.symbol),
      contracts,
      entryPrice: Number(row.entryPrice) || 0,
      markPrice: Number(row.markPrice) || 0,
      // 0은 거래소가 주지 않은 것이다. 0을 청산가로 쓰면 청산거리가 100%로 계산된다.
      liquidationPrice: Number(row.liquidationPrice) || 0,
      leverage: Number(row.leverage) || 0,
      marginType: String(row.marginType || ''),
      unrealizedPnlCoin: Number(row.unRealizedProfit) || 0,
    };
  } catch { return null; }
}

/**
 * 손절 주문(STOP_MARKET · 전량 청산).
 *
 * `workingType: 'MARK_PRICE'` — 마지막 체결가로 트리거하면 얇은 호가에서
 * 잘못 터진다. USDⓈ-M 경로가 같은 값을 쓰는 것과 같은 이유다.
 *
 * `closePosition: 'true'`라 수량을 보내지 않는다. 부분 청산이 아니라 '이
 * 포지션을 닫는다'는 주문이므로, 이후 포지션이 늘거나 줄어도 따라간다 —
 * 계약 수를 적어 두면 그 수량만 닫히고 나머지는 보호 없이 남는다.
 */
export async function placeCoinMStop(
  key: string, secret: string,
  opts: { symbol: string; stopSide: 'BUY' | 'SELL'; stopPrice: number; clientOrderId?: string },
  testnet = false,
): Promise<{ success: boolean; orderId?: number; message: string }> {
  if (!Number.isFinite(opts.stopPrice) || opts.stopPrice <= 0) {
    return { success: false, message: `손절가가 유효하지 않습니다 (${opts.stopPrice})` };
  }
  try {
    const params: Record<string, string | number> = {
      symbol: opts.symbol.toUpperCase(),
      side: opts.stopSide,
      type: 'STOP_MARKET',
      stopPrice: opts.stopPrice,
      closePosition: 'true',
      workingType: 'MARK_PRICE',
    };
    if (opts.clientOrderId) params.newClientOrderId = opts.clientOrderId;
    const d = await dapiSigned('POST', '/dapi/v1/order', key, secret, testnet, params);
    return { success: true, orderId: d?.orderId, message: '손절 설정' };
  } catch (e: any) {
    return { success: false, message: `손절 설정 실패: ${e?.message || e}` };
  }
}

/**
 * 계약 하나의 포지션을 전량 닫는다 (비상 회수용).
 *
 * 손절을 붙이지 못했을 때 방금 연 포지션을 되돌리는 데 쓴다 —
 * USDⓈ-M·Gate 경로가 같은 상황에서 하는 것과 같다(감사 지적 3번).
 *
 * MARKET에는 `closePosition`을 쓸 수 없어 수량을 보내야 한다. 그 수량은
 * **거래소에서 읽은 현재 계약 수**다. 우리가 방금 보낸 수량을 쓰면 부분
 * 체결이었을 때 남지 않은 수량까지 닫으려 해 거부된다.
 */
export async function closeCoinMPosition(
  key: string, secret: string, symbol: string, testnet = false,
): Promise<{ success: boolean; message: string }> {
  try {
    const pos = await getCoinMSymbolRisk(key, secret, symbol, testnet);
    if (!pos) {
      return { success: false,
        message: '포지션을 읽지 못해 되돌리지 못했습니다 — 거래소에서 직접 확인하세요' };
    }
    const contracts = Math.abs(pos.contracts);
    if (!contracts) return { success: true, message: '이미 포지션이 없습니다' };

    const r = await placeCoinMOrder(key, secret, {
      symbol,
      // 롱(+)이면 SELL로, 숏(−)이면 BUY로 닫는다
      side: pos.contracts > 0 ? 'SELL' : 'BUY',
      type: 'MARKET',
      contracts,
      reduceOnly: true,
    }, testnet);
    return r.success
      ? { success: true, message: `포지션 전량 종료 (${contracts}계약)` }
      : { success: false, message: `종료 실패: ${r.message}` };
  } catch (e: any) {
    return { success: false, message: `종료 실패: ${e?.message || e}` };
  }
}

export async function setCoinMLeverage(
  key: string, secret: string, symbol: string, leverage: number, testnet = false,
): Promise<{ success: boolean; message?: string }> {
  try {
    await dapiSigned('POST', '/dapi/v1/leverage', key, secret, testnet, { symbol, leverage });
    return { success: true };
  } catch (e: any) {
    return { success: false, message: e?.message || '레버리지 설정 실패' };
  }
}

export async function setCoinMMarginType(
  key: string, secret: string, symbol: string,
  marginType: 'ISOLATED' | 'CROSSED', testnet = false,
): Promise<{ success: boolean; message?: string; code?: number }> {
  try {
    await dapiSigned('POST', '/dapi/v1/marginType', key, secret, testnet, { symbol, marginType });
    return { success: true };
  } catch (e: any) {
    const msg = String(e?.message || '');
    // -4046: 이미 그 마진 타입이다 — 실패가 아니다
    if (/-4046|No need to change/i.test(msg)) return { success: true };
    return { success: false, message: msg || '마진 타입 설정 실패' };
  }
}

export interface CoinMOrderResult {
  success: boolean;
  orderId?: number;
  /**
   * 체결된 계약 수. **모르면 null이다.**
   *
   * 예전에는 `Number(d.executedQty) || 0`이었다. 응답에 수량이 없으면
   * 0이 되고, 호출자는 그 0을 "체결 0"이라는 **사실**로 읽는다. 모른
   * 것과 0인 것은 다르다.
   */
  filledContracts?: number | null;
  /**
   * 평균 체결가. **모르면 null이다.**
   *
   * 예전에는 `parseFloat(d.avgPrice || d.price || '0')`이었다. 미체결
   * 주문의 `avgPrice`는 `'0'`이므로 **지정가(`d.price`)가 체결가로**
   * 적혔다. 0보다 나쁘다 — 그럴듯해 보여서 아무도 의심하지 않는다.
   * 그 값으로 증거금까지 계산됐다.
   */
  avgPrice?: number | null;
  /** 거래소가 돌려준 주문 상태 원문 (NEW·PARTIALLY_FILLED·FILLED…) */
  exchangeStatus?: string | null;
  message?: string;
}

/**
 * 거래소 응답에서 체결 사실만 읽는다. 없는 값을 지어내지 않는다.
 *
 * **내보내는 이유**: 내보내지 않았더니 시험을 붙일 수 없었고, 변이
 * 하나(`avgPrice || price || '0'` 복원)가 시험·검사기 **양쪽을 다
 * 빠져나갔다.** 순수 함수의 결함을 grep 규칙 하나로만 막으면, 그
 * 규칙이 문법 한 글자(`d?.avgPrice`)에 비껴간다.
 */
export function coinMFillOf(d: any): {
  filledContracts: number | null; avgPrice: number | null; exchangeStatus: string | null;
} {
  const st = d?.status == null || String(d.status).trim() === ''
    ? null : String(d.status).trim().toUpperCase();
  return {
    // `Number(null)`은 0이다. 그 함정을 어댑터마다 다시 쓰지 않는다.
    filledContracts: numOrNull(d?.executedQty),
    // 미체결 주문의 avgPrice는 '0'이다. 그것을 가격으로 적지 않는다.
    avgPrice: numOrNull(d?.avgPrice, { positive: true }),
    exchangeStatus: st,
  };
}

/**
 * COIN-M 주문.
 *
 * **quantity는 계약 수다.** 코인 개수가 아니다. 이 함수는 정수만 받는다 —
 * 소수를 받으면 거래소가 거부하지만, 그 전에 여기서 막는 편이
 * "왜 거부됐는지"가 분명하다.
 */
export async function placeCoinMOrder(
  key: string, secret: string,
  opts: {
    symbol: string;
    side: 'BUY' | 'SELL';
    type: 'MARKET' | 'LIMIT';
    contracts: number;
    price?: number;
    reduceOnly?: boolean;
    clientOrderId?: string;
  },
  testnet = false,
): Promise<CoinMOrderResult> {
  if (!Number.isInteger(opts.contracts) || opts.contracts <= 0) {
    return { success: false, message: `계약 수는 양의 정수여야 합니다 (받은 값 ${opts.contracts})` };
  }

  try {
    // ── 멱등 확인 ──
    // clientOrderId가 있으면 먼저 거래소에 물어본다. 응답을 못 받고
    // 재시도했을 때 같은 주문이 두 번 나가는 것을 막는다.
    if (opts.clientOrderId) {
      const existing = await findCoinMOrderByClientId(
        key, secret, opts.symbol, opts.clientOrderId, testnet);
      if (existing) {
        // 상태를 그대로 올린다. 여기는 상태를 **보지 않고** success를
        // 돌려줬다 — 취소·거절로 끝난 기존 주문도 성공으로 읽혔다.
        const f = coinMFillOf(existing);
        return {
          success: true, orderId: existing.orderId,
          filledContracts: f.filledContracts,
          avgPrice: f.avgPrice,
          exchangeStatus: f.exchangeStatus,
          message: '거래소에 이미 존재하는 주문 — 재전송하지 않음'
            + ` (거래소 상태 ${f.exchangeStatus ?? '불명'})`,
        };
      }
    }

    const params: Record<string, string | number> = {
      symbol: opts.symbol,
      side: opts.side,
      type: opts.type,
      quantity: opts.contracts,
    };
    if (opts.type === 'LIMIT') {
      if (!opts.price || opts.price <= 0) return { success: false, message: 'LIMIT은 가격이 필요합니다' };
      params.price = opts.price;
      params.timeInForce = 'GTC';
    }
    if (opts.reduceOnly) params.reduceOnly = 'true';
    if (opts.clientOrderId) params.newClientOrderId = opts.clientOrderId;

    const d = await dapiSigned('POST', '/dapi/v1/order', key, secret, testnet, params);
    const f = coinMFillOf(d);
    return {
      success: true,
      orderId: d.orderId,
      filledContracts: f.filledContracts,
      avgPrice: f.avgPrice,
      exchangeStatus: f.exchangeStatus,
    };
  } catch (e: any) {
    return { success: false, message: e?.message || 'COIN-M 주문 실패' };
  }
}

/** clientOrderId로 기존 주문 조회. 재시도 전 중복 확인용 */
export async function findCoinMOrderByClientId(
  key: string, secret: string, symbol: string, clientOrderId: string, testnet = false,
): Promise<any | null> {
  try {
    const d = await dapiSigned('GET', '/dapi/v1/order', key, secret, testnet,
      { symbol, origClientOrderId: clientOrderId });
    return d?.orderId ? d : null;
  } catch (e: any) {
    // -2013 "Order does not exist" 는 '없음'이다. 그 외 오류는 판단 불가라
    // 던져서 호출자가 재전송하지 않게 한다.
    if (/-2013|does not exist|Unknown order/i.test(String(e?.message || ''))) return null;
    throw e;
  }
}

export async function getCoinMOpenOrders(
  key: string, secret: string, testnet = false, symbol?: string,
): Promise<any[]> {
  const d = await dapiSigned('GET', '/dapi/v1/openOrders', key, secret, testnet,
    symbol ? { symbol } : {});
  return Array.isArray(d) ? d : [];
}
