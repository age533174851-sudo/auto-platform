// src/lib/engine/exitRules.ts
//
// **언제 어떤 가격에 나가는가** — 데모와 백테스트가 함께 쓰는 하나의 규칙.
//
// 왜 하나로 합치는가
// ──────────────────
// 지금까지 둘이 달랐다. 데모(paperRunner)는 손절·익절·청산가·보유시간을
// 다 보는데, 백테스트(backtest/engine)는 **넷 다 없었다.** 전략 신호로만
// 사고팔았다.
//
// 그 차이는 한 방향으로만 작동한다: 백테스트에는 손절로 끝나는 거래도,
// 청산으로 날아가는 거래도 없다. 그래서 **백테스트가 항상 더 좋게 나온다.**
// 그리고 그 성적표가 전략 점수(strategyScore) → 자금 배분(allocation)으로
// 흘러 실제 돈의 크기를 정한다. 검증되지 않은 낙관이 자금을 받는다.
//
// 백테스트가 실전보다 유리하면 그 백테스트는 없는 것보다 나쁘다. 없으면
// 모른다는 것을 알지만, 있으면 안다고 믿기 때문이다.
//
// 봉 안에서 무슨 일이 먼저 일어났는가
// ───────────────────────────────────
// OHLC만으로는 고가와 저가 중 **무엇이 먼저였는지 알 수 없다.** 손절과
// 익절이 같은 봉에서 둘 다 닿았을 때, 어느 쪽을 골랐느냐로 성적이 통째로
// 달라진다.
//
// 그래서 **나쁜 쪽을 고른다.** 청산 → 손절 → 익절 → 보유시간 순이다.
// 모르는 것을 유리하게 읽으면 그 성적표는 검증이 아니라 희망이다.

/**
 * 손절·익절·보유시간의 **기본값 한 벌.**
 *
 * 데모(DEFAULT_RUNNER)와 백테스트가 이것을 함께 쓴다. 두 곳에 따로 적으면
 * 한쪽만 바뀌고, 그때 두 성적표는 다른 기계의 성적이 된다.
 */
export const DEFAULT_EXIT = {
  stopPct: 2,
  takeProfitPct: 4,
  maxHoldHours: 72,
} as const;

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface ExitPos {
  side: 'LONG' | 'SHORT';
  /** 진입가 */
  entry: number;
  /** 손절가. 없으면 손절이 없다 */
  stop?: number | null;
  /** 익절가. 없으면 익절이 없다 */
  takeProfit?: number | null;
  /** 청산가. 없으면 청산 판정을 하지 않는다 */
  liquidation?: number | null;
  /** 진입 시각(ms) */
  openedAt: number;
}

export type ExitReason = 'LIQUIDATION' | 'SL' | 'TP' | 'MAX_HOLD';

export interface ExitHit {
  reason: ExitReason;
  /** 실제로 체결됐다고 보는 가격 */
  price: number;
  /** 화면·기록에 그대로 쓴다 */
  note: string;
  /** 봉이 그 값을 **뛰어넘어** 열렸다 — 걸어 둔 가격에 못 받았다는 뜻 */
  gapped: boolean;
  /**
   * **시가를 읽지 못해 갭 여부를 확인하지 못했다.**
   *
   * `gapped: false` 와 섞으면 안 된다. 앞은 "갭이 없었다"는 관측이고
   * 이것은 "모른다"다. 둘을 같은 값으로 적으면 확인 못 한 체결이
   * 깨끗한 체결로 집계된다.
   */
  openUnknown?: boolean;
}

export interface ExitRuleConfig {
  /** 최대 보유 시간(시간). 0이면 시간 청산을 하지 않는다 */
  maxHoldHours: number;
}

/**
 * **주문·설정에 적힌 가격** (손절·익절·청산가).
 *
 * 이 값들은 설정에서 오고 문자열일 수 있어서 `Number()` 변환을 쓴다.
 * 기존 계약이고 바꾸지 않는다.
 */
const pos = (v: any): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * **봉이 들고 온 값** (시가·고가·저가·종가).
 *
 * `pos()`를 여기에 쓰면 안 된다 — `Number()`가 **변환해 버린다.**
 * 2026-12-02 검수에서 실측된 것(기준 main 은 거부, `pos()` 판은 통과):
 *
 *     l: true    → Number(true)  === 1    → `0 < 1 ≤ 손절가` → SL 체결
 *     l: [1]     → Number([1])   === 1    → 같다
 *     l: '0x1'   → Number('0x1') === 1    → 같다
 *     h: [110]   → Number([110]) === 110  → TP 체결
 *     c: true    → 시간 청산 **체결가 1**
 *     o: true    → 손절 **체결가 1** (이것은 기준 main 에도 있던 결함이다)
 *
 * `Number.isFinite`는 변환하지 않으므로 기준 main 은 `true`·`[1]`·`'0x1'`
 * 을 거부했다. 그 엄격함을 잃지 않으면서 0·음수만 더 막는다 —
 * **숫자 타입인 것만** 받는다. 봉은 시세 리더가 이미 숫자로 정규화해서
 * 넘기므로, 숫자가 아닌 값이 왔다는 것은 그 자체로 "못 읽음"이다.
 */
