// src/lib/engine/userStrategySignal.test.ts
//
// **전략 빌더로 만든 전략이 서버에서 실제로 도는가.**
//
// 기준 SHA `308365d3` 에서 전수 추적한 결과: `user_strategies` 를 읽는
// 코드는 4군데이고 전부 동기화·집계였다. 주문을 만드는 코드는 없었다.
// 조건 평가기(`/api/autotrade/tick`)는 "평가만" 한다고 스스로 적어 뒀고,
// 브라우저(`AutoTradeEngine.tsx`)는 모의 체결조차 하지 않는다.
//
// 이 시험이 지키는 것
// ───────────────────
//  · 조건이 맞으면 **사용자가 적은 손절·익절 그대로** 방향이 나온다
//  · 엔진이 모르는 조건은 "안 맞았다"가 아니라 **"영원히 안 걸린다"**
//  · 봉·시세·손절이 없으면 **지어내지 않고 쉰다**
//  · 다른 아홉 신호는 이 데이터를 **보지 않는다** (성적표 비교 가능성)
import { test, eq, assert } from '../../test/harness';
import {
  userStrategySignal, USER_STRATEGY_MIN_BARS, trailingUsableRun, positiveNumber,
  type UserStrategySignalSpec,
} from './userStrategySignal';
import { entrySignal, ENTRY_SIGNAL_IDS, ENTRY_SIGNAL_LABEL } from './entrySignals';
import { planEntry, DEFAULT_RUNNER } from './paperRunner';
import { readBotUserStrategy, parsePaperAutomationControl } from './paperAutomation';
import type { Bar } from '../risk/bars';
import { conditionShape, conditionReadable } from '../strategies/conditionShape';

// ── 고정구 ───────────────────────────────────────────────────
// 난수를 안 쓴다. 돌 때마다 다른 수가 나오면 빨간 줄을 재현할 수 없다.
function risingBars(n = 60): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) {
    const close = 100 + i * 0.4 + Math.sin(i / 3) * 1.2;
    out.push({
      openTime: 1_700_000_000_000 + i * 60_000,
      open: close - 0.1, high: close * 1.01, low: close * 0.99, close, volume: 1000 + (i % 7) * 50,
    });
  }
  return out;
}
const BARS = risingBars();
const PRICE = BARS[BARS.length - 1].close;

const buyRsi = (over: UserStrategySignalSpec = {}): UserStrategySignalSpec => ({
  id: 'u1', name: '내 RSI 전략', action: 'buy',
  conditions: [{ indicator: 'RSI', operator: '>=', value: 50 }],
  stopLossPct: 2, takeProfitPct: 5, ...over,
});

