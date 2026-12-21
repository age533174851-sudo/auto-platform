// src/lib/engine/userStrategySignal.ts
//
// **전략 빌더로 만든 전략을 서버 모의 봇이 실제로 돌리는 신호.**
//
// 왜 이것이 없었는가 — 전수 추적한 결과
// ─────────────────────────────────────
// 사용자가 전략 빌더에서 전략을 만들면 `user_strategies` 표에 저장되고,
// 관리자 화면이 `.eq('enabled', true)` 로 **개수까지 센다.** 그런데 그
// 표를 읽어 주문을 만드는 코드는 저장소 전체에 없었다 (기준 SHA
// `308365d3` 에서 `user_strategies` 를 읽는 곳은 4군데이고 전부 동기화·
// 집계였다).
//
// 조건을 평가하는 코드는 있었다 — `/api/autotrade/tick` 이다. 그런데 그
// 라우트의 5번째 줄이 이렇게 적어 뒀다:
//
//     실제 체결은 클라이언트에서 (paper 모드만), 이 API는 평가만.
//
// 그래서 사용자 전략은 **브라우저 탭이 열려 있는 동안만** 평가됐고,
// 체결은 아무도 하지 않았다(`AutoTradeEngine.tsx` 는 모의 체결도 하지
// 않는다 — 탭을 닫으면 청산할 사람이 없기 때문이다).
//
// 한편 서버 모의 봇은 **잘 돌고 있었다**: Worker → `/api/paper/exit-monitor`
// → `runDuePaperAutomation` → `dispatchPaperEntry` → `openPaperPosition`.
// 다만 진입 신호를 `ENTRY_SIGNAL_IDS` 아홉 개 중에서만 골랐다.
//
// 그래서 새 주문 경로를 만들지 않는다. **이미 도는 길의 열 번째 신호**로
// 붙인다. 수량·증거금·손절 집행·청산 감시·수수료는 전부 그대로다.
//
// 이 파일이 지키는 것
// ───────────────────
//  · **조건 판정을 복제하지 않는다.** 화면이 쓰는 `evaluateAll` 과
//    같은 파일을 부른다 — 두 벌이면 화면과 봇이 다른 답을 낸다
//  · **엔진이 모르는 조건은 "안 맞았다"가 아니라 "영원히 안 걸린다"**
//  · **봉이 없으면 종가로 지어내지 않는다** — 쉰다
//  · **사용자가 적은 손절·익절을 낮추지 않는다.** 없으면 대신 정해 주지
//    않고 들어가지 않는다
import type { StrategyCondition } from '@/lib/strategies/types';
// **상대 경로로 부른다.** `scripts/test-paper-runtime.mjs` 는 이 모듈을
// 웹팩 없이 `require.extensions['.ts']` 로 직접 읽는다 — 거기서는 `@/`
// 별칭이 풀리지 않아 `MODULE_NOT_FOUND` 로 **그 시험 전체가 죽는다**
// (실행으로 확인). 위의 `@/lib/strategies/types` 는 타입 전용이라
// 컴파일에서 지워지므로 그 경로를 타지 않는다.
import { conditionShape } from '../strategies/conditionShape';
import type { Bar } from '../risk/bars';
import { snapshotFromCandles, evaluateAll } from '../autotrade/engine';

/** 봇 설정에 저장된 사용자 전략. jsonb 에서 오므로 전부 unknown 으로 받는다 */
export interface UserStrategySignalSpec {
  /** 어느 전략인지 — 로그에 남는다 */
  id?: unknown;
  name?: unknown;
  /** 'buy' | 'sell' */
  action?: unknown;
  conditions?: unknown;
  /** 사용자가 적은 손절(%) — **필수**. 없으면 들어가지 않는다 */
  stopLossPct?: unknown;
  /** 사용자가 적은 익절(%) — 선택 */
  takeProfitPct?: unknown;
  /**
   * 사용자가 빌더에서 적은 **최대 배율**. 저장은 `api/strategies` 가
   * `max_leverage` 로, `api/strategy-accounts` 는 `maxLeverage` 로 한다 —
   * 그래서 두 표기를 다 받는다.
   *
   * **이 신호기는 이 값을 쓰지 않는다.** 수량·증거금은 `paperRunner` 가
   * 정하고, 봇 배율과 이 상한이 어긋나는지도 거기서 판정한다
   * (`ownLeverageCap`). 여기 칸이 있는 이유는 하나다 — 그 판정이
   * 전략에서 값을 읽을 수 있어야 한다.
   */
  maxLeverage?: unknown;
  /** 같은 값의 snake_case 표기 (`api/strategies/route.ts` 가 쓰는 쪽) */
  max_leverage?: unknown;
}