export const barPrice = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;

/**
 * **시각을 읽는다** (봉의 `t` · 포지션의 `openedAt`).
 *
 * 이 파일은 가격을 `barPrice`로 엄격하게 읽으면서 **시각은 날것으로 뺐다.**
 * 같은 객체 안에서 한쪽만 고친 것이고, `bar.t - p.openedAt`은 뺄셈이라
 * `Number()`와 같은 변환을 **연산자가 대신 해 준다.** 2026-12-04 실측
 * (`maxHoldHours: 72`, `bar.t = 1775000000000`):
 *
 *     openedAt: null   → bar.t - null  === bar.t  → MAX_HOLD 즉시 체결
 *     openedAt: true   → bar.t - true  === bar.t-1 → 같다
 *     openedAt: []     → Number([])===0          → 같다
 *     openedAt: ''     → Number('')===0          → 같다
 *     openedAt: '   '  → Number('   ')===0       → 같다
 *
 * 다섯 가지 모두 **일어나지 않은 「최대 보유 72시간 초과」를 적는다.**
 * 반대쪽도 있다 — `'2026-03-01T00:00:00Z'`(DB가 주는 문자열 시각)은
 * `NaN`이 되어 **시간 청산이 조용히 영원히 안 걸린다.** 둘 다 보이지 않는다.
 *
 * `barPrice`와 같은 이유로 **숫자 타입인 것만** 받는다. 봉과 포지션은
 * 리더가 이미 숫자로 정규화해서 넘기므로, 숫자가 아닌 값이 왔다는 것은
 * 그 자체로 "못 읽음"이다. `0`도 거부한다 — 1970년 진입은 없고,
 * `backtest/engine.ts`도 `entryTs > 0`으로 같은 판단을 이미 한다(`:397`).
 */
export const barTime = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;

/**
 * **방향을 읽는다** (`LONG` · `SHORT`).
 *
 * 이 파일은 가격을 `barPrice`로, 시각을 `barTime`으로 엄격하게 읽으면서
 * **방향만 날것으로 뺐다.** 판정이 `'SHORT'` 와의 부등 비교 한 줄이어서,
 * **그 글자와 다른 모든 값이 롱**이었다.
 *
 * 그런데 `paper_positions.side` 는 `TEXT NOT NULL` 이고 CHECK 제약이 없다
 * (`010_paper_trading.sql:14` — 주석만 `-- LONG | SHORT` 다.
 * `052_smoke_tests.sql:27` 에는 CHECK 가 있다). 그리고 포지션을 읽는 두 곳이
 * 그 값을 **정규화하지 않고** 넘긴다:
 *
 *   · `engine/paperAutomation.ts` `openPosition()`  — `side: r.side`
 *   · `app/api/paper/exit-monitor/route.ts`         — `side: r.side`
 *
 * 숏의 손절·청산가는 진입가보다 **위**에 있다. 그래서 롱 부등호
 * (`저가 <= 청산가`)는 숏이 **이익 구간에 있을 때조차 참**이다. 기준 SHA
 * `b1032e91` 코드에 직접 돌려 본 값 — 숏 진입 100 · 손절 105 · 익절 90 ·
 * 청산 112 · 현재가 97(숏에게 이익):
 *
 *     side: 'SHORT'    -> null (안 닫음)                       ← 옳다
 *     side: 'short'    -> LIQUIDATION @ 97 「청산가 112 도달」
 *     side: 'Short'    -> 같다
 *     side: 'SELL'     -> 같다
 *     side: ''         -> 같다
 *     side: null       -> 같다
 *     side: undefined  -> 같다
 *     side: 0          -> 같다
 *
 * **이익 중인 숏이 「청산」으로 닫히고 그 체결이 모의 장부에 남는다.**
 *
 * 그래서 두 가지를 나눈다 — 같은 값을 **다르게 적은 것**은 읽고, **모르는
 * 값**은 읽지 않는다:
 *
 *   · `'long'` · `' SHORT '` 처럼 대소문자·공백만 다른 것은 그 방향으로
 *     읽는다. 지금 `'long'` 은 우연히 롱으로 맞게 돌고 있다 — 그것까지
 *     막으면 **보호받던 포지션이 보호를 잃는다.** 고치려는 것보다 나쁘다.
 *   · `'SELL'` · `''` · `null` · 숫자처럼 **방향을 모르는 것**은 `null` 이다.
 *     `BUY|SELL` 은 주문 표기(`012_live_orders.sql:16`)이고 포지션 표기가
 *     아니다. 둘을 옮기는 규칙을 여기서 **지어내지 않는다**(`CLAUDE.md`).
 */
