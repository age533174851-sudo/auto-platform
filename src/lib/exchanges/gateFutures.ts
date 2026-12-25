// src/lib/exchanges/gateFutures.ts
// Gate.io USDT-M 선물 어댑터 (서버 전용)
// 테스트넷 우선. 서명은 Gate v4 규격: 본문 SHA-512 해시 + HMAC-SHA512 서명.
// 주문 식별자(text)는 Gate 규격상 't-' 접두사가 필요하다 → clientOrderId 추적에 사용.
import { createHmac, createHash } from 'crypto';
import { parseLossless, venueIdOf } from './losslessJson';

const LIVE_BASE = 'https://api.gateio.ws';
const TESTNET_BASE = 'https://api-testnet.gateapi.io';

export function gateBase(testnet: boolean): string {
  return testnet ? TESTNET_BASE : LIVE_BASE;
}

// ── 서명 ─────────────────────────────────────────────
export function signGateV4(method: string, path: string, qs: string, body: string, secret: string, ts: string): string {
  const bodyHash = createHash('sha512').update(body).digest('hex');
  const payload = `${method.toUpperCase()}\n${path}\n${qs}\n${bodyHash}\n${ts}`;
  return createHmac('sha512', secret).update(payload).digest('hex');
}

function authHeaders(method: string, path: string, qs: string, body: string, key: string, secret: string) {
  const ts = Math.floor(Date.now() / 1000).toString();
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    KEY: key,
    Timestamp: ts,
    SIGN: signGateV4(method, path, qs, body, secret, ts),
  };
}

export async function gateReq<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  opts: { key?: string; secret?: string; qs?: string; body?: any; testnet?: boolean; timeoutMs?: number } = {}
): Promise<T> {
  const { key, secret, qs = '', body, testnet = true, timeoutMs = 10000 } = opts;
  const bodyStr = body ? JSON.stringify(body) : '';
  const url = `${gateBase(testnet)}${path}${qs ? '?' + qs : ''}`;

  const headers: Record<string, string> = key && secret
    ? authHeaders(method, path, qs, bodyStr, key, secret)
    : { 'Content-Type': 'application/json', Accept: 'application/json' };

  const res = await fetch(url, {
    method,
    headers,
    body: bodyStr || undefined,
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  });

  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { const j = JSON.parse(text); msg = j.message || j.label || text; } catch {}
    throw new Error(`Gate ${res.status}: ${msg}`);
  }
  // ── **주문 번호를 숫자로 읽지 않는다** ──
  //
  // Gate의 주문 id는 스키마상 int64다. 실제로 받은 값이 이랬다:
  //
  //   2089209928026685400
  //   2089209928399978500
  //
  // Number.MAX_SAFE_INTEGER(9007199254740991)를 300배 넘게 벗어나서,
  // `JSON.parse`가 만든 순간 마지막 자릿수가 반올림됐다. 그 번호를
  // DB에 저장하고, 소유 판정은 **같은 틀린 값끼리** 비교하니 통과하고,
  // 취소는 틀린 번호로 나가 `400 No order found with the given ID`가
  // 돌아왔다. 포지션은 0인데 조건부 주문 2건이 그대로 남은 이유다.
  //
  // `JSON.parse` 뒤에 `String(obj.id)`로 바꾸는 것은 복구가 아니다 —
  // 그때는 이미 자릿수가 사라졌다. **파싱 시점에** 잡아야 한다.
  return text ? parseLossless<T>(text) : ({} as T);
}

// ── 공개 시세 (서명 불필요) ──────────────────────────
export interface GateTicker { contract: string; last: string; mark_price?: string; index_price?: string; funding_rate?: string; volume_24h?: string }

export async function getTickerGateFutures(contract: string, testnet = true): Promise<GateTicker | null> {
  const list = await gateReq<GateTicker[]>('GET', '/api/v4/futures/usdt/tickers', { qs: `contract=${contract}`, testnet });
  return Array.isArray(list) && list.length ? list[0] : null;
}

/**
 * 봉. **서명이 필요 없다.**
 *
 * 청산 감시의 트레일링·본전이동이 이 값으로 정해진다. 예전에는 이
 * 함수가 없어서 Gate 포지션도 바이낸스 봉으로 계산했다 — 심볼 표기가
 * 달라 조회가 실패했고, 그 실패가 "이번 주기 건너뜀"이 되어 **트레일링이
 * 영원히 안 돌았다.**
 *
 * Gate는 배열이 아니라 객체로 준다: `{ t, o, h, l, c, v }`.
 * `from`은 **초 단위**다(바이낸스는 밀리초다).
 */
export interface GateCandle { t: number; o: string; h: string; l: string; c: string; v?: number }