export interface UserStrategySignalVerdict {
  side: 'LONG' | 'SHORT' | null;
  reason: string;
  stopPrice?: number;
  takeProfit?: number;
}

/** 유한한 양수만. `null`·`''`·`NaN`·음수는 "모름"이다 */
/**
 * **진짜 수였던 양수** 하나. 아니면 `null`.
 *
 * 예전에는 `Number(v)` 하나로 판정했다. `Number()` 는 수가 아닌 것도 수로
 * 만든다 — 기준 SHA `242a7deb` 코드에 직접 돌려 본 값:
 *
 *   `true`   → `Number(true)` 가 1
 *   `[5]`    → `Number([5])` 가 5
 *   `['5']`  → 5
 *
 * 이 함수는 세 곳에서 쓰인다: **손절 %** · **익절 %** · **현재가**. 그래서
 * 이 구멍은 세 가지로 터진다 — 참/거짓이 손절 칸에 있으면 사용자가 고르지
 * 않은 **1% 손절**로 진입하고, 현재가 칸에 있으면 **1원짜리 시세**로
 * 판정한다. 참/거짓이나 배열이 금액·퍼센트 칸에 있다는 것은 값이 아니다.
 *
 * 숫자 문자열(`'5'` · `' 5 '`)은 그대로 받는다 — jsonb·폼에서 흔하고,
 * 사람이 고른 값이다. 바꾼 것은 **수가 아니었던 것**뿐이다.
 *
 * **같은 판정이 한 곳 더 있다.** `paperAutomation.readBotUserStrategy` 가
 * 봇 설정의 손절·익절을 `Number()` 로 따로 보고, 그쪽에도 같은 구멍이
 * 있다. 이 함수를 쓰게 바꿔야 둘이 갈리지 않지만 그 파일은 열린 PR
 * **#503** 이 잡고 있어 이 변경에서 건드리지 않았다. 지금은 설정 관문이
 * 더 느슨하고 **신호 쪽이 막으므로**(진입 안 함) 안전한 방향으로 갈린다 —
 * 사용자에게 가는 문장만 덜 정확하다.
 */
export function positiveNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 봉 하나가 쓸 수 있는 모양인가 */
function usableBar(b: unknown): b is Bar {
  if (b == null || typeof b !== 'object') return false;
  const r = b as Record<string, unknown>;
  for (const k of ['open', 'high', 'low', 'close']) {
    const n = Number(r[k]);
    if (!Number.isFinite(n) || n <= 0) return false;
  }
  // 거래량은 0 일 수 있다 — 0 은 "없음"이 아니라 "안 거래됨"이다.
  return Number.isFinite(Number(r.volume));
}

/** 조건을 평가할 만한 봉 수. MACD(12·26·9) 가 가장 길어서 그 기준이다 */
export const USER_STRATEGY_MIN_BARS = 40;

/**
 * 끝에서부터 **끊기지 않고 읽히는** 봉만 돌려준다.
 *
 * 예전에는 `i.bars.filter(usableBar)` 였다. 못 읽은 봉을 **빼고 남은 것을
 * 이어 붙이는** 것이라, 가운데에 구멍이 있어도 그냥 짧아진 시계열이 되고
 * RSI·MACD·일목이 그 구멍을 건너뛴 창에서 계산된다. 기준 SHA `5c29f5d2`
 * 에서 실제로 돌려 보면:
 *
 *   120봉 중 60번째 봉의 고가만 못 읽음 -> side = LONG · 사유에 아무 표시 없음
 *   **마지막 봉**을 못 읽음              -> side = LONG (118번째 봉으로 판정)
 *
 * 마지막 봉이 가장 중요하다 — "지금 들어갈까"를 정하는 봉이다. 그것이
 * 빠진 것을 모르고 들어가면 사용자가 고른 조건과 다른 봉을 본 것이다.
 *
 * 그래서 **구멍 앞은 버리고 뒤쪽 연속 구간만 쓴다.** 구멍이 오래된
 * 것이면 뒤쪽 구간이 충분히 길어 그대로 평가되고, 최근이면 짧아져서
 * 아래의 최소 봉 수에 걸려 쉰다. 어느 쪽이든 **구멍을 건너뛴 창에서
 * 지표를 내지 않는다.**
 */
export function trailingUsableRun(supplied: readonly unknown[] | null | undefined): Bar[] {
  if (!Array.isArray(supplied)) return [];
  let start = supplied.length;
  while (start > 0 && usableBar(supplied[start - 1])) start--;
  return supplied.slice(start) as Bar[];
}

/**
 * 사용자 전략 하나를 지금 봉에 걸어 본다.
 *
 * `side` 가 `null` 이면 들어가지 않는다. **이유를 반드시 적는다** —
 * "아무 일도 안 일어난 화면"과 "조건이 안 맞아서 쉬는 중"은 완전히 다른
 * 상태인데, 이유가 없으면 똑같이 보인다.
 */