export const exitSide = (v: unknown): 'LONG' | 'SHORT' | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim().toUpperCase();
  return t === 'LONG' || t === 'SHORT' ? t : null;
};

/**
 * 이 봉에서 나가는가.
 *
 * 나가지 않으면 null.
 *
 * **진입한 봉에 이 함수를 쓰면 안 된다.** 그 봉의 저가는 진입 *전에* 찍힌
 * 것일 수 있어서, 들어가자마자 손절당한 것으로 계산된다. 부르는 쪽이
 * 다음 봉부터 넘겨야 한다.
 */
export function exitOnBar(
  p: ExitPos,
  bar: Bar,
  cfg: ExitRuleConfig,
): ExitHit | null {
  if (!bar) return null;
  // **고가·저가를 가격으로 읽을 수 있어야 한다.** `Number.isFinite`만 보면
  // `0`과 음수가 통과하고, 그러면 저가 0인 봉 하나가 **모든 롱의 손절과
  // 청산을 발동시킨다**(`0 <= 손절가`는 항상 참이다). 2026-12-02 실측:
  // `l: 0`과 `l: -1`이 각각 `SL 95 도달`·`LIQUIDATION 80 도달`을 냈다.
  // 이 저장소의 가격은 전부 양수이므로, 0은 "안 거래됨"이 아니라 "못 읽음"이다.
  //
  // 읽기는 `barPrice`다 — `pos()`는 `Number()`로 `true`·`[1]`·`'0x1'`을
  // 1로 **변환해** 통과시킨다(검수 실측). 봉에는 변환하지 않는 읽기를 쓴다.
  const high = barPrice(bar.h);
  const low = barPrice(bar.l);
  if (high == null || low == null) return null;
  // **방향을 모르면 닫지 않는다** — 가격·시각을 못 읽을 때와 같다.
  //
  // 예전 판정은 `'SHORT'` 가 아닌 **모든 것을 롱**으로 읽어, 이익 중인 숏을
  // 「청산」으로 닫았다. `exitSide` 머리말에 실행값이 있다. 안 닫은 포지션은
  // 다음 회차가 다시 보지만, 지어낸 청산은 장부에 남고 그 뒤의 모든 수치가
  // 그 위에 쌓인다.
  const dir = exitSide(p.side);
  if (dir == null) return null;
  const long = dir === 'LONG';
  // 시가는 **없을 수 있다.** `Number(bar.o)`로 받으면 `null`이 `0`이 되어
  // (실측) `시가 0로 갭` · 체결가 0이 나왔다. 모르면 `null`로 둔다.
  const open = barPrice(bar.o);

  const liq = pos(p.liquidation);
  const stop = pos(p.stop);
  const tp = pos(p.takeProfit);

  // ── 1) 청산 ────────────────────────────────────────────────
  // 가장 나쁜 것이 먼저다. 청산은 손절보다 뒤에 있는 가격이므로, 봉이
  // 거기까지 갔다면 손절도 지나쳐 갔다는 뜻이다. 그래도 순서상 청산을
  // 먼저 보는 이유는 **손절이 실제로 안 걸렸을 수 있기 때문**이다
  // (거래소가 주문을 못 받았거나, 갭으로 건너뛰었거나).
  if (liq != null && (long ? low <= liq : high >= liq)) {
    return fill('LIQUIDATION', liq, `청산가 ${liq} 도달`, long, open, true);
  }

  // ── 2) 손절 ────────────────────────────────────────────────
  if (stop != null && (long ? low <= stop : high >= stop)) {
    return fill('SL', stop, `손절 ${stop} 도달`, long, open, true);
  }

  // ── 3) 익절 ────────────────────────────────────────────────
  //
  // **걸어 둔 가격보다 좋게 받았다고 치지 않는다.** 갭이 유리하게 벌어지면
  // 실제로는 더 좋은 값에 체결되지만, 그 이득을 계산에 넣기 시작하면
  // 백테스트가 실전보다 좋아지는 방향으로만 어긋난다.
  if (tp != null && (long ? high >= tp : low <= tp)) {
    return { reason: 'TP', price: tp, note: `익절 ${tp} 도달`, gapped: false };
  }

  // ── 4) 보유 시간 ───────────────────────────────────────────
  if (cfg.maxHoldHours > 0) {
    // **시각을 못 읽으면 보유 시간을 세지 않는다** — 가격을 못 읽을 때와
    // 같다(위 `high`·`low`·`close`). 세지 않는 쪽이 fail-closed다: 안 닫은
    // 포지션은 다음 회차가 다시 보지만, 지어낸 「보유 초과」는 장부에
    // 남고 그 뒤의 모든 수치가 그 위에 쌓인다. 백테스트에서는 그 성적이
    // strategyScore → allocation 으로 흘러 **실제 자금 크기**를 정한다.
    const barAt = barTime(bar.t);
    const openedAt = barTime(p.openedAt);
    const held = barAt != null && openedAt != null ? barAt - openedAt : null;
    if (held != null && held >= cfg.maxHoldHours * 3_600_000) {
      // 시간 청산은 시장가다 — 종가로 나간다.
      //
      // **종가를 못 읽으면 닫지 않는다.** 검증이 없을 때 실측된 결과는
      // `price: null` · `price: 'x'` · `price: 0` · `price: -5` 였다.
      // 추측한 가격으로 닫으면 그 손익이 장부에 남고 그 뒤의 모든 수치가
      // 그 위에 쌓인다 — `exitOnMark`가 같은 이유로 가격을 모를 때
      // 아무것도 닫지 않는다. 두 곳의 규칙을 같게 둔다.
      const close = barPrice(bar.c);
      if (close == null) return null;
      return {
        reason: 'MAX_HOLD', price: close,
        note: `최대 보유 ${cfg.maxHoldHours}시간 초과`, gapped: false,
      };
    }
  }

  return null;
}

