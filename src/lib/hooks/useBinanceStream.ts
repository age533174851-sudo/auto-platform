'use client';
// src/lib/hooks/useBinanceStream.ts
//
// Binance 선물 실시간 스트림 (호가·현재가·변동률).
//
// 왜 필요한가
// ───────────
// TradingPage의 호가창은 현재가 주변에 Math.random()으로 수량을 만들어
// 보여주고 있었다. 화면은 그럴듯하지만 실제 시장 깊이와 무관하므로,
// 그걸 보고 슬리피지나 체결 강도를 판단하면 틀린 판단을 하게 된다.
//
// 심볼 하나당 연결 하나
// ─────────────────────
// 예전에는 훅을 부르는 곳마다 소켓을 새로 열었다. 터미널만 해도 상단
// 가격·호가창·주문폼 셋이 같은 심볼을 보므로 depth20@100ms 스트림이
// 세 벌 들어왔다. 모바일에서는 그게 그대로 배터리와 데이터가 된다.
//
// 그래서 심볼별 허브를 모듈 수준에 두고 구독자가 나눠 쓴다.
// 마지막 구독자가 떠나도 곧바로 끊지 않는다 — 탭을 옮기거나 시트를
// 여닫을 때마다 붙었다 떨어지면 그게 더 비싸다.
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  type StreamMarket, hubKey, wsStreamUrl, ticker24hUrl, markPriceUrl,
  parseTicker24h, parseMarkPrice, depthRowsOf,
} from '../trading/streamEndpoints';

export type { StreamMarket } from '../trading/streamEndpoints';

export interface DepthLevel { price: number; qty: number }

export interface StreamState {
  /** 매도 호가 — 낮은 가격부터 */
  asks: DepthLevel[];
  /** 매수 호가 — 높은 가격부터 */
  bids: DepthLevel[];
  /** 최근 체결 (최신이 앞). 선물 체결 스트림이 오지 않아 현재는 비어 있다 */
  trades: { price: number; qty: number; time: number; buyerMaker: boolean }[];
  lastPrice: number | null;
  /**
   * `lastPrice`가 무엇인가. **체결가가 아니다.**
   *
   * 지금은 항상 `'QUOTE_MID'` — 최우선 매수/매도 호가의 중간값이다.
   * 표시에는 쓰되 봉의 OHLC로는 쓰지 않는다. 언젠가 실제 체결 스트림
   * (`@aggTrade`)을 붙이면 그때 `'TRADE'`가 생기고, 그 값만 봉에 얹을
   * 수 있다. 값과 출처를 같이 들고 다녀야 나중에 구별할 수 있다.
   */
  lastPriceKind: 'QUOTE_MID';
  markPrice: number | null;
  changePct: number | null;
  // ── 24시간 통계 (REST) ──
  // 못 받은 칸은 null이다. 0으로 적으면 고가 0 · 거래량 0이 화면에 뜬다.
  high24h: number | null;
  low24h: number | null;
  /** 기준통화 거래량 (예: BTC 수량) */
  volume24h: number | null;
  /** 상대통화 거래량 (예: USDT 금액) */
  quoteVolume24h: number | null;
  /** 이 상태가 어느 시장의 값인지. 현물 화면에 선물 값이 섞이지 않게 한다. */
  market: StreamMarket | null;
  status: 'connecting' | 'live' | 'reconnecting' | 'error' | 'idle';
  /** 마지막으로 데이터가 도착한 시각 (ms). 없으면 한 번도 못 받았다 */
  lastMessageAt: number | null;
  // ── 값별 수신 시각 ──
  // 하나로 묶으면 안 된다. 호가는 100ms마다 오고 변동률은 5초마다 오므로,
  // 같은 나이 표시를 붙이면 둘 중 하나는 반드시 거짓말이 된다.
  /** 호가(depth) 수신 시각 */
  depthAt: number | null;
  /** 현재가(bookTicker) 수신 시각 */
  priceAt: number | null;
  /** 24시간 변동률(REST) 수신 시각 */
  changeAt: number | null;
  /**
   * 연결은 살아 있는데 데이터가 멈춘 상태.
   *
   * status만으로는 부족하다. 실제로 겪은 문제가 정확히 이것이었다 —
   * Binance가 연결은 받아주고 데이터는 안 보내서 화면에 '● 실시간'이
   * 떠 있는데 호가는 비어 있었다. onclose가 안 오므로 재연결 로직도
   * 돌지 않는다. 연결 여부(status)와 신선도(stale)는 다른 축이다.
   */
  stale: boolean;
  error?: string;
}

export const EMPTY_STREAM: StreamState = {
  asks: [], bids: [], trades: [],
  lastPrice: null, lastPriceKind: 'QUOTE_MID', markPrice: null, changePct: null,
  high24h: null, low24h: null, volume24h: null, quoteVolume24h: null,
  market: null,
  status: 'idle', lastMessageAt: null, stale: false,
  depthAt: null, priceAt: null, changeAt: null,
};