export async function getCandlesGateFutures(
  contract: string,
  fromSec: number,
  opts: { interval?: string; limit?: number; testnet?: boolean; timeoutMs?: number } = {},
): Promise<GateCandle[]> {
  const { interval = '15m', limit = 500, testnet = true, timeoutMs = 10_000 } = opts;
  const qs = `contract=${encodeURIComponent(contract)}`
    + `&from=${Math.floor(fromSec)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
  const rows = await gateReq<GateCandle[]>('GET', '/api/v4/futures/usdt/candlesticks',
    { qs, testnet, timeoutMs });
  return Array.isArray(rows) ? rows : [];
}

// ── 계좌 조회 (서명 필요) ────────────────────────────
export interface GateFuturesAccount { total: string; available: string; unrealised_pnl?: string; currency?: string }

export async function getAccountGateFutures(key: string, secret: string, testnet = true): Promise<GateFuturesAccount> {
  return gateReq<GateFuturesAccount>('GET', '/api/v4/futures/usdt/accounts', { key, secret, testnet });
}

/**
 * Gate 계좌가 **단방향인가 헤지(듀얼) 모드인가.**
 *
 * Gate는 계좌 단위 설정이고 `accounts` 응답의 `in_dual_mode`에 들어 있다.
 * 바이낸스와 같은 이유로 필요하다 — 앱은 롱·숏을 따로 보여주는데 거래소가
 * 단방향이면 두 포지션이 하나로 합쳐지고, 그 상태에서 '숏 청산'이 롱까지
 * 줄인다.
 *
 * **못 읽으면 null이다.** 추측하지 않는다.
 */
export async function getPositionModeGateFutures(
  key: string, secret: string, testnet = true,
): Promise<{ mode: 'ONE_WAY' | 'HEDGE' | null; error: string | null }> {
  try {
    const a = await getAccountGateFutures(key, secret, testnet);
    const dual = (a as any)?.in_dual_mode;
    if (dual === true || dual === 'true') return { mode: 'HEDGE', error: null };
    if (dual === false || dual === 'false') return { mode: 'ONE_WAY', error: null };
    // 칸이 아예 없는 것도 '모름'이다. 없으면 단방향이라고 치면, 헤지
    // 계좌에서 청산이 엉뚱한 쪽을 줄인다.
    return { mode: null, error: 'in_dual_mode 칸이 응답에 없습니다' };
  } catch (e: any) {
    return { mode: null, error: e?.message || String(e) };
  }
}

/**
 * Gate 응답의 수치 한 칸. **읽히지 않으면 null이고, 그건 0이 아니다.**
 *
 * `Number()`를 그대로 쓰면 `null`·`''`·공백이 전부 0이 된다. 포지션
 * 수량에서 그 0은 "평탄"으로 읽혀 **열린 포지션을 목록에서 지운다.**
 *
 * ⚠ PR #361이 같은 모양의 `gateDecimal`을 원장 쪽에 추가한다. 두 PR이
 *   각자 main에서 갈라져 나왔기 때문이다 — 병합할 때 하나로 합치면 된다.
 */
function gateNum(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// ── 포지션 조회 ──────────────────────────────────────
export interface GatePosition { contract: string; size: number; entry_price: string; leverage: string; unrealised_pnl: string; liq_price?: string }

/**
 * 열린 포지션 목록. **못 읽으면 던진다 — 빈 목록이 아니다.**
 *
 * 왜 빈 배열로 접으면 안 되는가
 * ─────────────────────────────
 * 상위 함수들은 이미 "못 읽음"을 막으려고 만들어져 있다:
 *
 *     try { positions = await getPositionsGateFutures(...) }
 *     catch { return { success: false, remaining: null, ... } }
 *
 * 그런데 조회가 **던지지 않고 빈 배열을 돌려주면** 그 보호가 그대로
 * 지나간다. `positions.length === 0` → `success: true · remaining: 0 ·
 * '포지션 전체 종료 완료'`. 주문은 한 건도 안 나갔는데 전체 종료가
 * 완료로 적힌다. 사람은 정리됐다고 믿고 손을 뗀다.
 *
 * HTTP 오류는 `gateReq`가 이미 던진다. 여기서 막는 것은 **200인데
 * 읽히지 않는 응답**과 **수량을 읽을 수 없는 줄**이다.
 */
export async function getPositionsGateFutures(key: string, secret: string, testnet = true): Promise<GatePosition[]> {
  // ── 이 목록도 쪽으로 나뉜다 ──
  //
  // Gate 문서(`GET /futures/{settle}/positions`):
  //   · `limit` 기본 **100** — "Maximum number of records returned in a single list"
  //   · `offset` — "List offset, starting from 0"
  //   · `holding` — "Return only real positions - true, return all - false"
  //
  // 예전에는 셋 중 아무것도 보내지 않았다. 그러면 서버 기본값 100건만
  // 오고, `holding`이 없으니 **수량 0인 계약까지** 섞여 온다. 예전에
  // 거래한 계약이 쌓이면 그 100칸이 0짜리로 차고 **진짜 열린 포지션이
  // 둘째 쪽으로 밀린다.** 밀린 포지션은 전체 종료에게 보이지 않는다 —
  // 닫지 않은 채 '전체 종료 완료'가 적히는 또 하나의 문이다.
  //
  // `holding=true`로 줄이는 방법도 있지만, 그러면 **서버가 돌려주는
  // 집합 자체가 달라진다.** 여기서는 응답 집합을 그대로 두고 쪽만
  // 넘긴다 — 바꾸는 것이 적을수록 틀릴 자리도 적다.
  const LIMIT = 100;        // 문서상 기본값과 같다 — 작은 계정은 동작이 그대로다
  const MAX_PAGES = 20;     // 최대 2,000줄 (0짜리가 섞이므로 넉넉히)
  const out: GatePosition[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const rows = await gateReq<GatePosition[]>('GET', '/api/v4/futures/usdt/positions', {
      key, secret, testnet, qs: `limit=${LIMIT}&offset=${page * LIMIT}`,
    });
    if (!Array.isArray(rows)) {
      throw new Error('Gate 포지션 응답이 배열이 아닙니다 — 포지션 없음으로 읽지 않습니다');
    }
    for (const p of rows) {
      // `Number(null)`도 `Number('')`도 **0**이다. 그 0은 아래 `!== 0`
      // 필터에서 걸러져 **열린 포지션이 목록에서 사라진다.**
      const size = gateNum((p as any)?.size);
      if (size == null) {
        throw new Error('Gate 포지션 수량을 읽지 못했습니다 — 평탄으로 읽지 않습니다');
      }
      if (size !== 0) out.push(p);
    }
    // 쪽이 `limit`보다 짧다 = 목록의 끝이다. 여기까지가 전부다.
    if (rows.length < LIMIT) return out;
  }
  // 상한까지 모든 쪽이 가득 찼다 = 아직 남았다. 불완전한 목록을
  // "열린 포지션은 이게 전부"로 넘기면 전체 종료가 거짓이 된다.
  throw new Error('Gate 포지션 목록을 끝까지 읽지 못했습니다 — 열린 포지션이 더 있을 수 있습니다');
}

/**
 * Gate 서버 시각 (epoch ms). 못 읽으면 null.
 *
 * 바이낸스의 시각을 쓰지 않는 이유: 다른 회사의 서버다. 시계 오차 검사는
 * "내 시계가 **이 거래소**와 맞는가"이므로, 다른 호스트에 물어본 값으로
 * 판정하면 그건 다른 것을 재는 것이다.
 *
 * 선물 전용 time 엔드포인트가 없어 같은 호스트의 spot/time을 쓴다.
 * 시계는 호스트 단위라 그걸로 충분하다.
 */
export async function getGateServerTime(testnet = true): Promise<number | null> {
  try {
    const r = await gateReq<{ server_time?: number }>('GET', '/api/v4/spot/time', { testnet });
    const t = Number(r?.server_time);
    return Number.isFinite(t) && t > 0 ? t : null;
  } catch { return null; }
}

/**
 * **Gate 목록을 끝까지 읽는다.** 못 읽으면 던진다 — 빈 목록이 아니다.
 *
 * `/orders`·`/price_orders`·`/positions`는 전부 같은 규칙이다
 * (`limit` 기본 100 · `offset` "List offset, starting from 0").
 * **정렬 순서는 문서에 없다.** 그래서 첫 쪽에 없다고 없는 것이 아니다.
 *
 * 끝 판정은 쪽 길이로 한다 — 정렬을 가정하지 않는 유일한 방법이다.
 *   · 쪽이 `limit`보다 짧으면 목록의 끝이다
 *   · 상한까지 가득 차 있으면 다 읽지 못한 것이다 → 던진다
 */
async function gatePagedList<T>(
  path: string, baseQs: string,
  key: string, secret: string, testnet: boolean,
  limit = 100, maxPages = 10,
): Promise<T[]> {
  const out: T[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const qs = [baseQs, `limit=${limit}`, `offset=${page * limit}`]
      .filter(Boolean).join('&');
    const rows = await gateReq<T[]>('GET', path, { key, secret, qs, testnet });
    if (!Array.isArray(rows)) {
      throw new Error(`Gate 목록 응답이 배열이 아닙니다 (${path}) — 없음으로 읽지 않습니다`);
    }
    out.push(...rows);
    if (rows.length < limit) return out;
  }
  throw new Error(`Gate 목록을 끝까지 읽지 못했습니다 (${path}) — 더 남아 있을 수 있습니다`);
}

/**
 * 미체결 일반 주문. 상태 대조에서 앱 기록과 짝을 맞추는 데 쓴다.
 *
 * contract를 주지 않으면 전체다. Gate는 status=open 필터를 요구한다.
 */
export async function getOpenOrdersGateFutures(
  key: string, secret: string, testnet = true, contract?: string,
): Promise<GateOrderResult[]> {
  // 비배열 200을 `[]`로 접지 않는다. `cancelAllOpenOrdersGateFutures`는
  // 이 함수의 **던짐**을 받아 `success:false`를 돌려주도록 이미 만들어져
  // 있다 — 빈 배열로 접으면 그 보호가 그냥 지나간다.
  const base = contract ? `status=open&contract=${contract}` : 'status=open';
  return gatePagedList<GateOrderResult>(
    '/api/v4/futures/usdt/orders', base, key, secret, testnet);
}

/** Read all three Gate TESTNET books for a recovery observation, preserving unknowns. */
export async function readGateTestnetExposure(key: string, secret: string, contract: string) {
  const credentials = { key, secret, testnet: true };
  const [positions, regularOrders, conditionalOrders] = await Promise.all([
    gateReq<unknown>('GET', '/api/v4/futures/usdt/positions', { ...credentials, qs: 'holding=true' }).catch(() => null),
    gateReq<unknown>('GET', '/api/v4/futures/usdt/orders', {
      ...credentials, qs: new URLSearchParams({ status: 'open', contract }).toString(),
    }).catch(() => null),
    getPriceOrdersGateFutures(key, secret, contract, true),
  ]);

  // Gate returns all held positions when no limit is supplied, including both hedge legs.
  const positionsReadable = Array.isArray(positions) && positions.every(row => (
    typeof row?.contract === 'string' && row.contract.length > 0
    && (typeof row.size === 'number' || (typeof row.size === 'string' && /^-?\d+(\.\d+)?$/.test(row.size)))
    && Number.isFinite(Number(row.size))
  ));
  const openPositions = positionsReadable
    ? positions.filter(row => row.contract === contract && Number(row.size) !== 0).length
    : null;
  return {
    openPositions,
    regularOrders: Array.isArray(regularOrders) ? regularOrders.length : null,
    conditionalOrders: conditionalOrders?.length ?? null,
  };
}

/** 걸려 있는 조건부 주문(손절·익절). 못 읽으면 null — 빈 배열과 구분한다 */
export async function getPriceOrdersGateFutures(
  key: string, secret: string, contract: string, testnet = true,
): Promise<any[] | null> {
  try {
    // ★ 위 한 줄(**"못 읽으면 null — 빈 배열과 구분한다"**)이 이 함수의
    //   계약인데, 예전 코드는 비배열 200에 `[]`를 돌려줬다. 문서와 코드가
    //   달랐고, 그 `[]`는 호출부에서 "보호주문 없음"이 된다.
    //
    // 충돌 해소(2026-11-21): base 쪽은 `gateReq` 한 번 +
    // `Array.isArray(rows) ? rows : null`이었다. 비배열을 null로 적는
    // 보장은 같지만 **쪽을 넘기지 않아 101번째부터 조용히 사라진다** —
    // 그 잘린 목록은 아래 `catch`를 지나 "이게 전부"로 쓰인다.
    // `gatePagedList`는 비배열에 던지고(→ catch → null), 끝까지 읽지
    // 못해도 던진다. **두 보장을 다 가진 쪽을 남긴다.**
    return await gatePagedList<any>(
      '/api/v4/futures/usdt/price_orders', `status=open&contract=${contract}`,
      key, secret, testnet);
  } catch { return null; }
}

/**
 * **계약을 몰라도 열린 조건부 주문을 전부 읽는다.**
 *
 * 왜 필요한가
 * ───────────
 * 계약별 조회(`getPriceOrdersGateFutures`)는 **어느 계약을 물어볼지 알아야
 * 한다.** 그런데 킬스위치의 잔여 확인은 계약 목록을 포지션과 일반 주문에서
 * 만든다. 그래서 이런 상태가 되면:
 *
 *   포지션        0
 *   일반 주문     0
 *   조건부 주문   손절 1개  ← 이 계약을 알아낼 단서가 아무 데도 없다
 *
 * 훑을 계약이 하나도 없으니 조건부 주문 0건이 되고, **"전부 정리됨"이
 * 사실로 기록된다.** 킬스위치의 최종 보증이 거기서 깨진다.
 *
 * Gate의 `price_orders`는 `contract` 없이도 조회된다. 계약을 추측하는
 * 대신 **그냥 전부 물어본다** — 추측하는 단계 자체를 없앤다.
 *
 * **못 읽으면 null이다.** 빈 배열로 돌려주면 "남은 것이 없다"가 사실이 된다.
 */
export async function getAllPriceOrdersGateFutures(
  key: string, secret: string, testnet = true,
): Promise<any[] | null> {
  try {
    return await gatePagedList<any>(
      '/api/v4/futures/usdt/price_orders', 'status=open', key, secret, testnet);
  } catch { return null; }
}

/**
 * 계약 하나의 포지션. **수량이 0이어도 돌려준다.**
 *
 * getPositionsGateFutures는 `size !== 0`으로 걸러낸다. 목록에는 맞지만 신규
 * 진입 전에는 그 계약이 목록에 없어서 **레버리지·마진 모드를 확인할 수 없다.**
 * 바이낸스에서 겪은 것과 같은 함정이다(getSymbolPositionRisk를 따로 만든 이유).
 *
 * 못 읽으면 null이다 — 호출자는 그걸 '격리 아님'으로 다뤄야 한다.
 */
export async function getPositionGateFutures(
  key: string, secret: string, contract: string, testnet = true,
): Promise<GatePosition | null> {
  try {
    const p = await gateReq<GatePosition>(
      'GET', `/api/v4/futures/usdt/positions/${contract}`, { key, secret, testnet });
    return p && (p as any).contract ? p : null;
  } catch { return null; }
}

/**
 * 손익 원장 (account_book). 일일 손실 한도가 읽는 것.
 *
 * Gate의 모양은 바이낸스와 다르다:
 *   · 시각이 **초 단위**다 (`time`) — ms로 비교하면 1970년으로 읽힌다
 *   · 종류가 `pnl` / `fee` / `fund` 소문자다
 *   · 금액 필드 이름이 `change`다
 *
 * 그래서 여기서 바이낸스 모양(IncomeItem)으로 맞춰 돌려준다. 합산은
 * `lib/risk/dailyLoss.ts`의 순수 함수 하나가 두 거래소를 같이 처리한다 —
 * 한도 판정이 거래소마다 갈리면 한쪽만 고쳐진다.
 *
 * **못 받으면 null이다.** 빈 배열이면 '오늘 거래 없음'으로 읽혀 한도가 사라진다.
 *
 * ⚠ 이 호출은 실계좌로 검증되지 않았다 (Gate 경로 전반과 같다).
 */
export async function getGateAccountBook(
  key: string, secret: string, testnet = true,
  opts: { fromSec?: number; limit?: number } = {},
): Promise<{ incomeType: string; income: number; time: number }[] | null> {
  // ── 한 쪽만 읽고 "오늘은 이게 전부"라고 하지 않는다 ──
  //
  // Gate 문서(`GET /futures/{settle}/account_book`):
  //   · `limit` 기본 100 — "Maximum number of records returned in a single list"
  //   · `offset` — "List offset, starting from 0"
  //   · **정렬 순서는 적혀 있지 않다**
  //
  // 예전에는 `limit=300` 한 번뿐이었다. 301번째 줄에 큰 손실이 있으면
  // 그 손실이 오늘 집계에서 빠지고, **한도가 헐거워진다.** 모자란 배열은
  // null보다 나쁘다 — null은 막지만(unknown → 진입 차단) 모자란 배열은
  // "오늘 덜 잃었다"로 통과한다.
  //
  // 끝을 아는 방법: 한 쪽이 `limit`보다 **짧게** 오면 그것이 목록의 끝이다.
  // 상한까지 모든 쪽이 가득 차 있으면 다 읽지 못한 것이므로 null이다.
  const LIMIT = opts.limit ?? 300;
  const MAX_PAGES = 10;   // 최대 3,000건
  try {
    const out: { incomeType: string; income: number; time: number }[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const qs = [
        `limit=${LIMIT}`, `offset=${page * LIMIT}`,
        opts.fromSec ? `from=${opts.fromSec}` : '',
      ].filter(Boolean).join('&');
      const rows = await gateReq<any[]>('GET', '/api/v4/futures/usdt/account_book', {
        key, secret, qs, testnet,
      });
      if (!Array.isArray(rows)) return null;

      for (const r of rows) {
        // ── 못 읽은 금액을 0으로 적지 않는다 ──
        //
        //   `Number(null)`도 `Number('')`도 **0**이다. 그 0이 "손익 0"으로
        //   섞이면 실제 손실이 장부에서 사라진다. 조용히 건너뛰어도 같다 —
        //   건너뛴 그 줄이 큰 손실이었을 수 있다.
        //   **정상적인 0은 허용한다.** 막아야 하는 것은 못 읽은 것이다.
        const income = gateDecimal(r?.change);
        if (income == null) return null;
        // ── 시각도 같다 ──
        //
        //   `Number(null) * 1000 = 0` → 1970년이 되고, 오늘 집계에서
        //   조용히 빠진다. 손실이 사라지는 또 하나의 문이다.
        const sec = gateDecimal(r?.time);
        if (sec == null || sec <= 0) return null;

        const t = String(r?.type || '').toLowerCase();
        out.push({
          // 바이낸스 이름으로 맞춘다. 합산 함수가 이 이름을 본다.
          incomeType: t === 'pnl' ? 'REALIZED_PNL'
            : t === 'fee' ? 'COMMISSION'
            : t === 'fund' ? 'FUNDING_FEE'
            : t.toUpperCase(),
          income,
          // 초 → ms. 이걸 빼먹으면 오늘 기록이 전부 '어제 이전'으로 걸러진다.
          time: sec * 1000,
        });
      }

      // 쪽이 `limit`보다 짧다 = 목록의 끝이다. 여기까지가 전부다.
      if (rows.length < LIMIT) return out;
    }
    // 상한까지 모든 쪽이 가득 찼다 = 아직 남았다. 불완전한 원장을
    // 돌려주면 "덜 잃었다"가 되므로 돌려주지 않는다.
    return null;
  } catch { return null; }
}

/**
 * Gate 응답의 수치 한 칸. **읽히지 않으면 null이고, 그건 0이 아니다.**
 *
 * `Number()`를 그대로 쓰면 `null`·`''`·공백이 전부 0이 된다. 원장에서
 * 그 0은 "손익 0"으로 섞여 실제 손실을 지운다.
 */
function gateDecimal(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// ── 레버리지 설정 ────────────────────────────────────
/**
 * 레버리지를 설정하고 **결과를 확인한다.**
 *
 * 예전에는 이 함수의 반환값을 호출자가 버렸다. 실패해도 주문이 나갔고, 그러면
 * 계좌에 설정된 배율이 무엇이든 그대로 포지션이 열린다 — 100배 계좌에서
 * 10배로 계산한 수량을 보내면 청산거리가 10분의 1이 된다.
 *
 * Gate v4에서 포지션 레버리지 **0은 교차 마진**이다. 0이 아닌 값이 격리다.
 * 그래서 설정 뒤 실제 값을 되읽어 확인한다 — 200을 받았다는 것과 계좌가
 * 격리라는 것은 다른 얘기다.
 */
export async function setLeverageGateFutures(
  key: string, secret: string, contract: string, leverage: number, testnet = true,
): Promise<{ success: boolean; isolated: boolean; leverage: number | null; message: string }> {
  if (!Number.isFinite(leverage) || leverage < 1) {
    return { success: false, isolated: false, leverage: null,
      message: `배율이 유효하지 않습니다 (${leverage}). Gate에서 0은 교차 마진입니다` };
  }
  try {
    await gateReq('POST', `/api/v4/futures/usdt/positions/${contract}/leverage`, {
      key, secret, qs: `leverage=${leverage}`, testnet,
    });
  } catch (e: any) {
    return { success: false, isolated: false, leverage: null,
      message: `레버리지 설정 실패: ${e?.message || e}` };
  }

  // 되읽어 확인한다. 여기서 확인하지 못하면 격리로 보지 않는다.
  const pos = await getPositionGateFutures(key, secret, contract, testnet);
  const { isGateIsolated } = await import('./gatePlan');
  const actual = pos?.leverage != null ? Number(pos.leverage) : null;
  const isolated = isGateIsolated(pos?.leverage);

  if (!isolated) {
    return { success: false, isolated: false, leverage: actual,
      message: actual === 0
        ? 'Gate 포지션이 교차 마진(leverage=0)입니다. 격리로 바꾸지 못해 주문을 중단합니다'
        : '레버리지를 되읽지 못해 격리 여부를 확인할 수 없습니다 — 주문을 중단합니다' };
  }
  if (actual !== leverage) {
    // 설정은 됐지만 값이 다르다. 거래소가 상한으로 깎았을 수 있다.
    return { success: true, isolated: true, leverage: actual,
      message: `요청 ${leverage}배 / 실제 ${actual}배 — 거래소가 조정했습니다` };
  }
  return { success: true, isolated: true, leverage: actual, message: `${actual}배 격리` };
}

// ── 손절/익절 (price-triggered order) ─────────────────
/**
 * 가격 트리거 주문. 전량 청산용 손절·익절에 쓴다.
 *
 * Gate는 조건부 주문을 `/futures/usdt/price_orders`로 받는다. `initial.size: 0`과
 * `auto_size`를 함께 주면 "발동 시 그 방향 포지션을 전량 닫는다"가 된다 —
 * 바이낸스의 `closePosition=true`에 해당한다. 수량을 박아 두면 부분 청산 뒤에
 * 남은 양과 어긋난다.
 *
 * `price_type: 1`은 마크 가격이다. 바이낸스 경로가 `workingType: 'MARK_PRICE'`를
 * 쓰는 것과 같은 이유 — 마지막 체결가로 트리거하면 얇은 호가에서 잘못 터진다.
 *
 * ⚠ 이 호출은 **실계좌로 검증되지 않았다.** 그래서 호출자(orderExecutor)는 이
 *   주문이 실패하면 방금 연 포지션을 즉시 닫는다. API 모양이 틀렸더라도
 *   결과는 '보호 없는 포지션'이 아니라 '포지션 없음 + 실패 보고'다.
 */
export async function placeStopGateFutures(
  key: string, secret: string,
  input: {
    contract: string;
    /**
     * `gateStopSpec()`이 돌려준 것을 **그대로** 넘긴다.
     *
     * 예전에는 rule·autoSize·triggerPrice를 따로 받았다. 그래서 이런 일이
     * 났다 — 호출부가 rule과 autoSize는 spec에서 꺼내 쓰면서 triggerPrice는
     * **원본 손절가를 그대로** 넘겼다. spec이 호가 단위에 맞춰 둔 값은
     * 아무 데도 안 쓰였고, 거래소는 그대로 거부했다:
     *
     *   Gate 400: trigger.price price is not an integer multiple of a price unit
     *
     * 계산을 만들어 놓고 배선을 안 한 것이다. 이 저장소에서 반복된 실패라
     * (roundToStep이 자동매매에서만 불리던 것과 같다) 아예 **섞을 수 없는
     * 모양**으로 바꿨다. 세 값이 한 덩어리로 들어오면 하나만 옛날 값일 수 없다.
     */
    spec: { rule: 1 | 2; autoSize: 'close_long' | 'close_short'; triggerPrice: number | null };
    clientOrderId?: string;
  },
  testnet = true,
): Promise<{ success: boolean; orderId?: string; message: string }> {
  const trigger = Number(input?.spec?.triggerPrice);
  if (!Number.isFinite(trigger) || trigger <= 0) {
    // 여기까지 오면 안 되지만, 온다면 **보내지 않는다.** 0이나 NaN을 보내면
    // 거래소가 무엇으로 해석할지 모른다.
    return { success: false,
      message: `손절 설정 실패: 트리거 가격이 유효하지 않습니다 (${input?.spec?.triggerPrice})` };
  }
  try {
    const body: Record<string, any> = {
      initial: {
        contract: input.contract,
        // size 0 + auto_size = 발동 시 전량 청산
        size: 0,
        price: '0',       // 시장가
        tif: 'ioc',
        reduce_only: true,
        auto_size: input.spec.autoSize,
      },
      trigger: {
        strategy_type: 0,          // 가격 트리거
        price_type: 1,             // 마크 가격
        // **호가 단위에 맞춰진 값이다.** gateStopSpec이 계약 규격을 보고
        // 진입에서 멀어지는 쪽으로 밀어 둔다.
        price: String(trigger),
        rule: input.spec.rule,
      },
    };
    const text = toGateText(input.clientOrderId);
    if (text) body.initial.text = text;

    const r = await gateReq<{ id?: number | string }>(
      'POST', '/api/v4/futures/usdt/price_orders', { key, secret, body, testnet });
    // **번호를 문자열 그대로 받는다.** 숫자로 읽힌 int64는 이미 망가진
    // 값이라 `venueIdOf`가 null을 준다 — 그 번호로는 취소가 안 된다.
    // ── 번호를 못 읽은 손절은 **설정된 손절이 아니다** ──
    //
    //   바로 위 주석이 이미 적고 있다: 숫자로 읽힌 int64는 망가진 값이라
    //   `venueIdOf`가 null을 주고, **그 번호로는 취소가 안 된다.** 취소도
    //   확인도 못 하는 주문을 "손절 설정됨"으로 적으면, 장부에는 보호가
    //   있고 거래소에는 다룰 수 없는 주문이 있는 상태가 된다.
    //
    //   호출부(`orderExecutor`)는 손절 실패 시 방금 연 포지션을 즉시
    //   닫도록 이미 만들어져 있다 — 그래서 결과는 '보호 없는 포지션'이
    //   아니라 '포지션 없음 + 실패 보고'다. 그 설계를 그대로 쓴다.
    const orderId = venueIdOf(r?.id);
    if (!orderId) {
      return { success: false,
        message: '손절 설정 실패: 주문 번호를 읽지 못했습니다 — 취소·확인이 불가능한 주문입니다' };
    }
    return { success: true, orderId, message: '손절 설정' };
  } catch (e: any) {
    return { success: false, message: `손절 설정 실패: ${e?.message || e}` };
  }
}

/**
 * 계약 하나의 포지션을 전량 닫는다 (비상 회수용).
 *
 * 손절을 붙이지 못했을 때 방금 연 포지션을 되돌리는 데 쓴다. 바이낸스 경로가
 * 같은 상황에서 하는 것과 같다(감사 지적 3번: 손절 실패인데 진입 성공 →
 * 즉시 청산 + ok:false).
 */
export async function closePositionGateFutures(
  key: string, secret: string, contract: string, testnet = true,
): Promise<{ success: boolean; message: string }> {
  try {
    const pos = await getPositionGateFutures(key, secret, contract, testnet);
    // ── "못 읽었다"를 "이미 없다"로 적지 않는다 ──
    //
    // `getPositionGateFutures`는 못 읽으면 **null**이다(그 함수 문서에
    // 적혀 있다). 그런데 `Number(pos?.size ?? 0)`이 그 null을 0으로
    // 바꿔 `success: true · '이미 포지션이 없습니다'`가 됐다. 조회가 한
    // 번 깨지면 **열려 있는 포지션이 닫힌 것으로 기록된다.**
    if (pos == null) {
      return { success: false, message: '종료 실패: 포지션을 읽지 못했습니다 — 이미 없는 것과 다릅니다' };
    }
    const size = gateNum((pos as any)?.size);
    if (size == null) {
      return { success: false, message: '종료 실패: 포지션 수량을 읽지 못했습니다' };
    }
    if (size === 0) return { success: true, message: '이미 포지션이 없습니다' };
    // size 0 + auto_size로 전량 청산. 부호를 직접 계산하지 않는다 —
    // 거기서 틀리면 닫는 대신 두 배가 된다.
    const sent = await gateReq<GateOrderResult>('POST', '/api/v4/futures/usdt/orders', {
      key, secret, testnet,
      body: {
        contract, size: 0, price: '0', tif: 'ioc',
        reduce_only: true,
        auto_size: size > 0 ? 'close_long' : 'close_short',
      },
    });
    // ── IOC가 **하나도 못 붙었을 수 있다** ──
    //
    // `GateOrderResult.left`의 주석이 그대로 적고 있다: "미체결 수량.
    // ioc 주문이 하나도 못 붙으면 size와 같다." 그 칸을 안 읽고 HTTP
    // 2xx만으로 '전량 종료'라고 적으면, 포지션은 그대로인데 닫혔다고
    // 기록된다.
    //
    // **다시 보내지 않는다.** 재전송은 이 함수의 일이 아니고(상위의
    // 재시도·대조가 한다), 여기서 또 보내면 중복 청산이 된다. 사실만
    // 정확히 적는다.
    const left = gateNum((sent as any)?.left);
    // **잔량을 못 읽은 것은 잔량 0이 아니다.** 칸이 없거나(`{}`)·null·
    // 숫자가 아니면 체결됐는지 모른다 — '전량 종료'로 적지 않는다.
    // 주문은 나갔을 수 있으므로 '안 보냈다'로도 적지 않는다(결과 모름).
    if (left == null) {
      return { success: false,
        message: '종료 미확인: 청산 주문 응답에서 미체결 잔량을 읽지 못했습니다 — '
          + '결과를 모릅니다. 포지션을 다시 조회하기 전에 같은 주문을 반복하지 마세요' };
    }
    if (left !== 0) {
      return { success: false,
        message: `종료 미완료: IOC 잔량 ${left} — 체결되지 않은 수량이 남았습니다` };
    }
    return { success: true, message: '포지션 전량 종료' };
  } catch (e: any) {
    return { success: false, message: `종료 실패: ${e?.message || e}` };
  }
}

// ── 주문 ─────────────────────────────────────────────
export interface GateOrderInput {
  contract: string;          // 'BTC_USDT'
  size: number;              // 계약 수량. 양수=롱, 음수=숏
  price?: string;            // '0' = 시장가
  tif?: 'gtc' | 'ioc' | 'poc' | 'fok';
  reduceOnly?: boolean;
  clientOrderId?: string;    // 't-' 접두사 자동 부여
}

export interface GateOrderResult {
  id: number; contract: string; size: number; price: string; status: string; text?: string;
  /** 미체결 수량. ioc 주문이 하나도 못 붙으면 size와 같다 (gateFillOf가 읽는다) */
  left?: number;
  fill_price?: string;
  finish_as?: string;
}

/**
 * Gate text 규격: 't-' 로 시작, 영숫자/밑줄/하이픈만, 30자 이내.
 *
 * 이 변환이 **서로 다른 주문을 같은 이름으로 뭉갤 수 있다.**
 * 예전 구현은 특수문자를 지우고 28자에서 자르기만 했다:
 *
 *   'MF/1:2'  →  't-MF12'
 *   'MF12'    →  't-MF12'      ← 다른 주문인데 같은 이름
 *
 * 이름이 겹치면 중복 확인(findOrderByClientIdGateFutures)이 **남의 주문을
 * 내 주문으로 읽는다.** 결과는 RECONCILED — "이미 주문돼 있습니다"가 되어
 * 실제로는 주문하지 않은 채 성공으로 보고된다. 손절 이름이 `${id}SL`인 것도
 * 같은 문제다: 원본이 28자에 가까우면 잘려서 진입 주문과 같은 이름이 된다.
 *
 * 그래서 값이 **바뀌었을 때만** 원문 해시 6자리를 붙여 구분을 유지한다.
 * 바뀌지 않은 이름(현재 쓰는 `LD…`·`MF…` 키)은 그대로 둔다.
 */
export function toGateText(clientOrderId?: string): string | undefined {
  if (!clientOrderId) return undefined;
  const raw = String(clientOrderId);
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) return undefined;
  if (cleaned === raw && cleaned.length <= 28) return `t-${cleaned}`;
  // 21 + '-' + 6 = 28자
  const h = createHash('sha256').update(raw).digest('hex').slice(0, 6);
  return `t-${cleaned.slice(0, 21)}-${h}`;
}

export async function placeOrderGateFutures(
  key: string, secret: string, input: GateOrderInput, testnet = true
): Promise<GateOrderResult> {
  const body: Record<string, any> = {
    contract: input.contract,
    size: input.size,
    price: input.price ?? '0',                       // '0' = 시장가
    tif: input.tif ?? (input.price && input.price !== '0' ? 'gtc' : 'ioc'),
  };
  if (input.reduceOnly) body.reduce_only = true;
  const text = toGateText(input.clientOrderId);
  if (text) body.text = text;

  return gateReq<GateOrderResult>('POST', '/api/v4/futures/usdt/orders', { key, secret, body, testnet });
}

/**
 * 중복 주문 방지: 재시도 전에 같은 clientOrderId 주문이 이미 있는지 조회.
 *
 * **조회 실패와 "없음"을 구분해서 돌려준다.** 예전에는 둘 다 `null`이었다.
 * 호출자는 그걸 "중복 아님"으로 읽고 주문을 보냈으므로, 레이트리밋이나
 * 일시적 오류 한 번이 그대로 중복 체결이 될 수 있었다 — 바이낸스 경로는
 * 같은 상황에서 "중복 확인 실패로 주문 중단"을 한다.
 *
 * strict:false에서는 판별 유니온이 좁혀지지 않아 단일 인터페이스로 둔다.
 */
export interface GateOrderLookup {
  /** 조회 자체가 성공했는가. false면 order가 null이어도 "없음"이 아니다 */
  ok: boolean;
  order: GateOrderResult | null;
  error?: string;
}

export async function findOrderByClientIdGateFutures(
  key: string, secret: string, contract: string, clientOrderId: string, testnet = true
): Promise<GateOrderLookup> {
  const text = toGateText(clientOrderId);
  if (!text) {
    return { ok: false, order: null, error: 'clientOrderId로 Gate 주문 이름을 만들 수 없습니다' };
  }
  try {
    // 미체결 + 최근 완료 주문 조회
    for (const status of ['open', 'finished']) {
    // ── 첫 쪽만 보고 '없음'이라 하지 않는다 ──
    //
    // Gate 문서(`GET /futures/{settle}/orders`)가 말하는 것:
    //   · `limit` 기본값 100 — "Maximum number of records returned in a single list"
    //   · `offset` — "List offset, starting from 0"
    //   · 기록은 기본 **최근 6개월**
    // 말하지 **않는** 것: **정렬 순서.** 어디에도 최신순이라고 적혀 있지
    // 않고, `limit`의 상한도 적혀 있지 않다.
    //
    // 그러면 첫 100건에 없다는 것은 아무것도 증명하지 못한다 — 내 주문이
    // 101번째일 수 있다. 그런데 예전 코드는 그 상태로
    // `{ ok: true, order: null }`을 돌려줬고, 그것은 호출부에게
    // **"보내도 된다"**는 허가다. 그대로 중복 주문이 된다.
    //
    // 그래서 **쪽을 넘긴다.** 끝을 어떻게 아는가:
    //   · 한 쪽이 `limit`보다 **짧게** 오면 그것이 목록의 끝이다
    //     → 그때의 '없음'은 단정해도 되는 사실이다 (정상 경로 유지)
    //   · 상한까지 모든 쪽이 가득 차 있으면 **아직 남은 것이다**
    //     → 다 보지 못했으므로 '없다'고 말하지 않는다 (`ok: false`)
    //
    // 흔한 계정은 첫 쪽이 이미 짧으므로 요청 수가 예전과 같다. 느려지는
    // 것은 주문이 수백 건 쌓인 계정뿐이고, 그 계정이 바로 첫 쪽만 보면
    // 안 되는 계정이다.
      const LIMIT = 100;
      const MAX_PAGES = 10;   // 상태별 최대 1,000건
      for (let page = 0; page < MAX_PAGES; page += 1) {
      const rows = await gateReq<GateOrderResult[]>('GET', '/api/v4/futures/usdt/orders', {
        key, secret,
        qs: `contract=${contract}&status=${status}&limit=${LIMIT}&offset=${page * LIMIT}`,
        testnet,
      });
      // ── 배열이 아니면 **목록을 못 본 것**이다 ──
      //
      // `gateReq`는 **비2xx만** 던진다. 200으로 객체가 오면(모양이 바뀌었거나
      // 중간에서 무언가 끼어들면) 그대로 돌아오고, 예전에는 `Array.isArray`
      // 삼항이 그것을 `hit = null`로 접었다. 두 상태를 다 돌고 나면
      // `{ ok: true, order: null }` — 호출부에게는 **"보내도 된다"**는 허가다.
      //
      // 그 허가의 끝이 중복 주문이다. 이 함수의 주석이 이미 그것을 막겠다고
      // 적고 있다: "레이트리밋이나 일시적 오류 한 번이 그대로 중복 체결이
      // 될 수 있었다." 200이면서 읽히지 않는 응답에는 그 보호가 없었다.
      if (!Array.isArray(rows)) {
        return { ok: false, order: null,
          error: `Gate ${status} 주문 목록이 배열이 아닙니다 — 중복 여부를 확인하지 못했습니다` };
      }
      const hit = rows.find(o => o?.text === text);
      if (!hit) {
        // 쪽이 `limit`보다 짧다 = 목록의 끝이다. 이 상태에는 없는 것이
        // **증명됐다** — 다음 상태로 넘어간다.
        if (rows.length < LIMIT) break;
        // 가득 찬 마지막 쪽까지 왔는데 못 찾았다. 창을 다 보지 못했으므로
        // '없다'고 단정하지 않는다.
        if (page === MAX_PAGES - 1) {
          return { ok: false, order: null,
            error: `Gate ${status} 주문이 ${MAX_PAGES * LIMIT}건을 넘어 목록을 끝까지 보지`
              + ' 못했습니다 — 중복 여부를 확인하지 못했습니다' };
        }
        continue;   // 다음 쪽
      }
      // ── 찾았어도 **번호를 못 읽으면 확인된 주문이 아니다** ──
      //
      // 호출부는 찾은 줄을 `exchange_order_id: String(existing.id)`로 적는다.
      // `id`가 없으면 장부에 문자열 "undefined"가 남고, 나중 취소가 그 번호로
      // 나가 `No order found with the given ID`가 된다 — 이 저장소가 Gate
      // 주문 번호로 이미 겪은 사고다(포지션은 0인데 조건부 주문 2건이 남음).
      //
      // 못 읽었으니 '있다'고도 '없다'고도 말하지 않는다. `ok: false`면
      // 호출부가 주문을 보내지 않으므로 중복도 나지 않는다.
      const id = (hit as any)?.id;
      if (id == null || String(id).trim() === '') {
        return { ok: false, order: null,
          error: 'Gate 주문을 찾았지만 주문 번호를 읽지 못했습니다 — 확인 불가' };
      }
        return { ok: true, order: hit };
      }   // 쪽 반복
    }     // 상태 반복
    // 두 상태 모두 **끝까지 읽었고** 그 안에 없었다 — 단정해도 되는 '없음'이다.
    return { ok: true, order: null };
  } catch (e: any) {
    return { ok: false, order: null, error: e?.message || String(e) };
  }
}

// ── 연결 진단 ────────────────────────────────────────
export interface GateConnCheck {
  ok: boolean;
  testnet: boolean;
  publicOk: boolean;
  privateOk: boolean;
  lastPrice?: string;
  balance?: string;
  latencyMs?: number;
  error?: string;
}

export async function checkGateFuturesConnection(
  key: string | undefined, secret: string | undefined, contract = 'BTC_USDT', testnet = true
): Promise<GateConnCheck> {
  const t0 = Date.now();
  const out: GateConnCheck = { ok: false, testnet, publicOk: false, privateOk: false };
  try {
    const ticker = await getTickerGateFutures(contract, testnet);
    out.publicOk = !!ticker;
    out.lastPrice = ticker?.last;
  } catch (e: any) {
    out.error = `시세 조회 실패: ${e?.message || e}`;
    out.latencyMs = Date.now() - t0;
    return out;
  }
  if (!key || !secret) {
    out.latencyMs = Date.now() - t0;
    out.error = 'API 키 미설정 — 시세만 확인됨';
    return out;
  }
  try {
    const acct = await getAccountGateFutures(key, secret, testnet);
    out.privateOk = true;
    out.balance = acct?.available ?? acct?.total;
  } catch (e: any) {
    out.error = `계좌 조회 실패: ${e?.message || e}`;
  }
  out.latencyMs = Date.now() - t0;
  out.ok = out.publicOk && out.privateOk;
  return out;
}

// ── 계약 규격 ────────────────────────────────────────
//
// **이게 없어서 Gate 선물 주문은 BTC에서 절대 나갈 수 없었다.**
//
// Gate의 주문 수량(`size`)은 **정수 계약 수**다. 한 계약이 몇 개의 기초자산인지는
// 계약마다 다르다 — BTC_USDT는 `quanto_multiplier`가 0.0001이라 1계약 = 0.0001 BTC다.
//
// 저장소는 이 값을 **한 번도 읽은 적이 없다.** `toGateSize`가 기초자산 수량을
// 그대로 계약 수로 보고 내림했다. 그래서 0.05 BTC 주문은 floor(0.05) = 0계약이
// 되어 "1계약 미만입니다"로 거부됐다. 실제로는 500계약이었어야 했다.
//
// 반대로 SOL_USDT처럼 배수가 1인 계약에서는 우연히 맞았다. 그래서 "어떤 종목은
// 되고 BTC만 안 되는" 모양이었고, 원인이 수량 단위라는 걸 알 방법이 없었다.
//
// **못 읽으면 null이다.** 배수를 1로 가정하면 BTC 주문이 10000배로 나간다.
// 그건 거부당하는 것보다 비교할 수 없이 나쁘다.
export interface GateContractSpec {
  contract: string;
  /** 1계약 = 몇 개의 기초자산인가. BTC_USDT는 0.0001 */
  quantoMultiplier: number;
  /** 최소 주문 계약 수 */
  orderSizeMin: number;
  /** 최대 주문 계약 수. 못 읽으면 null */
  orderSizeMax: number | null;
  /** 가격 호가 단위. 못 읽으면 null */
  orderPriceRound: number | null;
  /**
   * 이 계약에서 거래소가 허용하는 **최대 배율**. 못 읽으면 null.
   *
   * 이 칸이 없어서 배율 사다리의 '거래소 최대'가 늘 비어 있었다. 그러면
   * 스트레스 실험에서 "몇 배까지 되는지 모른다"로 막히고, 일반 경로에서는
   * 반대로 **상한이 없는 것처럼** 통과한다. 둘 다 사실이 아니다.
   */
  leverageMax: number | null;
}

const _gateSpecCache: Record<string, GateContractSpec & { at: number }> = {};

/**
 * 계약 하나의 규격. 못 읽으면 null.
 *
 * 캐시 열쇠에 호스트를 넣는다 — 테스트넷과 실전의 규격이 같다는 보장이 없고,
 * 한쪽에서 읽은 값으로 다른 쪽 수량을 만들면 조용히 틀린 크기가 나간다
 * (바이낸스 `getSymbolFilters`에서 같은 실수를 이미 한 번 했다).
 */
export async function getGateContractSpec(
  contract: string, testnet = true,
): Promise<GateContractSpec | null> {
  const name = String(contract || '').toUpperCase();
  if (!name) return null;
  const cacheKey = `${testnet ? 'demo' : 'live'}:${name}`;
  const cached = _gateSpecCache[cacheKey];
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached;

  try {
    const c = await gateReq<any>('GET', `/api/v4/futures/usdt/contracts/${name}`, { testnet });
    const mult = Number(c?.quanto_multiplier);
    // 배수가 없거나 0이면 규격을 못 읽은 것이다. 여기서 1을 채우지 않는다.
    if (!Number.isFinite(mult) || mult <= 0) return null;

    const minRaw = Number(c?.order_size_min);
    const maxRaw = Number(c?.order_size_max);
    const roundRaw = Number(c?.order_price_round);
    const levRaw = Number(c?.leverage_max);

    const spec: GateContractSpec & { at: number } = {
      contract: String(c?.name || name),
      quantoMultiplier: mult,
      // 최소 계약 수를 못 읽으면 1이다. 이건 지어낸 값이 아니라 "정수 계약"이라는
      // 규격 자체가 주는 하한이다.
      orderSizeMin: Number.isFinite(minRaw) && minRaw > 0 ? minRaw : 1,
      orderSizeMax: Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : null,
      orderPriceRound: Number.isFinite(roundRaw) && roundRaw > 0 ? roundRaw : null,
      // **못 읽으면 null이다.** 기본값을 채우면 없는 상한을 있다고 적거나
      // 있는 상한을 지운다.
      leverageMax: Number.isFinite(levRaw) && levRaw > 0 ? levRaw : null,
      at: Date.now(),
    };
    _gateSpecCache[cacheKey] = spec;
    return spec;
  } catch { return null; }
}

/** 테스트가 캐시를 비우기 위해 쓴다 */
export function __clearGateSpecCache() {
  for (const k of Object.keys(_gateSpecCache)) delete _gateSpecCache[k];
}

// ── 비상 정리 (전량 취소 · 전량 종료) ────────────────
//
// **못 여는 것은 불편이고 못 닫는 것은 사고다.**
//
// 바이낸스에는 `cancelAllOpenOrders`·`closeAllPositions`가 있어서 화면의
// [미체결 취소]·[전량 청산]·[KILL] 버튼이 그걸 부른다. Gate에는 없었다.
// 그래서 Gate 연결로 포지션이 열리면 **그 버튼들이 전부 죽어 있었다** —
// 열 수는 있는데 닫을 수 없는 상태다. 그건 열지 못하는 것보다 나쁘다.

/**
 * 미체결 주문 전체 취소 (일반 주문 + 조건부 주문).
 *
 * Gate의 DELETE는 계약을 요구한다. 그래서 열린 주문을 먼저 읽어 계약을
 * 모으고 계약별로 지운다. 손절·익절은 `price_orders`라는 다른 통에 있어서
 * **따로 지워야 한다** — 이걸 빼면 포지션을 닫은 뒤에도 손절 주문이 남아,
 * 반대 방향으로 새 포지션을 여는 사고가 난다.
 *
 * 조회에 실패하면 성공이라고 말하지 않는다. 여기서 "0건 취소 완료"를
 * 돌려주면 사용자는 정리됐다고 믿고 손을 뗀다.
 */
export async function cancelAllOpenOrdersGateFutures(
  key: string, secret: string, testnet = true,
): Promise<{ success: boolean; count: number | null; results: any[]; message: string }> {
  const results: any[] = [];

  let open: GateOrderResult[];
  try {
    open = await getOpenOrdersGateFutures(key, secret, testnet);
  } catch (e: any) {
    return { success: false, count: null, results,
      message: `미체결 주문을 읽지 못해 취소하지 못했습니다: ${e?.message || e}` };
  }

  // ── 지울 계약을 어디서 모으는가 ──
  //
  // **예전에는 포지션과 일반 주문에서만 모았다.** 그래서 정확히 이
  // 상태에서 눈이 멀었다:
  //
  //   포지션      0
  //   일반 주문   0
  //   조건부      손절 1개  ← 이 계약을 알아낼 단서가 아무 데도 없다
  //
  // `contracts`가 비어서 **`success: true, count: 0, "미체결 주문이
  // 없습니다"`로 즉시 끝났다.** 킬스위치가 그 손절을 못 지운 채
  // "전부 취소됨"이라고 답한 것이다.
  //
  // 조건부 주문은 `contract` 없이도 전부 조회된다. 계약을 추측하는 대신
  // **거기서도 모은다.**
  //
  // ── 그리고 **셋 다 읽혔는지를 기억한다** ──
  //
  //   예전에는 조건부 전체 조회가 실패해도(null) `contracts`가 비어
  //   있을 때만 막았다. 미체결에서 계약이 하나라도 나오면 그대로
  //   진행하고 `success: true`로 끝났다 — **보지도 않은 계약에 남은
  //   손절**이 있어도 "전부 취소"가 된다. 이 함수의 맨 위 주석이
  //   "조회에 실패하면 성공이라고 말하지 않는다"고 적어 둔 그것이다.
  //
  //   지우는 범위는 바꾸지 않는다. 바꾸는 것은 **완료라고 말하는
  //   조건**뿐이다.
  let readComplete = true;
  const unread: string[] = [];
  const contracts = new Set<string>();
  for (const o of open) if (o?.contract) contracts.add(String(o.contract));
  try {
    for (const p of await getPositionsGateFutures(key, secret, testnet)) {
      if (p?.contract) contracts.add(String(p.contract));
    }
  } catch {
    // 포지션을 못 읽어도 열린 주문 쪽은 지운다 — 다만 '전부'라고는 못 한다.
    readComplete = false; unread.push('포지션');
  }

  // **조건부 주문에만 남은 계약.** 여기가 이 함수의 눈먼 자리였다.
  const priceRows = await getAllPriceOrdersGateFutures(key, secret, testnet);
  if (priceRows != null) {
    for (const r of priceRows) {
      const c = (r as any)?.contract ?? (r as any)?.initial?.contract;
      if (c) contracts.add(String(c));
    }
  } else {
    readComplete = false; unread.push('조건부 주문');
  }

  if (contracts.size === 0) {
    // **조회를 못 했으면 "없다"가 아니다.**
    //
    // 조건부 주문 전체 조회에 실패했고 계약도 하나도 못 찾았으면,
    // 남은 것이 있는지 없는지 **아무것도 확인하지 않은 것**이다.
    // 이걸 성공 0건으로 적으면 킬스위치가 그 위에서 "정리 완료"라고 말한다.
    if (priceRows == null) {
      return { success: false, count: null, results,
        message: '조건부 주문(손절·익절)을 조회하지 못했고 지울 계약도 찾지 못했습니다 — '
          + '남은 주문이 없다는 뜻이 아닙니다' };
    }
    return { success: true, count: 0, results, message: '미체결 주문이 없습니다' };
  }

  let ok = true;
  let count = 0;
  for (const contract of contracts) {
    try {
      const r = await gateReq<any[]>('DELETE', '/api/v4/futures/usdt/orders', {
        key, secret, qs: `contract=${contract}`, testnet,
      });
      const n = Array.isArray(r) ? r.length : 0;
      count += n;
      results.push({ contract, kind: 'orders', success: true, count: n });
    } catch (e: any) {
      ok = false;
      results.push({ contract, kind: 'orders', success: false, error: String(e?.message || e) });
    }
    try {
      const r = await gateReq<any[]>('DELETE', '/api/v4/futures/usdt/price_orders', {
        key, secret, qs: `contract=${contract}`, testnet,
      });
      const n = Array.isArray(r) ? r.length : 0;
      count += n;
      results.push({ contract, kind: 'price_orders', success: true, count: n });
    } catch (e: any) {
      ok = false;
      results.push({ contract, kind: 'price_orders', success: false, error: String(e?.message || e) });
    }
  }

  // 지운 것은 지운 대로 세되, **다 보지 못했으면 완료가 아니다.**
  if (!readComplete) {
    return { success: false, count, results,
      message: `${unread.join('·')}을(를) 읽지 못했습니다 — 취소 ${count}건은 보냈지만`
        + ' 남은 주문이 없다는 뜻이 아닙니다' };
  }
  return {
    success: ok, count, results,
    message: ok ? `미체결 주문 취소 완료 (${count}건)`
                : '일부 계약에서 취소가 실패했습니다 — 거래소에서 직접 확인하세요',
  };
}

