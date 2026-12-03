// src/lib/strategies/wedomScaleIn.test.ts
//
// **이 시험이 지키는 것: 분할이 물타기가 되지 않고, 모르는 것으로 닫지 않는다.**
//
// #724 작업 17번이 적은 웨돔 규칙 셋 중 저장소에 **없던 둘**을 구현했다
// (반익반본은 이미 `engine/asymmetricExit.ts` 등에 있다).
import { test, eq, assert } from '../../test/harness';
import type { Bar } from '../risk/bars';
import {
  wedomScaleIn, wedomWeakBounce,
  WEDOM_SCALE_IN_DEFAULTS, WEDOM_WEAK_BOUNCE_DEFAULTS,
} from './wedomScaleIn';
import { entrySignal, ENTRY_SIGNAL_IDS, ENTRY_SIGNAL_LABEL, parseEntrySignal, DEFAULT_ENTRY_SIGNAL } from '../engine/entrySignals';

/** 봉 하나 */
const bar = (o: number, h: number, l: number, c: number, v = 100): Bar =>
  ({ openTime: 0, open: o, high: h, low: l, close: c, volume: v });

/** 고점 `peak`를 만들고 현재가를 `now`로 두는 20봉 */
const pullbackBars = (peak: number, now: number): Bar[] => {
  const out: Bar[] = [];
  for (let k = 0; k < 19; k += 1) out.push(bar(peak - 1, peak, peak - 2, peak - 1));
  out.push(bar(now, now, now, now));
  return out;
};