const MAX_BACKOFF_MS = 30_000;
// depth는 100ms마다 온다. 8초면 80회를 놓친 것이므로 정상이 아니다.
const STALE_MS = 8_000;
// 여기까지 조용하면 소켓이 살아 있어도 죽은 것으로 보고 다시 붙는다.
const DEAD_MS = 25_000;
// 감시 주기. 표시 지연을 1초 이내로 유지한다.
const WATCHDOG_MS = 1_000;
// 마지막 구독자가 떠난 뒤 실제로 끊기까지 기다리는 시간.
// 시트를 여닫을 때마다 재연결하면 그게 더 비싸다.
const LINGER_MS = 10_000;

/**
 * 심볼 하나를 담당하는 연결. 구독자 수와 무관하게 소켓은 하나다.
 *
 * React 밖에 두는 이유: 컴포넌트 수명과 연결 수명이 달라야 한다.
 * 패널이 사라졌다고 연결까지 끊으면, 다시 열 때마다 처음부터 받는다.
 */
class SymbolHub {
  readonly symbol: string;
  readonly market: StreamMarket;
  private state: StreamState;
  private listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  private retry = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lingerTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMsgAt: number | null = null;
  // 연결 유예의 시작일 뿐, 실제 데이터 수신 증거로 내보내지 않는다.
  private openedAt: number | null = null;
  private tickerRequest = 0;
  private markRequest = 0;
  private closed = false;

  constructor(market: StreamMarket, symbol: string) {
    this.market = market;
    this.symbol = symbol;
    this.state = { ...EMPTY_STREAM, market, status: 'connecting' };
  }