/**
 * 포지션 전체 종료.
 *
 * **닫은 뒤에 다시 읽어 확인한다.** 주문이 200을 받았다는 것과 포지션이
 * 없다는 것은 다른 얘기다 — 유동성이 없으면 `ioc`는 그대로 취소되고,
 * 그때 "종료 완료"라고 적으면 사용자는 없는 안전을 믿는다.
 */
export async function closeAllPositionsGateFutures(
  key: string, secret: string, testnet = true, retries = 3,
): Promise<{ success: boolean; remaining: number | null; retries: number; results: any[]; message: string }> {
  const results: any[] = [];
  let attempt = 0;

  for (attempt = 1; attempt <= Math.max(1, retries); attempt++) {
    let positions: GatePosition[];
    try {
      positions = await getPositionsGateFutures(key, secret, testnet);
    } catch (e: any) {
      return { success: false, remaining: null, retries: attempt, results,
        message: `포지션을 읽지 못해 종료를 확인할 수 없습니다: ${e?.message || e}` };
    }
    if (positions.length === 0) {
      return { success: true, remaining: 0, retries: attempt, results, message: '포지션 전체 종료 완료' };
    }
    for (const p of positions) {
      const r = await closePositionGateFutures(key, secret, String(p.contract), testnet);
      results.push({ contract: p.contract, size: p.size, ...r });
    }
    if (attempt < retries) await new Promise(r => setTimeout(r, 1200));
  }

  // 마지막으로 한 번 더 확인한다. 못 읽으면 remaining은 null이다 —
  // 0으로 적으면 '전부 닫혔다'가 사실이 된다.
  let remaining: number | null = null;
  try { remaining = (await getPositionsGateFutures(key, secret, testnet)).length; } catch { /* null */ }

  return {
    success: remaining === 0,
    remaining, retries: attempt - 1, results,
    message: remaining === 0
      ? '포지션 전체 종료 완료'
      : `포지션 ${remaining ?? '?'}개가 남았습니다 — 거래소에서 직접 확인하세요`,
  };
}