/**
 * 걸어 둔 가격에 받았는가, 아니면 봉이 그것을 뛰어넘어 열렸는가.
 *
 * 갭은 **손절에서 가장 비싸다.** 밤사이 -8%로 열리면 -2% 손절은 -2%가
 * 아니라 -8%다. 손절가에 받았다고 계산하는 백테스트는 그 손실을 통째로
 * 지워 버린다 — 실제로 계좌를 없애는 것이 정확히 그 차이다.
 */
function fill(
  reason: ExitReason, level: number, note: string,
  long: boolean, open: number | null, adverse: boolean,
): ExitHit {
  if (!adverse) return { reason, price: level, note, gapped: false };
  if (open == null) {
    // **갭 여부를 확인하지 못했다.** 예전에는 이것을 `gapped: false`로
    // 적었다 — 즉 "걸어 둔 손절가에 받았다"는 **유리한 쪽**이고, 이 파일이
    // 없애려던 바로 그 어긋남이다(갭은 손절에서 가장 비싸다).
    //
    // 그래도 **닫기는 한다.** 봉이 손절·청산을 실제로 지나갔고, 못 닫는
    // 것은 못 여는 것보다 나쁘다. 아는 값은 걸어 둔 가격뿐이므로 그것을
    // 쓰고, **확인하지 못했다는 사실을 값과 글로 함께 남긴다.**
    return {
      reason, price: level, gapped: false, openUnknown: true,
      note: `${note} — 시가를 읽지 못해 갭 여부를 확인하지 못했습니다`,
    };
  }
  // 롱: 시가가 손절보다 아래면 그 시가에 체결된다 (더 나쁘다)
  const gapped = long ? open < level : open > level;
  return {
    reason,
    price: gapped ? open : level,
    note: gapped
      ? `${note} — 시가 ${open}로 갭, 걸어 둔 가격에 못 받았습니다`
      : note,
    gapped,
  };
}

/**
 * 지금 시세 하나만 아는 경우(실시간 데모).
 *
 * 봉이 없으므로 시가=고가=저가=종가인 봉으로 만들어 **같은 함수**에 넘긴다.
 * 규칙을 두 벌 쓰지 않기 위해서다 — 데모와 백테스트가 다른 답을 내면
 * 어느 쪽이 맞는지 알 방법이 없다.
 */
export function exitOnMark(
  p: ExitPos, markPrice: number | null, nowMs: number, cfg: ExitRuleConfig,
): ExitHit | null {
  const m = Number(markPrice);
  // 가격을 모르면 아무것도 닫지 않는다. 추측한 가격으로 닫으면 그 손익이
  // 장부에 남고, 그 뒤의 모든 수치가 그 위에 쌓인다.
  if (!Number.isFinite(m) || m <= 0) return null;
  return exitOnBar(p, { t: nowMs, o: m, h: m, l: m, c: m }, cfg);
}