  getState = (): StreamState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    if (this.lingerTimer) { clearTimeout(this.lingerTimer); this.lingerTimer = null; }
    if (!this.ws && !this.reconnectTimer && !this.closed) this.start();
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size === 0) this.scheduleClose();
    };
  };

  private emit(patch: Partial<StreamState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(fn => fn());
  }

  private start() {
    if (typeof window === 'undefined' || !this.symbol) return;
    this.closed = false;
    this.connect();
    this.watchdog = setInterval(this.tick, WATCHDOG_MS);
    this.poll();
    this.pollTimer = setInterval(this.poll, 5_000);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  private scheduleClose() {
    if (this.lingerTimer) return;
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = null;
      if (this.listeners.size > 0) return;   // 그 사이 다시 붙었다
      this.destroy();
      HUBS.delete(hubKey(this.market, this.symbol));
    }, LINGER_MS);
  }

  private destroy() {
    this.closed = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisible);
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      // onclose가 재연결을 걸지 않도록 핸들러를 먼저 떼어낸다
      ws.onopen = null; ws.onmessage = null; ws.onerror = null; ws.onclose = null;
      try { ws.close(); } catch { /* 이미 닫힘 */ }
    }
  }

  private connect() {
    // ── 스트림 선택 ──
    // 이 서비스가 닿는 범위에서 Binance 선물 스트림이 선별적으로 제한된다.
    // 실측(2026-07): 9초 동안
    //   depth20     정상        bookTicker  1737건
    //   aggTrade    0건         ticker      0건
    //   markPrice   0건         kline_1m    0건
    // 체결·시세 계열은 오지 않고 호가·북 계열만 온다. 현물 aggTrade는 오지만
    // 선물 호가에 현물 체결을 섞으면 서로 다른 시장의 값이 한 화면에 놓인다.
    // 그래서 오는 것만 쓴다: depth(호가) + bookTicker(최우선 호가 → 현재가).
    //
    // 주소는 시장이 정한다. 예전에는 심볼만 보고 무조건 선물에 붙어서
    // 현물 화면도 선물 호가를 보고 있었다.
    const url = wsStreamUrl(this.market, this.symbol);
    if (!url) {
      this.emit({ status: 'error', error: '스트림 주소를 만들 수 없는 심볼입니다' });
      return;
    }

    this.emit({ status: this.retry ? 'reconnecting' : 'connecting' });

    let ws: WebSocket;
    try { ws = new WebSocket(url); }
    catch (e: any) {
      this.emit({ status: 'error', error: e?.message || 'WebSocket 생성 실패' });
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retry = 0;
      // 연결됐다고 데이터가 오는 것은 아니다. 시계는 여기서 시작하되
      // 실제 수신이 없으면 곧 stale로 넘어간다.
      this.openedAt = Date.now();
      this.lastMsgAt = null;
      this.emit({ status: 'live', stale: false, lastMessageAt: null, error: undefined });
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg: any;
      try { msg = JSON.parse(ev.data); } catch { return; }
      const stream = msg?.stream;
      const d = msg?.data;
      const symbol = this.symbol.toLowerCase();
      // ACK·heartbeat·다른 종목·손상된 프레임은 시세 수신이 아니다.
      if (!d || (d.s !== undefined && d.s !== this.symbol.toUpperCase())) return;
      const number = (raw: unknown): number | null => {
        if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw))) return null;
        const n = Number(raw);
        return Number.isFinite(n) ? n : null;
      };

      if (stream === `${symbol}@depth20@100ms`) {
        // 선물은 {a, b}, 현물은 {asks, bids}로 온다. 스트림 이름은 같다.
        // 한쪽만 읽으면 현물 호가창이 오류 없이 조용히 빈 채로 뜬다.
        const rows = depthRowsOf(d);
        if (!rows) return;
        const toLevels = (raw: any[]): DepthLevel[] | null => {
          const levels: DepthLevel[] = [];
          for (const row of raw) {
            if (!Array.isArray(row) || row.length < 2) return null;
            const price = number(row[0]), qty = number(row[1]);
            if (price === null || price <= 0 || qty === null || qty < 0) return null;
            if (qty > 0) levels.push({ price, qty });
          }
          return levels;
        };
        const asks = toLevels(rows.asks), bids = toLevels(rows.bids);
        if (!asks || !bids) return;
        this.lastMsgAt = Date.now();
        this.emit({ asks, bids, depthAt: this.lastMsgAt, lastMessageAt: this.lastMsgAt, stale: false });
        return;
      }

      if (stream === `${symbol}@bookTicker`) {
        // b/a = 최우선 매수/매도 호가. 체결가 스트림이 오지 않으므로
        // 이 둘의 중간값을 현재가로 쓴다.
        //
        // **이건 체결가가 아니다.** venue가 이 값에 거래가 일어났다고 말한
        // 적이 없다 — 스프레드 한가운데라 실제로는 아무도 그 가격에 사고
        // 팔지 않았을 수 있다. 표시(현재가·호가 중간)에는 충분하지만
        // **봉의 시가·고가·저가·종가로 적으면 안 된다**
        // (`lastPriceKind`가 그 사실을 들고 다닌다).
        const bid = number(d.b), ask = number(d.a);
        if (bid === null || ask === null || bid <= 0 || ask < bid || !Number.isFinite(bid + ask)) return;
        this.lastMsgAt = Date.now();
        this.emit({ lastPrice: (bid + ask) / 2, priceAt: this.lastMsgAt, lastMessageAt: this.lastMsgAt, stale: false });
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.emit({ status: 'reconnecting', error: '연결 오류' });
    };

    ws.onclose = () => {
      if (this.ws !== ws || this.closed) return;
      this.ws = null;
      // 지수 백오프. Binance는 24시간마다 정상적으로 끊으므로 재연결은 예외가 아니다.
      const wait = Math.min(1000 * 2 ** this.retry, MAX_BACKOFF_MS);
      this.retry += 1;
      // stale은 '연결됐는데 조용함'을 뜻한다. 끊긴 상태는 status가 말해주므로
      // 둘을 동시에 켜두면 같은 사실을 두 번 말하게 된다.
      this.emit({ status: 'reconnecting', stale: false });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.closed) this.connect();
      }, wait);
    };
  }

  // ── 무응답 감시 ──
  //   8초 무응답 → stale 표시 (사용자에게 알린다)
  //  25초 무응답 → 소켓을 강제로 닫는다 (onclose가 백오프 재연결을 건다)
  private tick = () => {
    const last = this.lastMsgAt;
    const since = last ?? this.openedAt;
    if (since === null) return;                    // 아직 연결 중
    const age = Date.now() - since;

    if (this.state.status === 'live') {
      const nextStale = age > STALE_MS;
      if (nextStale !== this.state.stale || this.state.lastMessageAt !== last) {
        this.emit({ stale: nextStale, lastMessageAt: last });
      }
    }

    if (age > DEAD_MS && this.ws && this.ws.readyState === WebSocket.OPEN) {
      // 닫으면 onclose가 지수 백오프로 다시 붙인다. 여기서 직접 connect를
      // 부르면 백오프를 건너뛰어 재연결 폭주가 된다.
      try { this.ws.close(); } catch { /* 이미 닫힘 */ }
    }
  };

  // ── 24시간 변동률 (REST) ──
  // @ticker 스트림이 오지 않으므로 REST로 받는다. 5초 주기면 충분하다 —
  // 24시간 변동률은 초 단위로 의미가 바뀌는 값이 아니다.
  private poll = async () => {
    if (this.closed) return;
    await Promise.all([this.pollTicker(), this.pollMark()]);
  };

  private pollTicker = async () => {
    const url = ticker24hUrl(this.market, this.symbol);
    if (!url) return;
    const request = ++this.tickerRequest;
    try {
      const r = await fetch(url);
      if (!r.ok || this.closed) return;
      const t = parseTicker24h(await r.json());
      // JSON 수신 중에도 해제되거나 다음 조회가 시작될 수 있다. 늦은
      // 응답으로 이전 값을 새 관측처럼 덮어쓰지 않는다.
      if (!t || this.closed || request !== this.tickerRequest) return;
      // 칸마다 따로 담는다. 하나를 못 읽었다고 나머지를 버리지 않고,
      // 못 읽은 칸을 0으로 적지도 않는다 — null 그대로 화면까지 간다.
      this.emit({
        changePct: t.changePct, high24h: t.high, low24h: t.low,
        volume24h: t.volume, quoteVolume24h: t.quoteVolume,
        changeAt: Date.now(),
      });
    } catch { /* 실패하면 다음 주기에 다시 시도 */ }
  };

  // 마크가격은 선물에만 있다. 현물이면 markPriceUrl이 null이라 아무것도
  // 하지 않는다 — 없는 값을 현재가로 대신 채우지 않는다.
  private pollMark = async () => {
    const url = markPriceUrl(this.market, this.symbol);
    if (!url) return;
    const request = ++this.markRequest;
    try {
      const r = await fetch(url);
      if (!r.ok || this.closed) return;
      const mark = parseMarkPrice(await r.json());
      if (this.closed || request !== this.markRequest) return;
      if (mark !== null) this.emit({ markPrice: mark });
    } catch { /* 실패하면 다음 주기에 다시 시도 */ }
  };

  // 탭이 다시 보일 때 연결이 죽어 있으면 살린다
  private onVisible = () => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    if (this.closed) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      this.retry = 0;
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      this.connect();
    }
  };
}