export function runUserStrategySignalTests() {
  console.log('[사용자 전략 — 서버 모의 봇이 실제로 돌리는가]');

  test('★ 조건이 맞으면 방향이 나오고, 손절·익절은 사용자가 적은 그대로다', () => {
    const v = userStrategySignal({ spec: buyRsi(), bars: BARS, markPrice: PRICE });
    eq(v.side, 'LONG');
    // 손절 2% → 가격 × 0.98. **깎지 않는다.**
    assert(Math.abs(v.stopPrice! - PRICE * 0.98) < 1e-6, `손절 ${v.stopPrice} vs ${PRICE * 0.98}`);
    assert(Math.abs(v.takeProfit! - PRICE * 1.05) < 1e-6, `익절 ${v.takeProfit}`);
    assert(v.reason.includes('내 RSI 전략'), v.reason);
  });

  test('sell 은 SHORT 이고 손절·익절 방향이 뒤집힌다', () => {
    const v = userStrategySignal({ spec: buyRsi({ action: 'sell' }), bars: BARS, markPrice: PRICE });
    eq(v.side, 'SHORT');
    assert(v.stopPrice! > PRICE, `숏 손절이 기준가 아래다: ${v.stopPrice}`);
    assert(v.takeProfit! < PRICE, `숏 익절이 기준가 위다: ${v.takeProfit}`);
  });

  test('★ 엔진이 모르는 조건은 "영원히 안 걸린다"로 적는다', () => {
    const v = userStrategySignal({
      spec: buyRsi({ conditions: [{ indicator: 'Ichimoku' }] }), bars: BARS, markPrice: PRICE });
    eq(v.side, null);
    assert(v.reason.includes('걸리지 않습니다'), v.reason);
    assert(v.reason.includes('Ichimoku'), v.reason);
  });

  test('조건이 안 맞으면 몇 개 통과했는지 적는다', () => {
    const v = userStrategySignal({
      spec: buyRsi({ conditions: [{ indicator: 'RSI', operator: '<=', value: 1 }] }),
      bars: BARS, markPrice: PRICE });
    eq(v.side, null);
    assert(v.reason.includes('0/1'), v.reason);
    assert(!v.reason.includes('걸리지 않습니다'), `기다리면 될 것을 안 된다고 적었다: ${v.reason}`);
  });

  test('★ 봉이 모자라면 종가로 지어내지 않고 쉰다', () => {
    const few = BARS.slice(0, USER_STRATEGY_MIN_BARS - 1);
    const v = userStrategySignal({ spec: buyRsi(), bars: few, markPrice: PRICE });
    eq(v.side, null);
    assert(v.reason.includes('봉이 모자랍니다'), v.reason);
    eq(userStrategySignal({ spec: buyRsi(), bars: null, markPrice: PRICE }).side, null);
    eq(userStrategySignal({ spec: buyRsi(), bars: undefined, markPrice: PRICE }).side, null);
  });

  test('값이 깨진 봉은 세지 않는다', () => {
    const broken = BARS.map(b => ({ ...b, high: NaN }));
    const v = userStrategySignal({ spec: buyRsi(), bars: broken, markPrice: PRICE });
    eq(v.side, null);
    assert(v.reason.includes('0/'), v.reason);   // 쓸 수 있는 봉이 0개
  });

  test('★ 손절이 없으면 대신 정해 주지 않는다', () => {
    for (const bad of [undefined, null, 0, -1, 'abc', NaN]) {
      const v = userStrategySignal({
        spec: buyRsi({ stopLossPct: bad as any }), bars: BARS, markPrice: PRICE });
      eq(v.side, null);
      assert(v.reason.includes('손절'), v.reason);
    }
  });

  test('익절은 선택이다 — 없으면 익절 없이 들어간다', () => {
    const v = userStrategySignal({
      spec: buyRsi({ takeProfitPct: undefined }), bars: BARS, markPrice: PRICE });
    eq(v.side, 'LONG');
    eq(v.takeProfit, undefined);
  });

  test('시세를 모르면 들어가지 않는다', () => {
    for (const p of [null, undefined, 0, -1, NaN]) {
      eq(userStrategySignal({ spec: buyRsi(), bars: BARS, markPrice: p as any }).side, null);
    }
  });

  test('방향을 모르면 들어가지 않는다', () => {
    for (const a of ['', 'long', 'BUY ', undefined, null, 1]) {
      const v = userStrategySignal({ spec: buyRsi({ action: a as any }), bars: BARS, markPrice: PRICE });
      eq(v.side, null);
      assert(v.reason.includes('방향'), v.reason);
    }
  });

  test('조건이 하나도 없으면 통과가 아니다', () => {
    for (const c of [[], null, undefined, 'x']) {
      const v = userStrategySignal({ spec: buyRsi({ conditions: c as any }), bars: BARS, markPrice: PRICE });
      eq(v.side, null);
      assert(v.reason.includes('조건이 하나도 없습니다'), v.reason);
    }
    eq(userStrategySignal({ spec: null, bars: BARS, markPrice: PRICE }).side, null);
  });

  // ══ 배선 — 만들어 놓고 안 쓰는 것을 막는다 ══

  test('★ entrySignal 이 user-strategy 를 이 함수로 보낸다', () => {
    const v = entrySignal('user-strategy', {
      trend: null, view: null, markPrice: PRICE, bars: BARS, userStrategy: buyRsi() });
    eq(v.side, 'LONG');
    // 같은 입력을 직접 부른 것과 같아야 한다 — 두 길이 갈라지면 안 된다.
    const direct = userStrategySignal({ spec: buyRsi(), bars: BARS, markPrice: PRICE });
    eq(v.reason, direct.reason);
    eq(v.stopPrice, direct.stopPrice);
  });

  test('★ 다른 신호는 사용자 전략 데이터를 보지 않는다', () => {
    // 보면 저장소가 적어 둔 전략의 판정이 사용자 데이터에 따라 달라지고,
    // 그러면 전략들의 성적표를 비교할 수 없다.
    for (const id of ENTRY_SIGNAL_IDS) {
      if (id === 'user-strategy') continue;
      const withSpec = entrySignal(id, {
        trend: 'uptrend', view: null, markPrice: PRICE, bars: BARS, nowMs: 1_700_003_600_000,
        userStrategy: buyRsi() });
      const without = entrySignal(id, {
        trend: 'uptrend', view: null, markPrice: PRICE, bars: BARS, nowMs: 1_700_003_600_000 });
      eq(withSpec.side, without.side);
      eq(withSpec.reason, without.reason);
    }
  });

  test('★ 목록·라벨·라우팅 표가 빠짐없이 채워져 있다', () => {
    assert((ENTRY_SIGNAL_IDS as readonly string[]).includes('user-strategy'),
      '목록에 없으면 화면이 고를 수 없다');
    for (const id of ENTRY_SIGNAL_IDS) {
      assert(!!ENTRY_SIGNAL_LABEL[id], `${id} 에 라벨이 없다`);
      const v = entrySignal(id, { trend: null, view: null, markPrice: null, bars: null });
      assert(!v.reason.includes('알 수 없는 진입 전략'), `${id} 가 라우팅 표에 없다`);
    }
  });

  test('★ planEntry 가 사용자 전략으로 실제 주문 계획을 만든다 (끝까지)', () => {
    const r: any = planEntry({
      symbol: 'BTCUSDT', regimeStatus: 'ok', trend: 'uptrend', view: null,
      bars: BARS, markPrice: PRICE, availableUsd: 10_000, openCount: 0,
      signal: 'user-strategy', userStrategy: buyRsi(), nowMs: 1_700_003_600_000,
      cfg: { ...DEFAULT_RUNNER, maxOpenPositions: 1 },
    } as any);
    eq(r.kind, 'OPEN');
    eq(r.side, 'LONG');
    assert(r.quantity > 0, `수량이 0이다: ${r.quantity}`);
    // **사용자가 적은 손절 2% 가 그대로 쓰인다** — 공용 기본값으로 덮이지 않는다.
    assert(Math.abs(r.stopPrice - PRICE * 0.98) < 1e-4, `손절이 바뀌었다: ${r.stopPrice}`);
    assert(Math.abs(r.takeProfit - PRICE * 1.05) < 1e-4, `익절이 바뀌었다: ${r.takeProfit}`);
  });

  test('planEntry 는 전략이 쉬면 들어가지 않는다', () => {
    const r: any = planEntry({
      symbol: 'BTCUSDT', regimeStatus: 'ok', trend: 'uptrend', view: null,
      bars: BARS, markPrice: PRICE, availableUsd: 10_000, openCount: 0,
      signal: 'user-strategy', userStrategy: buyRsi({ conditions: [{ indicator: 'Ichimoku' }] }),
      nowMs: 1_700_003_600_000, cfg: { ...DEFAULT_RUNNER, maxOpenPositions: 1 },
    } as any);
    eq(r.kind, 'NONE');
    assert(r.reason.includes('Ichimoku'), r.reason);
  });

  // ══ 설정 검증 — 모양이 틀리면 조용히 다른 전략으로 돌지 않는다 ══

  test('★ 설정에서 읽을 때 모양이 틀리면 사유를 적고 거부한다', () => {
    const cases: Array<[any, string]> = [
      [{ userStrategy: 'nope' }, '모양'],
      [{ userStrategy: { conditions: [] } }, '조건'],
      [{ userStrategy: { conditions: [{}], action: 'buy', stopLossPct: 2 } }, '지표'],
      [{ userStrategy: { conditions: [{ indicator: 'RSI' }], action: 'hold', stopLossPct: 2 } }, '방향'],
      [{ userStrategy: { conditions: [{ indicator: 'RSI' }], action: 'buy' } }, '손절'],
      [{ userStrategy: { conditions: [{ indicator: 'RSI' }], action: 'buy', stopLossPct: 0 } }, '손절'],
      [{ userStrategy: { conditions: [{ indicator: 'RSI' }], action: 'buy', stopLossPct: 2, takeProfitPct: 'x' } }, '익절'],
    ];
    for (const [cfg, word] of cases) {
      const r = readBotUserStrategy(cfg);
      eq(r.spec, null);
      assert(!!r.bad && r.bad.includes(word), `'${word}' 사유가 없다: ${r.bad}`);
    }
  });

  test('안 적은 것과 틀린 것을 구분한다', () => {
    // 안 적었으면 저장된 것을 지켜야 하므로 사유가 없어야 한다.
    eq(readBotUserStrategy({}).bad, null);
    eq(readBotUserStrategy({}).spec, null);
    eq(readBotUserStrategy(null).bad, null);
  });

  test('올바른 전략은 그대로 읽힌다', () => {
    const r = readBotUserStrategy({ userStrategy: buyRsi() });
    eq(r.bad, null);
    assert(r.spec != null, '읽히지 않았다');
    eq(String(r.spec!.name), '내 RSI 전략');
  });

  test('★ 봇 켜기 요청이 모양 틀린 전략을 400으로 거절한다', () => {
    const base = { action: 'start', botId: 'btcusdt-user-strategy', symbol: 'BTCUSDT', interval: 60 };
    eq(parsePaperAutomationControl({ ...base, userStrategy: { conditions: [] } } as any), null);
    eq(parsePaperAutomationControl({ ...base, userStrategy: 'nope' } as any), null);
    const ok = parsePaperAutomationControl({ ...base, signal: 'user-strategy', userStrategy: buyRsi() } as any);
    assert(ok != null, '올바른 요청이 거절됐다');
    eq(ok!.signal, 'user-strategy');
    assert(ok!.userStrategy != null, '전략이 안 실렸다');
  });

  test('전략을 안 보낸 요청은 그대로 통과한다 (저장된 것을 지킨다)', () => {
    const r = parsePaperAutomationControl({
      action: 'start', botId: 'btcusdt-trend-follow', symbol: 'BTCUSDT', interval: 60 } as any);
    assert(r != null, '거절됐다');
    eq(r!.userStrategy, null);   // null = "안 적었다"
  });

  // ── 일목구름으로 만든 전략 (코인 단타가 아닌 쪽) ──────────────
  //
  // 전략 빌더는 '일목구름'을 고르게 해 준다. 기준 SHA `163c3f33` 에서는
  // 그 전략이 **영원히 진입하지 않았다** — 평가기에 분기가 없어서
  // `neverPasses` 가 됐다. 실측 출력:
  //
  //   side = null | reason = '…' 은 지금 설정으로는 걸리지 않습니다
  //                — 평가기가 모르는 조건: Ichimoku
  //
  // 아래 두 시험이 그 자리를 잠근다.

  const ICH_BARS = risingBars(120);          // 실제 경로가 가져오는 수(limit=120)
  const ICH_PRICE = ICH_BARS[ICH_BARS.length - 1].close;

  test('★ 일목 교차 조건만으로 만든 전략이 실제로 방향을 낸다', () => {
    const spec: UserStrategySignalSpec = {
      id: 'ich-1', name: '일목 전환선 스윙', action: 'buy',
      stopLossPct: 2, takeProfitPct: 5,
      conditions: [{ indicator: 'Ichimoku', operator: 'golden_cross' }] as never,
    };
    const v = userStrategySignal({ spec, bars: ICH_BARS, markPrice: ICH_PRICE });
    eq(v.side, 'LONG');
    assert(!v.reason.includes('모르는 조건'), `아직 미지원으로 적는다: ${v.reason}`);
    // 손절·익절은 **사용자가 적은 퍼센트 그대로**다. 낮추지 않는다.
    assert(Math.abs(v.stopPrice! - ICH_PRICE * 0.98) < 1e-6, `손절 ${v.stopPrice}`);
    assert(Math.abs(v.takeProfit! - ICH_PRICE * 1.05) < 1e-6, `익절 ${v.takeProfit}`);
  });

  test('★ 구름 조건은 78봉 미만이면 "영원히 안 걸린다"가 아니라 "봉 부족"이다', () => {
    const spec: UserStrategySignalSpec = {
      id: 'ich-2', name: '일목 구름 위 돌파', action: 'buy', stopLossPct: 1.5,
      conditions: [{ indicator: 'Ichimoku', operator: 'breakout_above' }] as never,
    };
    const few = risingBars(60);
    const v = userStrategySignal({ spec, bars: few, markPrice: few[few.length - 1].close });
    eq(v.side, null);
    assert(v.reason.includes('못 본 지표'), `봉 부족으로 안 적었다: ${v.reason}`);
    assert(!v.reason.includes('모르는 조건'), `기다려도 소용없다고 적었다: ${v.reason}`);
    // 봉이 쌓이면 걸린다 — 같은 전략을 120봉으로 다시 본다.
    const full = userStrategySignal({ spec, bars: ICH_BARS, markPrice: ICH_PRICE });
    eq(full.side, 'LONG');
  });

  // ── 못 읽은 봉을 빼고 이어 붙이지 않는다 ──────────────────────
  //
  // 예전에는 `i.bars.filter(usableBar)` 였다. 기준 SHA `5c29f5d2` 에서
  // 실제로 돌려서:
  //
  //   120봉 중 60번째 봉의 고가만 못 읽음 -> side = LONG, 사유에 표시 없음
  //   **마지막 봉**을 못 읽음              -> side = LONG (118번째 봉으로 판정)
  //
  // 마지막 봉이 "지금 들어갈까"를 정하는 봉이다. 그게 빠진 것을 모르고
  // 들어가면 사용자가 고른 조건과 **다른 봉**을 본 것이다.

  /** 한 봉만 못 읽게 만든다 (고가를 NaN 으로) */
  function holedAt(n: number, at: number): Bar[] {
    const out = risingBars(n);
    out[at] = { ...out[at], high: Number.NaN };
    return out;
  }
  const GAP_SPEC: UserStrategySignalSpec = {
    id: 'gap', name: '구멍 전략', action: 'buy', stopLossPct: 2,
    conditions: [{ indicator: 'EMA', operator: '>', period: 20 }] as never,
  };
  const px = (b: Bar[]) => b[b.length - 1].close;

  test('★ 가운데 구멍이 있으면 뒤쪽 연속 구간만 쓰고, 잘린 것을 적는다', () => {
    const bars = holedAt(120, 60);
    const v = userStrategySignal({ spec: GAP_SPEC, bars, markPrice: px(bars) });
    // 60번째가 끊기므로 뒤쪽 59봉만 남는다 (61..119)
    assert(v.reason.includes('120→59'), `잘린 것을 안 적었다: ${v.reason}`);
    eq(v.side, 'LONG');
  });

  test('★ 가장 최근 봉을 못 읽으면 진입하지 않는다', () => {
    const bars = holedAt(120, 119);
    const v = userStrategySignal({ spec: GAP_SPEC, bars, markPrice: px(risingBars(120)) });
    eq(v.side, null);
    assert(v.reason.includes('0/'), `봉 0개로 안 적었다: ${v.reason}`);
    assert(v.reason.includes('120봉'), `넘어온 수를 안 적었다: ${v.reason}`);
  });

  test('★ 구멍이 오래된 것이면 그대로 판정한다', () => {
    const bars = holedAt(120, 0);
    const v = userStrategySignal({ spec: GAP_SPEC, bars, markPrice: px(bars) });
    eq(v.side, 'LONG');
    assert(v.reason.includes('120→119'), `잘린 것을 안 적었다: ${v.reason}`);
  });

  test('★ 구멍이 최근이라 최소 봉 수에 못 미치면 쉰다', () => {
    const bars = holedAt(120, 100);          // 뒤쪽 19봉만 남는다
    const v = userStrategySignal({ spec: GAP_SPEC, bars, markPrice: px(bars) });
    eq(v.side, null);
    assert(v.reason.includes(`19/${USER_STRATEGY_MIN_BARS}`), `봉 수를 안 적었다: ${v.reason}`);
  });

  test('★ 전부 읽히면 사유에 봉 표시가 붙지 않는다 (기존 문구 유지)', () => {
    const bars = risingBars(120);
    const v = userStrategySignal({ spec: GAP_SPEC, bars, markPrice: px(bars) });
    eq(v.side, 'LONG');
    assert(!v.reason.includes('→'), `안 잘렸는데 표시가 붙었다: ${v.reason}`);
  });

  test('★ trailingUsableRun 은 끝에서부터 끊긴다', () => {
    const good = risingBars(10);
    eq(trailingUsableRun(good).length, 10);
    eq(trailingUsableRun(holedAt(10, 9)).length, 0);    // 마지막이 나쁘면 빈 것이다
    eq(trailingUsableRun(holedAt(10, 0)).length, 9);
    eq(trailingUsableRun(holedAt(10, 5)).length, 4);
    eq(trailingUsableRun([]).length, 0);
    eq(trailingUsableRun(null).length, 0);
    eq(trailingUsableRun(undefined).length, 0);
  });

  test('★ 거래량을 못 읽은 봉도 끊는다 — 0 은 끊지 않는다', () => {
    const nanVol = risingBars(10);
    nanVol[5] = { ...nanVol[5], volume: Number.NaN };
    eq(trailingUsableRun(nanVol).length, 4);
    // 거래량 0 은 "안 거래됨"이고 "못 읽음"이 아니다
    const zeroVol = risingBars(10);
    zeroVol[5] = { ...zeroVol[5], volume: 0 };
    eq(trailingUsableRun(zeroVol).length, 10);
  });

  // ══ 수가 아니었던 것을 수로 만들지 않는다 ══
  //
  // 손절 % · 익절 % · 현재가를 읽는 자리가 한 함수다. 예전에는 `Number(v)`
  // 하나로 판정했고, `Number(true)` 가 1 · `Number([5])` 가 5 라서 참/거짓과
  // 배열이 **금액·퍼센트로 통과했다.** 기준 SHA `242a7deb` 코드에 직접
  // 돌려 본 값이 이것이다:
  //
  //   markPrice: true    → side=LONG · stopPrice 0.98  (1원짜리 시세로 진입)
  //   markPrice: [50000] → side=LONG · stopPrice 49000
  //   stopLossPct: true  → 1% 손절로 통과
  //
  // 이 함수 머리말이 적어 둔 말이 "지어낸 가격으로 들어가지 않습니다" 인데
  // 그 관문이 바로 여기서 뚫려 있었다.

  test('★ positiveNumber: 수가 아니었던 것은 null — 참/거짓·배열을 숫자로 만들지 않는다', () => {
    for (const bad of [true, false, [5], ['5'], [], {}, null, undefined, '', '   ',
                       'abc', Number.NaN, Infinity, -Infinity, 0, -1, '0', '-1']) {
      eq(positiveNumber(bad), null, `${JSON.stringify(bad)} 를 수로 읽었다`);
    }
  });

  test('positiveNumber: 사람이 고른 값은 그대로 받는다 (동작 불변)', () => {
    eq(positiveNumber(5), 5);
    eq(positiveNumber(0.5), 0.5);
    eq(positiveNumber('5'), 5);
    eq(positiveNumber(' 5 '), 5);      // 폼·jsonb 에서 흔하다
    eq(positiveNumber('2.5'), 2.5);
    eq(positiveNumber(50000), 50000);
  });

  test('★ 시세 칸에 참/거짓·배열이 오면 진입하지 않는다 — 지어낸 가격으로 들어가지 않는다', () => {
    const spec: UserStrategySignalSpec = {
      name: 'T', action: 'buy',
      conditions: [{ indicator: 'RSI', operator: '>=', value: 0 } as any],
      stopLossPct: 2,
    };
    const bars = risingBars(200);
    for (const bad of [true, [50000], ['50000'], {}, 'abc']) {
      const v = userStrategySignal({ spec, bars, markPrice: bad as any });
      eq(v.side, null, `markPrice=${JSON.stringify(bad)} 로 진입했다`);
      eq(v.stopPrice, undefined, '지어낸 가격으로 손절가를 만들었다');
      assert(String(v.reason).includes('시세를 확인하지 못'), `사유: ${v.reason}`);
    }
    // 읽을 수 있는 시세는 그대로 돈다
    for (const ok of [50000, '50000', ' 50000 ']) {
      const v = userStrategySignal({ spec, bars, markPrice: ok as any });
      eq(v.side, 'LONG', `markPrice=${JSON.stringify(ok)} 가 막혔다`);
      eq(v.stopPrice, 49000);
    }
  });

  test('★ 비숫자 손절은 진입을 막고, 비숫자 선택 익절은 익절가를 만들지 않는다', () => {
    const bars = risingBars(200);
    const base = {
      name: 'T', action: 'buy',
      conditions: [{ indicator: 'RSI', operator: '>=', value: 0 } as any],
    };
    // 손절: 못 읽으면 대신 정해 주지 않는다 → 진입 없음
    for (const bad of [true, [2], ['2'], {}, 'abc', 0, -1]) {
      const v = userStrategySignal({ spec: { ...base, stopLossPct: bad } as any, bars, markPrice: 50000 });
      eq(v.side, null, `stopLossPct=${JSON.stringify(bad)} 로 진입했다`);
      assert(String(v.reason).includes('손절'), `사유: ${v.reason}`);
    }
    // 익절: 못 읽으면 **익절 없이** 돈다 (손절은 있으므로 진입은 막지 않는다)
    for (const bad of [true, [3], {}, 'abc']) {
      const v = userStrategySignal({
        spec: { ...base, stopLossPct: 2, takeProfitPct: bad } as any, bars, markPrice: 50000 });
      eq(v.side, 'LONG', `takeProfitPct=${JSON.stringify(bad)} 가 진입을 막았다`);
      eq(v.takeProfit, undefined, '못 읽은 익절로 익절가를 만들었다');
    }
    // 읽을 수 있는 익절은 그대로 쓰인다
    const good = userStrategySignal({
      spec: { ...base, stopLossPct: 2, takeProfitPct: '4' } as any, bars, markPrice: 50000 });
    eq(good.side, 'LONG');
    eq(good.takeProfit, 52000);
  });

  test('★ 설정 읽기부터 PAPER 진입 계획까지 비숫자 가격·손절을 거절한다', () => {
    const run = (spec: UserStrategySignalSpec, markPrice: unknown) => {
      const configured = readBotUserStrategy({ userStrategy: spec });
      return planEntry({
        symbol: 'BTCUSDT', regimeStatus: 'ok', regimeReason: '',
        trend: 'uptrend', view: null, bars: risingBars(200),
        markPrice, availableUsd: 10_000, openCount: 0,
        signal: 'user-strategy', userStrategy: configured.spec,
        nowMs: 1_700_003_600_000,
        cfg: { ...DEFAULT_RUNNER, takeProfitPct: 0 },
      } as any);
    };
    for (const action of ['buy', 'sell'] as const) {
      for (const stopLossPct of [true, [2], ['2']]) {
        eq(run(buyRsi({ action, stopLossPct }), 50000).kind, 'NONE',
          `${action}: 비숫자 손절이 진입 계획으로 통과했다`);
      }
      for (const price of [true, [50000], ['50000']]) {
        eq(run(buyRsi({ action }), price).kind, 'NONE',
          `${action}: 비숫자 시세가 진입 계획으로 통과했다`);
      }
      for (const stopLossPct of [2, '2']) {
        const good = run(buyRsi({ action, stopLossPct }), '50000');
        assert(good.kind === 'OPEN', `${action}: 읽을 수 있는 설정이 막혔다`);
        if (good.kind !== 'OPEN') continue;
        eq(good.stopPrice, action === 'buy' ? 49000 : 51000);
        assert(good.quantity > 0, '정상 설정의 수량이 사라졌다');
      }
    }
  });

  // ══ 가격이 아닌 보호가 ══════════════════════════════════════
  //
  // 퍼센트를 가격으로 바꾸면 **가격이 아닌 값**이 나올 수 있다. 빼는
  // 방향 — 롱의 손절, 숏의 익절 — 에서 100% 이상은 0 이나 음수가 된다.
  // 기준 SHA `0a8080eb` 에 기준가 100 으로 직접 돌려 본 값:
  //
  //   롱 손절 150%  -> stopPrice -50  · planEntry kind **OPEN**
  //   숏 익절 150%  -> takeProfit -50 · planEntry kind **OPEN**
  //
  // 음수 손절이 모의 장부에 적히면 청산 판정의 정본(`exitRules.barPrice`)
  // 이 0·음수를 "없음"으로 읽으므로 그 포지션은 무보호다. 사용자는
  // "손절 150%"를 보고 보호받는 줄 안다.
  //
  // **대신 낮추지 않는다**(`CLAUDE.md`) — 들어가지 않고 이유를 적는다.

  test('★ 가격이 될 수 없는 손절·익절로는 진입하지 않는다', () => {
    // [라벨, action, 손절%, 익절%, 사유에 들어가야 하는 값]
    const CASES: Array<[string, 'buy' | 'sell', number, number | undefined, string]> = [
      ['롱 손절 100%',  'buy',  100,  undefined, '0'],
      ['롱 손절 150%',  'buy',  150,  undefined, '-50'],
      ['롱 손절 1000%', 'buy',  1000, undefined, '-900'],
      ['숏 익절 100%',  'sell', 2,    100,       '0'],
      ['숏 익절 150%',  'sell', 2,    150,       '-50'],
      ['숏 익절 1000%', 'sell', 2,    1000,      '-900'],
    ];
    // 첫 실패에서 멈추면 나머지 경우가 가려진다 — 전부 모아 한 번에 적는다.
    const bad: string[] = [];
    for (const [label, action, sl, tp, shown] of CASES) {
      const v = userStrategySignal({
        spec: buyRsi({ action, stopLossPct: sl, ...(tp === undefined ? {} : { takeProfitPct: tp }) }),
        bars: BARS, markPrice: 100,
      });
      if (v.side !== null) bad.push(`${label}: side ${v.side} (진입했다)`);
      if (v.stopPrice !== undefined) bad.push(`${label}: stopPrice ${v.stopPrice} 를 내놓았다`);
      if (v.takeProfit !== undefined) bad.push(`${label}: takeProfit ${v.takeProfit} 를 내놓았다`);
      if (!v.reason.includes('가격이 아니어서')) bad.push(`${label}: 사유가 이유를 안 적는다 — ${v.reason}`);
      // 계산된 값을 사유에 그대로 적는다 — 사용자가 고칠 곳을 알 수 있어야 한다.
      if (!v.reason.includes(shown)) bad.push(`${label}: 사유에 ${shown} 가 없다 — ${v.reason}`);
      // 사용자의 숫자를 깎아 통과시키지 않았다는 것도 사유에 남는다.
      if (!v.reason.includes('대신 낮추지 않습니다')) bad.push(`${label}: 낮추지 않았음을 안 적는다 — ${v.reason}`);
    }
    assert(bad.length === 0, bad.join('\n  '));
  });

  test('대조군 — 가격이 되는 퍼센트는 그대로 통과한다', () => {
    const long = userStrategySignal({ spec: buyRsi(), bars: BARS, markPrice: 100 });
    eq(long.side, 'LONG');
    eq(long.stopPrice, 98);
    eq(long.takeProfit, 105);
    const short = userStrategySignal({ spec: buyRsi({ action: 'sell' }), bars: BARS, markPrice: 100 });
    eq(short.side, 'SHORT');
    eq(short.stopPrice, 102);
    eq(short.takeProfit, 95);
  });

  test('★ 경계는 퍼센트가 아니라 넘기는 값에 있다', () => {
    // 반올림(toFixed(8)) **뒤의 값**으로 판정한다. 같은 SHA 에서 실측:
    //   99.99999999%  -> 1e-8  (가격이다 — 통과)
    //   99.999999999% -> 0     (가격이 아니다 — 거절)
    const pass = userStrategySignal({
      spec: buyRsi({ stopLossPct: 99.99999999 }), bars: BARS, markPrice: 100 });
    eq(pass.side, 'LONG', `1e-8 손절이 막혔다 — ${pass.reason}`);
    eq(pass.stopPrice, 1e-8);

    const refuse = userStrategySignal({
      spec: buyRsi({ stopLossPct: 99.999999999 }), bars: BARS, markPrice: 100 });
    eq(refuse.side, null, `반올림이 0 으로 만든 손절이 통과했다 — ${refuse.reason}`);
    eq(refuse.stopPrice, undefined);
  });

  test('★ 퍼센트 상한을 지어내지 않고 계산된 보호가의 유한성을 본다', () => {
    const wideShort = userStrategySignal({
      spec: buyRsi({ action: 'sell', stopLossPct: 150, takeProfitPct: 5 }),
      bars: BARS, markPrice: 100,
    });
    eq(wideShort.side, 'SHORT');
    eq(wideShort.stopPrice, 250);
    eq(wideShort.takeProfit, 95);
    const wideLong = userStrategySignal({
      spec: buyRsi({ stopLossPct: 2, takeProfitPct: 150 }), bars: BARS, markPrice: 100,
    });
    eq(wideLong.side, 'LONG');
    eq(wideLong.stopPrice, 98);
    eq(wideLong.takeProfit, 250);
    for (const [action, tp, field] of [
      ['buy', 5, '익절'], ['sell', undefined, '손절'],
    ] as const) {
      const overflow = userStrategySignal({
        spec: buyRsi({ action, stopLossPct: 2, takeProfitPct: tp }),
        bars: BARS, markPrice: Number.MAX_VALUE,
      });
      eq(overflow.side, null, '유한한 입력의 계산 결과가 Infinity인데 신호가 생겼다');
      eq(overflow.stopPrice, undefined);
      eq(overflow.takeProfit, undefined);
      assert(overflow.reason.includes(field), '계산할 수 없는 보호가의 종류를 알려야 한다');
    }
  });

  test('★ planEntry 까지 — 가격이 아닌 보호가가 OPEN 으로 나가지 않는다', () => {
    const run = (action: 'buy' | 'sell', sl: number, tp?: number) => planEntry({
      symbol: 'BTCUSDT', regimeStatus: 'ok', regimeReason: '',
      trend: 'uptrend', view: null, bars: risingBars(200),
      markPrice: 100, availableUsd: 10_000, openCount: 0,
      signal: 'user-strategy',
      userStrategy: buyRsi({ action, stopLossPct: sl, ...(tp === undefined ? {} : { takeProfitPct: tp }) }),
      nowMs: 1_700_003_600_000,
      // 러너가 자기 익절을 대신 넣으면 익절 쪽 구멍이 가려진다 — 끈다.
      cfg: { ...DEFAULT_RUNNER, takeProfitPct: 0 },
    } as any);

    const bad: string[] = [];
    for (const [label, action, sl, tp] of [
      ['롱 손절 150%', 'buy',  150, undefined],
      ['숏 익절 150%', 'sell', 2,   150],
    ] as Array<[string, 'buy' | 'sell', number, number | undefined]>) {
      const a: any = run(action, sl, tp);
      if (a.kind !== 'NONE') {
        bad.push(`${label}: kind ${a.kind} · stop ${a.stopPrice} · tp ${a.takeProfit}`);
      }
    }
    // 정상 설정은 그대로 열린다 — 관문이 전부를 막은 것이 아니다.
    const ok: any = run('buy', 2, 5);
    assert(ok.kind === 'OPEN', `정상 설정이 막혔다 — ${ok.reason}`);
    if (ok.kind === 'OPEN') {
      if (ok.stopPrice !== 98) bad.push(`대조군 손절이 98 이 아니다: ${ok.stopPrice}`);
      if (ok.takeProfit !== 105) bad.push(`대조군 익절이 105 가 아니다: ${ok.takeProfit}`);
    }
    assert(bad.length === 0, bad.join('\n  '));
  });

  // ── 조건 줄의 **모양** — 평가기가 예외를 던지던 자리 ────────────
  //
  // `evaluateCondition` 의 첫 줄은 `const { indicator, value } = cond;` 다.
  // `conditions` 에 `null` 이 한 줄 있으면 거기서 TypeError 가 난다.
  // 이 함수에는 try/catch 가 없으므로 그 예외는 그대로 올라가 **그 회차가
  // 통째로 죽는다** — 같은 tick 의 다른 봇 진입·청산도 같이 멈춘다.
  //
  // 기준 SHA `b1032e91` 코드에 직접 돌려 본 값:
  //   userStrategySignal({ conditions: [null], ... })
  //     -> TypeError: Cannot destructure property 'indicator' of 'cond' as it is null
  test('★ 조건 줄이 조건의 모양이 아니면 — 예외가 아니라 쉰다', () => {
    const bad: string[] = [];
    for (const [label, conditions] of [
      ['null 한 줄',     [null]],
      ['undefined 한 줄', [undefined]],
      ['문자열 한 줄',     ['RSI > 30']],
      ['숫자 한 줄',      [42]],
      ['참/거짓 한 줄',    [true]],
      ['중첩 배열 한 줄',   [[]]],
    ] as Array<[string, unknown[]]>) {
      let v: any;
      try {
        v = userStrategySignal({ spec: buyRsi({ conditions }), bars: BARS, markPrice: PRICE });
      } catch (e: any) {
        bad.push(`${label}: 예외가 올라왔다 — ${e?.message}`);
        continue;
      }
      if (v.side !== null) bad.push(`${label}: side 가 ${v.side} 다 — 들어가면 안 된다`);
      if (!/조건의 모양이 아닙니다/.test(v.reason)) bad.push(`${label}: 사유가 모양을 말하지 않는다 — ${v.reason}`);
      if (v.stopPrice !== undefined) bad.push(`${label}: 들어가지 않는데 손절가를 냈다 — ${v.stopPrice}`);
    }
    assert(bad.length === 0, bad.join('\n  '));
  });

  // **못 읽은 줄을 빼고 남은 줄로 판정하면 안 된다.** 그러면 조건 2개짜리
  // 전략이 1개만 맞아도 들어간다 — 사용자가 적은 진입조건을 시스템이
  // 지우는 것이다(`CLAUDE.md`).
  test('★ 못 읽은 줄을 빼고 남은 줄로 통과시키지 않는다', () => {
    const v = userStrategySignal({
      spec: buyRsi({ conditions: [{ indicator: 'RSI', operator: '>=', value: 50 }, null] }),
      bars: BARS, markPrice: PRICE,
    });
    assert(v.side === null, `조건 2줄 중 1줄을 못 읽었는데 ${v.side} 로 들어갔다 — ${v.reason}`);
    assert(/2번째/.test(v.reason), `몇 번째 줄인지 말하지 않는다 — ${v.reason}`);
    // 같은 전략에서 그 줄만 제대로 들어 있으면 **들어간다** — 관문이
    // 전부를 막은 것이 아니다.
    const ok = userStrategySignal({
      spec: buyRsi({ conditions: [{ indicator: 'RSI', operator: '>=', value: 50 }] }),
      bars: BARS, markPrice: PRICE,
    });
    assert(ok.side === 'LONG', `대조군이 막혔다 — ${ok.reason}`);
  });

  // 모양 판정은 **모양만** 본다. 지표·연산자를 아는지는 평가기의 일이다 —
  // 그 판정을 모양 쪽에 또 적으면 둘이 갈린다. 빈 객체는 모양이 맞으므로
  // 그대로 평가기로 가고, 거기서 "모르는 조건"이 된다.
  test('★ 빈 객체는 모양 관문이 막지 않는다 — 평가기의 UNSUPPORTED 로 간다', () => {
    const v = userStrategySignal({ spec: buyRsi({ conditions: [{}] }), bars: BARS, markPrice: PRICE });
    assert(v.side === null, `빈 조건으로 들어갔다 — ${v.reason}`);
    assert(!/조건의 모양이 아닙니다/.test(v.reason),
      `모양 관문이 평가기의 일까지 했다 — ${v.reason}`);
    assert(/걸리지 않습니다/.test(v.reason), `평가기 경로로 가지 않았다 — ${v.reason}`);
  });

  test('★ conditionShape — 자리는 1 부터 세고, 목록이 아니면 읽지 못한 것이다', () => {
    const bad: string[] = [];
    const a = conditionShape([{ indicator: 'RSI' }, null, 'x']);
    if (a.readOk) bad.push('못 읽은 줄이 둘인데 readOk 가 true 다');
    if (a.unreadableAt.join(',') !== '2,3') bad.push(`자리가 2,3 이 아니다: ${a.unreadableAt.join(',')}`);
    if (a.total !== 3) bad.push(`total 이 3 이 아니다: ${a.total}`);

    const b = conditionShape([{ indicator: 'RSI' }]);
    if (!b.readOk) bad.push(`전부 객체인데 readOk 가 false 다 — ${b.why}`);
    if (b.why !== '') bad.push(`읽혔는데 사유가 있다 — ${b.why}`);

    // 빈 목록은 **모양 문제가 아니다** — 호출부가 각자의 문장으로 막는다.
    if (!conditionShape([]).readOk) bad.push('빈 목록을 모양 문제로 막았다');

    for (const notList of [null, undefined, 'x', 42, {}] as unknown[]) {
      if (conditionShape(notList as any).readOk) bad.push(`목록이 아닌데 통과했다: ${String(notList)}`);
    }
    if (!conditionReadable({})) bad.push('빈 객체를 모양 불량으로 읽었다');
    if (conditionReadable([])) bad.push('배열을 조건 한 줄로 읽었다');
    assert(bad.length === 0, bad.join('\n  '));
  });

  // ── 경로가 둘이다 — 화면 평가기도 **같은 함수**로 막는다 ──────────
  //
  // `/api/autotrade/tick` 의 `conditions` 는 요청 본문이다. 같은 `null`
  // 한 줄이면 `evaluateAll` 이 예외를 던지고 라우트는 **500** 이 된다
  // (기준 SHA `b1032e91` 에서 실제 핸들러를 불러 확인: TypeError 가
  // 핸들러 밖으로 나갔다). 화면에는 "평가 실패 (status 500)" 만 남는다.
  //
  // 판정을 여기 또 적지 않는다 — 봇과 화면이 **같은 `conditionShape`** 를
  // 쓰는지 이 시험이 본다.
  test('★ 화면 평가기도 같은 관문으로 막는다 — 500 이 아니라 400', async () => {
    const candlesPath = require.resolve('../marketCandles');
    const routePath   = require.resolve('../../app/api/autotrade/tick/route');
    const prevCandles = require.cache[candlesPath];
    const prevRoute   = require.cache[routePath];
    try {
      const real = require(candlesPath);
      const closes: number[] = [], volumes: number[] = [], highs: number[] = [], lows: number[] = [];
      let p = 100;
      for (let i = 0; i < 150; i++) { p *= 1.002; closes.push(p); volumes.push(1000 + i); highs.push(p * 1.001); lows.push(p * 0.998); }
      require.cache[candlesPath] = {
        ...(prevCandles as any),
        exports: { ...real, fetchCandles: async () => ({ closes, volumes, highs, lows }) },
      } as any;
      delete require.cache[routePath];
      const { POST } = require(routePath);

      const hit = async (conditions: unknown) => {
        const res = await POST(new Request('http://t/api/autotrade/tick', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ asset: 'BTC', market: 'crypto', timeframe: '1h', conditions }),
        }) as any);
        return { status: res.status, body: await res.json() };
      };

      const bad: string[] = [];
      for (const [label, conditions] of [
        ['null 한 줄',   [null]],
        ['문자열 한 줄',   ['RSI > 30']],
        ['정상 + null',  [{ indicator: 'RSI', operator: '>', value: 30 }, null]],
      ] as Array<[string, unknown[]]>) {
        let r: { status: number; body: any };
        try { r = await hit(conditions); }
        catch (e: any) { bad.push(`${label}: 예외가 핸들러 밖으로 나갔다 (500) — ${e?.message}`); continue; }
        if (r.status !== 400) bad.push(`${label}: status 가 ${r.status} 다`);
        if (r.body?.error !== 'unreadable_condition') bad.push(`${label}: error 가 ${r.body?.error} 다`);
        if (!r.body?.message) bad.push(`${label}: 화면에 보여 줄 message 가 없다`);
      }

      // 대조군 — 읽히는 조건은 그대로 평가된다. 관문이 전부를 막은 것이 아니다.
      const ok = await hit([{ indicator: 'RSI', operator: '>', value: 30 }]);
      if (ok.status !== 200) bad.push(`대조군이 막혔다 — status ${ok.status} ${JSON.stringify(ok.body).slice(0, 120)}`);
      if (ok.status === 200 && typeof ok.body?.evaluation?.allPass !== 'boolean') {
        bad.push('대조군 응답에 evaluation 이 없다');
      }
      assert(bad.length === 0, bad.join('\n  '));
    } finally {
      if (prevCandles) require.cache[candlesPath] = prevCandles; else delete require.cache[candlesPath];
      if (prevRoute)   require.cache[routePath]   = prevRoute;   else delete require.cache[routePath];
    }
  });
}