/**
 * 주문 하나 취소.
 *
 * Gate는 주문을 **두 통에 나눠 담는다.** 일반 주문은 `/orders`, 조건부
 * 주문(손절·익절)은 `/price_orders`. 같은 id 공간이 아니고, 엉뚱한 통에
 * 지우러 가면 404가 난다.
 *
 * 그래서 통을 아는 쪽이 알려 준다(`bucket`). 모르면 조건부 쪽을 먼저
 * 본다 — 화면의 취소 버튼이 붙는 주문은 대부분 손절이고, 손절을 못 지우면
 * 사용자는 거래소 앱까지 들어가야 한다.
 *
 * **첫 통에서 실패해도 실패로 끝내지 않는다.** 다른 통에서 다시 시도하고,
 * 둘 다 실패했을 때만 실패다. 취소는 여러 번 해도 결과가 같은 동작이라
 * 재시도가 안전하다.
 */
export async function cancelOrderGateFutures(
  key: string, secret: string, orderId: string | number,
  opts?: { bucket?: 'price' | 'normal' | null; testnet?: boolean; strictBucket?: boolean },
): Promise<{ success: boolean; bucket: 'price' | 'normal' | null; message: string }> {
  const testnet = opts?.testnet !== false;
  // **십진 문자열 그대로 쓴다.** 안전 범위를 벗어난 `number`가 들어오면
  // 그건 이미 반올림된 값이므로 보내지 않는다 — 보내 봐야 거래소는
  // "그런 주문 없다"고 답하고, 진짜 주문은 그대로 남는다.
  const id = venueIdOf(orderId) ?? '';
  if (!id) {
    return { success: false, bucket: null,
      message: typeof orderId === 'number' && !Number.isSafeInteger(orderId)
        ? `주문 번호가 숫자로 읽혀 정밀도를 잃었습니다 (${orderId}) — 이 번호로는 취소할 수 없습니다`
        : '주문 번호가 없어 취소하지 못했습니다' };
  }

  // A caller with an owned ID from one namespace must never delete the same
  // numeric ID in the other namespace. Legacy callers keep their fallback.
  if (opts?.strictBucket === true && opts.bucket !== 'normal' && opts.bucket !== 'price') {
    return { success: false, bucket: null, message: '취소할 주문 장부를 확인하지 못했습니다' };
  }
  const order: Array<'price' | 'normal'> = opts?.strictBucket === true
    ? [opts.bucket as 'price' | 'normal']
    : opts?.bucket === 'normal' ? ['normal', 'price'] : ['price', 'normal'];

  const errs: string[] = [];
  for (const b of order) {
    const path = b === 'price'
      ? `/api/v4/futures/usdt/price_orders/${encodeURIComponent(id)}`
      : `/api/v4/futures/usdt/orders/${encodeURIComponent(id)}`;
    try {
      await gateReq<any>('DELETE', path, { key, secret, testnet });
      return { success: true, bucket: b, message: '주문을 취소했습니다' };
    } catch (e: any) {
      errs.push(`${b}: ${e?.message || e}`);
    }
  }
  return { success: false, bucket: null, message: `취소 실패 — ${errs.join(' / ')}` };
}