const HUBS = new Map<string, SymbolHub>();

function getHub(market: StreamMarket, symbol: string): SymbolHub {
  const key = hubKey(market, symbol);
  let h = HUBS.get(key);
  if (!h) { h = new SymbolHub(market, symbol); HUBS.set(key, h); }
  return h;
}

/** 열려 있는 연결 수 — 진단·테스트용 */
export function activeStreamCount(): number {
  return HUBS.size;
}

/**
 * @param symbol   'BTCUSDT' 형식. 빈 값이면 연결하지 않는다.
 * @param enabled  false면 구독하지 않는다 (패널이 닫혀 있을 때 등)
 * @param market   기본값 'USDM'. 기존 호출부는 전부 선물 화면이었으므로
 *                 기본값을 바꾸면 조용히 동작이 달라진다. 현물 값을 보려면
 *                 호출부가 'SPOT'이라고 **말해야** 한다.
 */
export function useBinanceStream(
  symbol: string,
  enabled = true,
  market: StreamMarket = 'USDM',
): StreamState {
  const on = enabled && !!symbol;
  // 훅을 여러 곳에서 불러도 같은 시장·심볼이면 소켓은 하나다.
  const [hub, setHub] = useState<SymbolHub | null>(() => (on ? getHub(market, symbol) : null));

  useEffect(() => {
    setHub(on ? getHub(market, symbol) : null);
  }, [symbol, on, market]);

  return useSyncExternalStore(
    hub ? hub.subscribe : noopSubscribe,
    hub ? hub.getState : getEmpty,
    getEmpty,   // 서버 렌더에서는 빈 상태
  );
}

const noopSubscribe = () => () => {};
const getEmpty = () => EMPTY_STREAM;

/** 호가 총량 대비 누적 비율 — 깊이 막대 그리기용 */
export function depthBars(levels: DepthLevel[]): { level: DepthLevel; cumPct: number }[] {
  const total = levels.reduce((a, l) => a + l.qty, 0);
  if (total <= 0) return levels.map(level => ({ level, cumPct: 0 }));
  let cum = 0;
  return levels.map(level => {
    cum += level.qty;
    return { level, cumPct: (cum / total) * 100 };
  });
}

/**
 * 호가 잔량 기준 매수 비중 (0~100).
 *
 * 원래는 체결(aggTrade)로 매수·매도 강도를 재려 했으나 그 스트림이 오지
 * 않는다. 대신 실제로 오는 호가 잔량으로 계산한다. 체결 강도와 같은 값은
 * 아니다 — "지금 어느 쪽에 주문이 더 쌓여 있는가"를 뜻한다.
 * 화면에서도 '호가 잔량'이라고 표기해야 오해가 없다.
 */
export function bookImbalance(state: Pick<StreamState, 'asks' | 'bids'>): number | null {
  const bidQty = state.bids.reduce((a, l) => a + l.qty, 0);
  const askQty = state.asks.reduce((a, l) => a + l.qty, 0);
  const total = bidQty + askQty;
  return total > 0 ? (bidQty / total) * 100 : null;
}