export function runWedomScaleInTests() {
  console.log('[웨돔 눌림 사다리 — 더 싸졌으니 더 산다가 되지 않는다]');

  const ATR = 10;

  test('상승 추세 눌림 1단계에 닿으면 들어간다', () => {
    // 고점 1000, ATR 10, 1단계 0.8 ATR = 8 → 992 이하
    const d = wedomScaleIn({ bars: pullbackBars(1000, 990), atr: ATR, trendUp: true, filledSteps: 0 });
    eq(d.side, 'LONG');
    eq(d.step, 1);
    assert(d.pullbackAtr != null && d.pullbackAtr >= 0.8, `되돌림이 1단계에 못 닿았다: ${d.pullbackAtr}`);
    assert(d.reason.includes('1/3번째 눌림 구간'), d.reason);
  });

  test('1단계에 못 닿으면 기다린다 — 신호를 만들지 않는다', () => {
    const d = wedomScaleIn({ bars: pullbackBars(1000, 996), atr: ATR, trendUp: true, filledSteps: 0 });
    eq(d.side, null);
    eq(d.step, null);
    assert(d.reason.includes('아직 못 닿았습니다'), d.reason);
  });

  test('★ 같은 단계에서 두 번 넣지 않는다 — 그러면 분할이 아니다', () => {
    const bars = pullbackBars(1000, 990);   // 1 ATR 되돌림 → 1단계
    eq(wedomScaleIn({ bars, atr: ATR, trendUp: true, filledSteps: 0 }).step, 1);
    const again = wedomScaleIn({ bars, atr: ATR, trendUp: true, filledSteps: 1 });
    eq(again.step, null, '같은 자리에서 2단계를 넣었다');
    assert(again.reason.includes('같은 자리에서 두 번'), again.reason);
  });

  test('더 깊어지면 다음 단계로 들어간다', () => {
    // 1.7 ATR → 2단계(1.6)까지 닿았다
    const d = wedomScaleIn({ bars: pullbackBars(1000, 983), atr: ATR, trendUp: true, filledSteps: 1 });
    eq(d.step, 2);
    eq(d.side, 'LONG');
  });

  test('★ 한계보다 더 빠지면 들어가지 않는다 — 분할이 물타기가 되는 자리', () => {
    // 4 ATR 되돌림 > invalidateAtr 3.5
    const d = wedomScaleIn({ bars: pullbackBars(1000, 960), atr: ATR, trendUp: true, filledSteps: 1 });
    eq(d.side, null);
    assert(d.reason.includes('추세가 깨진'), d.reason);
    assert(d.reason.includes('물타기'), d.reason);
  });

  test('단계를 다 채웠으면 더 늘리지 않는다', () => {
    const d = wedomScaleIn({ bars: pullbackBars(1000, 970), atr: ATR, trendUp: true, filledSteps: 3 });
    eq(d.step, null);
    assert(d.reason.includes('모두 채웠습니다'), d.reason);
  });

  test('★ 고점을 막 찍은 자리에서는 기다린다 (되돌림 0)', () => {
    // 시험을 쓰다가 알았다: `swingHigh`는 마지막 봉까지 포함한 최고가이고
    // 올바른 봉은 `close <= high`이므로 **되돌림은 음수가 될 수 없다.**
    // 신고가는 `pullbackAtr === 0`으로 나타나고, 그때 할 일은 기다리는 것이다.
    const d = wedomScaleIn({ bars: pullbackBars(1000, 1010), atr: ATR, trendUp: true, filledSteps: 0 });
    eq(d.side, null);
    eq(d.pullbackAtr, 0, '되돌림이 0이 아니다');
    assert(d.reason.includes('아직 못 닿았습니다'), d.reason);
  });

  test('되돌림은 음수가 되지 않는다 — 어떤 봉을 넣어도', () => {
    for (const [peak, now] of [[1000, 1010], [1000, 1000], [500, 900], [100, 100]]) {
      const d = wedomScaleIn({ bars: pullbackBars(peak, now), atr: ATR, trendUp: true });
      assert(d.pullbackAtr == null || d.pullbackAtr >= 0, `음수 되돌림: ${d.pullbackAtr}`);
    }
  });

  test('★ 추세를 모르면 들어가지 않는다 — 애매하면 안 한다', () => {
    const bars = pullbackBars(1000, 990);
    const unknown = wedomScaleIn({ bars, atr: ATR, trendUp: null, filledSteps: 0 });
    eq(unknown.side, null);
    assert(unknown.reason.includes('추세 판정을 받지 못했습니다'), unknown.reason);
    const down = wedomScaleIn({ bars, atr: ATR, trendUp: false, filledSteps: 0 });
    eq(down.side, null);
    assert(down.reason.includes('상승 추세가 아닙니다'), down.reason);
  });

  test('★ 봉·ATR 을 못 받으면 들어가지 않는다 (지어내지 않는다)', () => {
    const bars = pullbackBars(1000, 990);
    for (const atr of [null, undefined, 0, -5, NaN, 'x' as never]) {
      eq(wedomScaleIn({ bars, atr: atr as never, trendUp: true }).side, null, `atr=${String(atr)}`);
    }
    eq(wedomScaleIn({ bars: null, atr: ATR, trendUp: true }).side, null);
    eq(wedomScaleIn({ bars: [], atr: ATR, trendUp: true }).side, null);
    eq(wedomScaleIn({ bars: bars.slice(0, 5), atr: ATR, trendUp: true }).side, null, '봉이 부족한데 들어갔다');
  });

  test('구간에 고가를 못 읽은 봉이 있으면 고점을 정하지 않는다', () => {
    const bars = pullbackBars(1000, 990);
    bars[3] = { ...bars[3], high: NaN as never };
    const d = wedomScaleIn({ bars, atr: ATR, trendUp: true });
    eq(d.side, null);
    assert(d.reason.includes('고점을 정할 수 없습니다'), d.reason);
  });

  test('설정의 단계가 비어 있으면 아무것도 하지 않는다', () => {
    const d = wedomScaleIn({
      bars: pullbackBars(1000, 990), atr: ATR, trendUp: true,
      cfg: { ...WEDOM_SCALE_IN_DEFAULTS, stepsAtr: [] },
    });
    eq(d.side, null);
    assert(d.reason.includes('눌림 구간이 설정돼 있지 않습니다'), d.reason);
  });

  test('체결 단계 null·비유한값·다른 자료형을 첫 단계 0으로 되돌리지 않는다', () => {
    for (const filledSteps of [null, NaN, Infinity, -Infinity, '1', true, {}, []]) {
      const d = wedomScaleIn({ bars: pullbackBars(1000, 970), atr: ATR, trendUp: true, filledSteps: filledSteps as never });
      eq(d.side, null, `미확인 단계 ${String(filledSteps)}로 들어갔다`); eq(d.step, null);
      assert(d.reason.includes('단계'), d.reason);
    }
  });
  test('음수·소수·안전하지 않은 체결 단계는 보정하지 않고 막는다', () => {
    for (const filledSteps of [-1, -0.5, 0.5, 1.9, Number.MAX_SAFE_INTEGER + 1]) {
      const d = wedomScaleIn({ bars: pullbackBars(1000, 970), atr: ATR, trendUp: true, filledSteps });
      eq(d.side, null, `손상된 단계 ${filledSteps}로 들어갔다`); eq(d.step, null);
      assert(d.reason.includes('단계'), d.reason);
    }
  });
  test('직렬화 재시작에서 비유한 단계가 null이 돼도 재진입을 열지 않는다', () => {
    for (const original of [NaN, Infinity, -Infinity]) {
      const state = JSON.parse(JSON.stringify({ filledSteps: original }));
      eq(state.filledSteps, null);
      eq(wedomScaleIn({ bars: pullbackBars(1000, 970), atr: ATR, trendUp: true, ...state }).side, null);
    }
  });
  test('확인된 정수 단계와 생략한 최초 호출의 기존 정책은 유지한다', () => {
    const base = { bars: pullbackBars(1000, 970), atr: ATR, trendUp: true };
    eq(wedomScaleIn(base).step, 1);
    eq(wedomScaleIn({ ...base, filledSteps: undefined }).step, 1);
    for (const filledSteps of [0, 1, 2]) eq(wedomScaleIn({ ...base, filledSteps }).step, filledSteps + 1);
    for (const filledSteps of [3, 4, Number.MAX_SAFE_INTEGER]) eq(wedomScaleIn({ ...base, filledSteps }).side, null);
    const restored = JSON.parse(JSON.stringify({ filledSteps: 1 }));
    eq(wedomScaleIn({ ...base, ...restored }).step, 2);
  });

  console.log('[웨돔 약반등 탈출 — 모르는 것으로 닫지 않는다]');

  /** 고점 → 저점 → 반등. `recoverTo`까지 되돌아오고 반등 거래량이 `bounceVol` */
  const bounceBars = (recoverTo: number, bounceVol: number): Bar[] => [
    bar(100, 100, 98, 99, 100),
    bar(99, 100, 97, 98, 100),      // 고점 100
    bar(98, 98, 90, 91, 200),
    bar(91, 92, 82, 83, 220),
    bar(83, 84, 80, 80, 240),       // 저점 80 (하락 20)
    bar(80, 81, 80, 80 + (recoverTo - 80) * 0.2, bounceVol),
    bar(80, 82, 80, 80 + (recoverTo - 80) * 0.5, bounceVol),
    bar(81, 83, 80, 80 + (recoverTo - 80) * 0.7, bounceVol),
    bar(82, 84, 81, 80 + (recoverTo - 80) * 0.8, bounceVol),
    bar(83, 85, 82, 80 + (recoverTo - 80) * 0.9, bounceVol),
    bar(84, 86, 83, recoverTo, bounceVol),
    bar(85, 87, 84, recoverTo, bounceVol),
  ];

  test('★ 가격·거래량이 함께 약하면 정리한다', () => {
    // 20 하락 중 4만 회복 = 20% (<35%), 반등 거래량 60 vs 하락 220 = 27% (<60%)
    const v = wedomWeakBounce({ bars: bounceBars(84, 60), atr: 5, side: 'LONG' });
    eq(v.exit, true, `정리하지 않았다: ${v.reason}`);
    assert(v.reason.includes('약반등'), v.reason);
    assert(v.recoverPct != null && v.recoverPct < 0.35, String(v.recoverPct));
  });

  test('가격이 회복되면 정리하지 않는다', () => {
    const v = wedomWeakBounce({ bars: bounceBars(95, 60), atr: 5, side: 'LONG' });
    eq(v.exit, false);
    assert(v.reason.includes('회복'), v.reason);
  });

  test('★ 거래량이 따라오면 가격이 약해도 정리하지 않는다 — 둘 다 약할 때만', () => {
    const v = wedomWeakBounce({ bars: bounceBars(84, 400), atr: 5, side: 'LONG' });
    eq(v.exit, false, `거래량이 붙은 반등을 닫았다: ${v.reason}`);
    assert(v.reason.includes('거래량이 따라옵니다'), v.reason);
  });

  test('★ 반등 거래량을 못 읽으면 가격만으로 정리하지 않는다', () => {
    const bars = bounceBars(84, 60);
    bars[bars.length - 1] = { ...bars[bars.length - 1], volume: NaN as never };
    const v = wedomWeakBounce({ bars, atr: 5, side: 'LONG' });
    eq(v.exit, false, '거래량을 모르는데 닫았다');
    assert(v.reason.includes('거래량을 읽지 못했습니다'), v.reason);
    eq(v.volumeRatio, null);
  });

  test('하락이 작으면 약반등을 따지지 않는다', () => {
    const v = wedomWeakBounce({ bars: bounceBars(84, 60), atr: 100, side: 'LONG' });
    eq(v.exit, false);
    assert(v.reason.includes('작습니다'), v.reason);
  });

  test('★ 봉·ATR·방향을 모르면 정리하지 않는다 (청산은 되돌릴 수 없다)', () => {
    const bars = bounceBars(84, 60);
    eq(wedomWeakBounce({ bars, atr: 5, side: 'SHORT' }).exit, false);
    eq(wedomWeakBounce({ bars, atr: 5, side: null }).exit, false);
    eq(wedomWeakBounce({ bars, atr: null, side: 'LONG' }).exit, false);
    eq(wedomWeakBounce({ bars: null, atr: 5, side: 'LONG' }).exit, false);
    eq(wedomWeakBounce({ bars: bars.slice(0, 2), atr: 5, side: 'LONG' }).exit, false);
    eq(wedomWeakBounce({ bars: [], atr: 5, side: 'LONG' }).exit, false);
  });

  test('기본 설정값이 뒤집혀 있지 않다', () => {
    assert(WEDOM_WEAK_BOUNCE_DEFAULTS.minRecoverPct > 0 && WEDOM_WEAK_BOUNCE_DEFAULTS.minRecoverPct < 1,
      '회복 기준이 비율이 아니다');
    assert(WEDOM_SCALE_IN_DEFAULTS.invalidateAtr
      > Math.max(...WEDOM_SCALE_IN_DEFAULTS.stepsAtr),
      '한계가 마지막 단계보다 얕다 — 마지막 단계에 영원히 못 닿는다');
  });

  console.log('[웨돔 눌림목 배선 — 모의 V2 슬롯에서 실제로 켤 수 있다]');

  test('★ 슬롯 목록에 등록돼 있고 라벨이 있다', () => {
    assert((ENTRY_SIGNAL_IDS as readonly string[]).includes('wedom-pullback'),
      '모의 자동매매 슬롯 목록에 없다 — 화면에서 켤 수 없다');
    const label = ENTRY_SIGNAL_LABEL['wedom-pullback'];
    assert(typeof label === 'string' && label.length > 1, '라벨이 없다');
    assert(!label.includes('-'), `라벨이 코드 그대로다: ${label}`);
    eq(parseEntrySignal('wedom-pullback'), 'wedom-pullback', '바깥에서 온 이름을 못 읽는다');
  });

  test('★ 기본 전략은 바뀌지 않았다 — 기존 기록의 비교 기준이다', () => {
    eq(DEFAULT_ENTRY_SIGNAL, 'trend-follow');
  });

  test('★ entrySignal() 로 불러도 같은 판정이 나온다 (두 벌이 아니다)', () => {
    const view = { atr: 10 } as never;
    const enter = entrySignal('wedom-pullback', {
      trend: 'uptrend', view, markPrice: 990, bars: pullbackBars(1000, 990),
    });
    eq(enter.side, 'LONG', enter.reason);
    assert(enter.reason.includes('눌림 구간'), enter.reason);

    const wait = entrySignal('wedom-pullback', {
      trend: 'uptrend', view, markPrice: 996, bars: pullbackBars(1000, 996),
    });
    eq(wait.side, null);
  });

  test('★ 슬롯에서도 모르는 값으로 진입하지 않는다', () => {
    const view = { atr: 10 } as never;
    eq(entrySignal('wedom-pullback', { trend: null, view, markPrice: 990, bars: pullbackBars(1000, 990) }).side, null);
    eq(entrySignal('wedom-pullback', { trend: 'uptrend', view: null, markPrice: 990, bars: pullbackBars(1000, 990) }).side, null);
    eq(entrySignal('wedom-pullback', { trend: 'uptrend', view, markPrice: 990, bars: null }).side, null);
  });

  test('★ 라벨이 분할 진입을 약속하지 않는다 — 실행되지 않는 것은 적지 않는다', () => {
    // 실측: `SignalVerdict`는 `{side, reason}` 둘뿐이라 단계 수량을 전달할
    // 칸이 없고, `DEFAULT_RUNNER.maxOpenPositions`는 1이다. ATR 10 · 전고
    // 1000 · 현재 990 · 잔고 10000 · 위험 1%로 실제 돌리면 1단계 주문이
    // qty 5.050505 · SL 970.2로 위험 예산 100을 전부 쓰고, `openCount` 1로
    // 다시 부르면 `NONE · 이미 1개 열려 있습니다 (최대 1)`가 온다.
    // 그래서 2·3단계는 들어갈 수 없다 — 라벨이 '분할'을 적으면 거짓이다.
    const label = ENTRY_SIGNAL_LABEL['wedom-pullback'];
    assert(!label.includes('분할'), `라벨이 분할을 약속한다: ${label}`);
    assert(label.includes('눌림'), label);
  });

  // ── 검수(7266054598)가 낸 반례 둘 — 실측으로 재현하고 막았다 ──
  //
  // 둘 다 **fail-open** 이었다: 깨진 입력이 거부되지 않고 **행동**이 됐다.

  test('★ 음수 거래량은 "안 거래됨"이 아니라 못 읽은 것이다', () => {
    // 실측(고침 전): 하락 8봉 거래량 100 · 반등 4봉 거래량 -10 이면
    // volumeRatio 0.84 → 0.12 로 떨어지고 exit:false → **exit:true** 가 됐다.
    // 깨진 데이터가 "약한 반등"이라는 청산 신호가 되는 자리다.
    const bars = (bounceVol: number): Bar[] => {
      const out: Bar[] = [];
      for (let i = 0; i < 8; i++) {
        const c = 110 - (60 * i) / 7;
        out.push({ openTime: i * 60000, open: c, high: c + 1, low: c - 1, close: c, volume: 100 });
      }
      for (let i = 8; i < 12; i++) {
        const c = 50 + (15 * (i - 7)) / 4;
        out.push({ openTime: i * 60000, open: c, high: c + 1, low: c - 1, close: c, volume: bounceVol });
      }
      return out;
    };
    const neg = wedomWeakBounce({ bars: bars(-10), atr: 10, side: 'LONG' });
    eq(neg.exit, false, '음수 거래량으로 청산 신호를 냈다');
    eq(neg.volumeRatio, null, '음수를 섞어 비율을 만들었다');
    // 못 읽은 것(null)과 같은 결론이어야 한다
    const nul = wedomWeakBounce({ bars: bars(null as any), atr: 10, side: 'LONG' });
    eq(nul.exit, false);
    eq(nul.volumeRatio, null);
    // 멀쩡한 값은 그대로 읽는다 — 과하게 막지 않는다
    const ok = wedomWeakBounce({ bars: bars(80), atr: 10, side: 'LONG' });
    assert(ok.volumeRatio != null && ok.volumeRatio > 0.8, String(ok.volumeRatio));
  });

  test('거래량 0은 여전히 읽는다 — 0은 "안 거래됨"이다', () => {
    const bars: Bar[] = Array.from({ length: 12 }, (_, i) => {
      const c = i < 8 ? 110 - (60 * i) / 7 : 50 + (15 * (i - 7)) / 4;
      return { openTime: i * 60000, open: c, high: c + 1, low: c - 1, close: c, volume: 0 };
    });
    const r = wedomWeakBounce({ bars, atr: 10, side: 'LONG' });
    // 하락 평균이 0이면 비율을 만들 수 없다 — 그래도 **거부가 아니라 미산출**이고
    // 결론은 '정리하지 않음'이다. 음수처럼 데이터가 깨진 것은 아니다.
    eq(r.exit, false);
  });

  test('★ 유한하지 않은 설정은 한계를 지우지 못한다', () => {
    // 실측(고침 전): `invalidateAtr: NaN` 이면 `pullbackAtr > NaN` 이 false 가
    // 되어 "과도한 눌림에서 추가 진입 금지"가 **조용히 사라졌다** —
    // 5 ATR 되돌림에서 side:LONG · step:1 이 나왔다.
    const bars: Bar[] = Array.from({ length: 20 }, (_, i) => {
      const c = i === 10 ? 1000 : (i < 10 ? 900 + i * 10 : 950);
      return { openTime: i * 86400000, open: c, high: c, low: c, close: c, volume: 100 };
    });
    const base = { bars, atr: 10, trendUp: true, filledSteps: 0 };
    // 기본 설정: 5 ATR 되돌림은 한계(3.5)를 넘어 막힌다
    eq(wedomScaleIn(base).side, null);
    // 깨진 설정으로 그 한계를 우회할 수 없다
    for (const bad of [NaN, Infinity, -Infinity, undefined, null, '3.5']) {
      const d = wedomScaleIn({ ...base, cfg: { ...WEDOM_SCALE_IN_DEFAULTS, invalidateAtr: bad as any } });
      eq(d.side, null, `invalidateAtr=${String(bad)} 로 한계를 지나갔다`);
      eq(d.step, null);
    }
    // `invalidateAtr <= 0` 에 대한 별도 관문은 **두지 않는다.** 변이로 돌려
    // 보니 빼도 결과가 바뀌지 않았다 — `pullbackAtr` 은 항상 0 이상이므로
    // (`close <= high <= swingHigh`) 한계가 0이든 음수든 비교가 먼저 걸려
    // 막힌다. 통과하는 단정을 남기면 아무것도 막지 않는 검사가 된다.
    // lookback 이 깨져도 봉 개수 검사를 건너뛰지 않는다
    eq(wedomScaleIn({ ...base, cfg: { ...WEDOM_SCALE_IN_DEFAULTS, lookback: NaN } }).side, null);
  });

  test('★ 약반등도 깨진 설정으로 돌지 않는다', () => {
    const bars: Bar[] = Array.from({ length: 12 }, (_, i) => {
      const c = i < 8 ? 110 - (60 * i) / 7 : 50 + (15 * (i - 7)) / 4;
      return { openTime: i * 60000, open: c, high: c + 1, low: c - 1, close: c, volume: i < 8 ? 100 : 20 };
    });
    // 멀쩡한 설정이면 약반등으로 잡힌다 (대조군)
    eq(wedomWeakBounce({ bars, atr: 10, side: 'LONG' }).exit, true);
    for (const k of ['window', 'minRecoverPct', 'minVolumeRatio', 'minDropAtr']) {
      const r = wedomWeakBounce({ bars, atr: 10, side: 'LONG',
        cfg: { ...WEDOM_WEAK_BOUNCE_DEFAULTS, [k]: NaN } as any });
      eq(r.exit, false, `${k}=NaN 으로 청산 신호를 냈다`);
      assert(r.reason.includes('설정값'), r.reason);
    }
  });
}