export function userStrategySignal(i: {
  spec: UserStrategySignalSpec | null | undefined;
  bars: Bar[] | null | undefined;
  markPrice: number | null | undefined;
}): UserStrategySignalVerdict {
  const spec = i.spec;
  if (!spec) {
    return { side: null, reason: '봇에 사용자 전략이 저장돼 있지 않습니다' };
  }
  const name = String(spec.name ?? spec.id ?? '이름 없는 전략');

  const conditions = Array.isArray(spec.conditions) ? (spec.conditions as StrategyCondition[]) : null;
  if (!conditions || conditions.length === 0) {
    // 조건 없는 전략은 통과가 아니다. **빈 조건을 "전부 충족"으로 읽지 않는다.**
    return { side: null, reason: `'${name}' 에 조건이 하나도 없습니다 — 영원히 걸리지 않습니다` };
  }

  // ★ 조건 줄의 **모양**을 평가기보다 먼저 본다.
  //
  // `conditions` 는 `bot_settings` 의 jsonb 에서 온다 — 이 파일 머리말이
  // 적어 둔 대로 전부 `unknown` 이다. 그 목록에 `null` 이 한 줄 있으면
  // `evaluateAll` 이 **예외를 던진다**(`conditionShape.ts` 에 실행값이
  // 있다). 이 함수에는 try/catch 가 없으므로 그 예외는 그대로 올라가
  // **그 회차가 통째로 죽는다** — 같은 tick 의 다른 봇도 같이 멈춘다.
  //
  // 못 읽은 줄을 빼고 남은 줄로 판정하지 않는다. 조건 3개짜리 전략이
  // 2개만 맞고 들어가면 사용자가 적은 진입조건을 시스템이 지운 것이다.
  const shape = conditionShape(conditions);
  if (!shape.readOk) {
    return { side: null, reason: `'${name}' ${shape.why}` };
  }

  const action = String(spec.action ?? '').toLowerCase();
  const side: 'LONG' | 'SHORT' | null =
    action === 'buy' ? 'LONG' : action === 'sell' ? 'SHORT' : null;
  if (!side) {
    return { side: null, reason: `'${name}' 의 매매 방향이 '${action || '(비어 있음)'}' 입니다` };
  }

  // **손절은 필수다.** 사용자가 안 적었으면 대신 정해 주지 않는다 —
  // 그건 그 사람의 전략을 바꾸는 것이다(`CLAUDE.md`).
  const stopPct = positiveNumber(spec.stopLossPct);
  if (stopPct == null) {
    return { side: null,
      reason: `'${name}' 에 손절(%)이 없습니다 — 모의 주문도 손절이 필수입니다. 대신 정해 주지 않습니다` };
  }
  const tpPct = positiveNumber(spec.takeProfitPct);

  // 봉이 없으면 **종가로 지어내지 않는다.** 이 신호는 쉰다.
  //
  // 못 읽은 봉을 빼고 이어 붙이지도 않는다 — `trailingUsableRun` 머리말에
  // 측정값이 있다. 끝에서부터 끊기지 않는 구간만 쓴다.
  const supplied = Array.isArray(i.bars) ? i.bars : [];
  const bars = trailingUsableRun(supplied);
  const dropped = supplied.length - bars.length;
  if (bars.length < USER_STRATEGY_MIN_BARS) {
    return { side: null,
      reason: `'${name}' 을 평가할 봉이 모자랍니다 (${bars.length}/${USER_STRATEGY_MIN_BARS})`
        + (dropped > 0
          ? ` — 넘어온 ${supplied.length}봉 중 ${dropped}봉이 못 읽히거나 그 앞이라 끊겼습니다`
          : '') };
  }
  // 잘렸으면 **잘린 사실을 사유에 남긴다.** 조용히 짧아지면 왜 판정이
  // 달라졌는지 아무도 모른다.
  const trimNote = dropped > 0
    ? ` · 봉 ${supplied.length}→${bars.length} (구멍 앞을 버렸습니다)` : '';

  const price = positiveNumber(i.markPrice);
  if (price == null) {
    return { side: null, reason: '시세를 확인하지 못했습니다 — 지어낸 가격으로 들어가지 않습니다' };
  }

  // **조건 판정을 복제하지 않는다.** 화면(`/api/autotrade/tick`)이 쓰는
  // 것과 같은 함수다.
  const snap = snapshotFromCandles({
    closes: bars.map(b => Number(b.close)),
    volumes: bars.map(b => Number(b.volume)),
    highs: bars.map(b => Number(b.high)),
    lows: bars.map(b => Number(b.low)),
  });
  const ev = evaluateAll(conditions, snap);

  // 엔진이 모르는 조건이 섞여 있으면 **기다려도 안 걸린다.** 사람이
  // 고쳐야 한다는 것을 그대로 적는다 — "조건 불충족"으로 뭉개면
  // 사용자는 영원히 안 걸릴 봇을 켜 두고 기다린다.
  if (ev.neverPasses && ev.unsupported.length > 0) {
    return { side: null,
      reason: `'${name}' 은 지금 설정으로는 걸리지 않습니다 — 평가기가 모르는 조건: ${ev.unsupported.join(', ')}` };
  }
  if (!ev.allPass) {
    const miss = ev.dataMissing;
    return { side: null,
      reason: `'${name}' 조건 ${ev.passCount}/${ev.details.length} 통과`
            + (miss.length ? ` · 봉 부족으로 못 본 지표: ${miss.join(', ')}` : '')
            + trimNote };
  }

  // 손절·익절은 **사용자가 적은 퍼센트 그대로** 가격으로 바꾼다.
  // `planEntry` 가 `stopPrice`·`takeProfit` 을 받아 그대로 쓴다.
  //
  // **퍼센트가 100 을 넘으면 그 결과는 가격이 아니다.** 빼는 방향(롱의
  // 손절 · 숏의 익절)에서 기준가보다 큰 퍼센트는 0 이나 음수가 된다.
  // 기준 SHA `0a8080eb` 코드에 기준가 100 으로 직접 돌려 본 값:
  //
  //   롱 손절 100%    -> stopPrice 0        숏 익절 100%    -> takeProfit 0
  //   롱 손절 150%    -> stopPrice -50      숏 익절 150%    -> takeProfit -50
  //   롱 손절 1000%   -> stopPrice -900     숏 익절 1000%   -> takeProfit -900
  //
  // 그 값을 그대로 넘기면 `planEntry` 는 폭을 `Math.abs(price - stop)` 로
  // 재기 때문에 **OPEN** 을 돌려준다(같은 SHA 에서 실행 확인: 롱 손절
  // 150% -> kind OPEN · stop -50). 그러면 음수 손절이 모의 장부에
  // 적히고, 청산 판정의 정본(`exitRules.barPrice`)은 0·음수를 "없음"으로
  // 읽으므로 그 포지션은 **무보호**다 — 사용자는 "손절 150%"를 보고
  // 보호받는 줄 안다.
  //
  // 반올림 뒤를 본다. 같은 SHA 에서 손절 `99.999999999%` 는 toFixed(8)
  // 이 0 으로 만들고, `99.99999999%` 는 1e-8 로 남는다 — 경계는 퍼센트가
  // 아니라 **넘기는 값**에 있다.
  //
  // **사용자가 적은 값을 대신 낮추지 않는다**(`CLAUDE.md`). 들어가지 않고
  // 왜인지 적는다 — 고쳐야 하는 것은 전략에 적힌 숫자다.
  const rawStop = side === 'LONG'
    ? price * (1 - stopPct / 100)
    : price * (1 + stopPct / 100);
  const rawTp = tpPct == null ? undefined
    : (side === 'LONG' ? price * (1 + tpPct / 100) : price * (1 - tpPct / 100));

  // 양수 판정은 이 파일의 정본(`positiveNumber`)을 그대로 쓴다 — 같은
  // 판정을 또 적으면 언젠가 둘이 갈린다.
  const stopPrice = positiveNumber(Number(rawStop.toFixed(8)));
  if (stopPrice == null) {
    return { side: null,
      reason: `'${name}' 의 손절 ${stopPct}% 는 기준가 ${price} 에서 손절가 `
            + `${Number(rawStop.toFixed(8))} 가 됩니다 — 가격이 아니어서 진입하지 않습니다.`
            + ' 전략의 손절(%)을 고쳐 주세요 — 대신 낮추지 않습니다' + trimNote };
  }
  const takeProfit = rawTp === undefined ? undefined : positiveNumber(Number(rawTp.toFixed(8)));
  if (rawTp !== undefined && takeProfit == null) {
    return { side: null,
      reason: `'${name}' 의 익절 ${tpPct}% 는 기준가 ${price} 에서 익절가 `
            + `${Number(rawTp.toFixed(8))} 가 됩니다 — 가격이 아니어서 진입하지 않습니다.`
            + ' 전략의 익절(%)을 고쳐 주세요 — 대신 낮추지 않습니다' + trimNote };
  }

  return {
    side,
    reason: `'${name}' 조건 ${ev.passCount}/${ev.details.length} 충족 — ${side}`
          + ` (손절 ${stopPct}%${tpPct == null ? '' : ` · 익절 ${tpPct}%`})`
          + trimNote,
    stopPrice,
    ...(takeProfit == null ? {} : { takeProfit }),
  };
}
