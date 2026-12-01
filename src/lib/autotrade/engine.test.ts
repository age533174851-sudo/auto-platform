// src/lib/autotrade/engine.test.ts
//
// **사용자가 만든 전략이 실제로 도는지 보는 시험.** 이 파일 전까지
// `engine.ts` 에는 시험이 하나도 없었다 — 사용자의 진입조건이 맞는지
// 판정하는 바로 그 파일인데도.
//
// 기준 SHA `308365d3` 에서 직접 재서 찾은 고장 두 가지:
//
//   ① 화면이 고르게 해 주는 지표 12개 중 6개에 평가 분기가 없었다.
//      MACD · BB · Stochastic · ATR · FundingRate · Ichimoku.
//      ATR 은 `buildSnapshot` 이 계산까지 해 놓고 읽는 곳이 없었다.
//
//   ② `checkComparison` 이 모르는 연산자를 조용히 `<=` 로 처리했다.
//      RSI = 100.0 일 때 "RSI 70 상향 돌파" -> pass=false 였다.
//      `100 <= 70` 을 계산한 것이다. **정반대로 돌았다.**
import { test, eq, assert } from '../../test/harness';
import {
  buildSnapshot, snapshotFromCandles, evaluateCondition, evaluateAll, checkComparison,
  calcMACD, calcBollinger, calcStochastic, emaSeries, COMPARISON_OPS,
} from './engine';
import type { StrategyCondition } from '@/lib/strategies/types';
import { INDICATOR_LABEL, OPERATOR_LABEL } from '@/lib/strategies/types';

// ── 시계열 고정구 ────────────────────────────────────────────
// 난수를 안 쓴다. 시험이 돌 때마다 다른 수가 나오면 빨간 줄을 재현할 수 없다.
function rising(n = 160): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(100 + i * 0.4 + Math.sin(i / 3) * 1.2);
  return out;
}
function falling(n = 160): number[] { return rising(n).slice().reverse(); }
const vols = (n = 160) => Array.from({ length: n }, (_, i) => 1000 + (i % 7) * 50);
/** 고가·저가를 붙인다 — 진짜 True Range·스토캐스틱에 필요하다 */
const hiOf = (c: number[]) => c.map(v => v * 1.01);
const loOf = (c: number[]) => c.map(v => v * 0.99);

const cond = (c: Partial<StrategyCondition>) => c as StrategyCondition;

export function runAutotradeEngineTests() {
  console.log('[전략 평가 엔진 — 사용자가 고른 조건대로 도는가]');

  // ══ ① 모르는 연산자를 아는 연산자로 바꿔 치지 않는다 ══
  //
  // 이것이 이 파일에서 가장 중요한 시험이다. 조용히 뜻이 바뀌는 고장은
  // 화면에서 "조건 불충족"으로만 보여 영원히 안 들린다.

  test('★ checkComparison 은 모르는 연산자에 null 을 돌려준다 (예전엔 <= 였다)', () => {
    eq(checkComparison(100, '>=', 70), true);
    eq(checkComparison(100, '<=', 70), false);
    // 예전 default 가 `<=` 였다. 100 <= 70 → false.
    eq(checkComparison(100, 'breakout_above', 70), null);
    eq(checkComparison(100, 'streak_up', 70), null);
    eq(checkComparison(100, 'volatility_spike', 70), null);
  });

  test('연산자를 안 고른 경우에는 예전 기본값(이하)을 그대로 쓴다', () => {
    // 여기까지 바꾸면 지금 돌던 전략의 뜻이 바뀐다. 고치는 것은
    // **모르는 연산자**뿐이다.
    eq(checkComparison(50, undefined, 70), true);
    eq(checkComparison(80, undefined, 70), false);
    eq(checkComparison(50, '', 70), true);
  });

  test('★ RSI 100 에 "70 돌파"를 걸면 조용히 거짓이 되지 않는다', () => {
    const snap = buildSnapshot(rising(), vols());
    assert((snap.rsi ?? 0) > 70, `고정구 RSI 가 70 이하다: ${snap.rsi}`);
    const r = evaluateCondition(cond({ indicator: 'RSI', operator: 'breakout_above', value: 70 }), snap);
    // 예전: pass=false, verdict 없음 → 화면에서 "조건 불충족"과 구분 불가.
    eq(r.verdict, 'UNSUPPORTED');
    eq(r.pass, false);                      // 미지원을 통과로 적지 않는다
    assert(!!r.note && r.note.includes('breakout_above'), `어떤 연산자인지 안 적었다: ${r.note}`);
  });

  test('★ 뜻이 통하는 연산자는 그대로 돈다 (대조군)', () => {
    const snap = buildSnapshot(rising(), vols());
    for (const op of COMPARISON_OPS) {
      const r = evaluateCondition(cond({ indicator: 'RSI', operator: op, value: 70 }), snap);
      assert(r.verdict === 'PASS' || r.verdict === 'FAIL', `${op} 가 막혔다: ${r.verdict}`);
    }
    eq(evaluateCondition(cond({ indicator: 'RSI', operator: '>=', value: 70 }), snap).pass, true);
    eq(evaluateCondition(cond({ indicator: 'RSI', operator: '<', value: 70 }), snap).pass, false);
  });

  // ══ ② 화면이 고르게 해 주는 지표가 전부 **말이 되는 답**을 낸다 ══

  test('★ 지표 12개 중 평가 분기가 없는 것은 데이터가 없는 둘뿐이다', () => {
    const closes = rising();
    const snap = buildSnapshot(closes, vols(), hiOf(closes), loOf(closes));
    // 지표마다 그 지표에 맞는 연산자를 쓴다 — 아무 연산자나 넣고
    // UNSUPPORTED 가 나오는 것은 지표가 죽은 것이 아니다.
    const pick: Record<string, Partial<StrategyCondition>> = {
      RSI:         { operator: '>=', value: 50 },
      MACD:        { operator: 'golden_cross' },
      EMA:         { operator: '>' },
      SMA:         { operator: '>' },
      BB:          { operator: 'breakout_above' },
      Volume:      { operator: 'volume_surge' },
      PriceChange: { operator: '>=', value: 0 },
      FundingRate: { operator: '>=', value: 0 },
      MA_Cross:    { operator: 'golden_cross' },
      Ichimoku:    { operator: 'golden_cross' },
      Stochastic:  { operator: '>=', value: 20 },
      ATR:         { operator: '>=', value: 0 },
    };
    const dead: string[] = [];
    for (const ind of Object.keys(INDICATOR_LABEL)) {
      const r = evaluateCondition(cond({ indicator: ind as any, ...pick[ind] }), snap);
      if (r.verdict === 'UNSUPPORTED') dead.push(ind);
    }
    // 펀딩비만 남는다 — 봉에 없는 값이라 이 평가기가 받을 수 없다.
    // **일목구름은 이 목록에서 빠졌다**: 계산은 `market/index.ts` 에
    // 있었고 읽는 분기만 없었다(배선 누락). 지표를 지어낸 것이 아니다.
    eq(dead.sort().join(','), 'FundingRate');
  });

  test('★ 봉에 없는 값(펀딩비)은 "곧 지원"이라고 적지 않는다', () => {
    const snap = buildSnapshot(rising(), vols());
    const r = evaluateCondition(cond({ indicator: 'FundingRate' }), snap);
    eq(r.verdict, 'UNSUPPORTED');
    assert(!!r.note && r.note.length > 10, '왜 안 되는지 안 적었다: FundingRate');
    assert(!(r.expected || '').includes('곧'), '"곧 지원"으로 적어 기다리게 만든다');
  });

  test('★ 고가·저가 없는 시세 경로의 일목은 UNSUPPORTED 가 아니라 DATA_MISSING 이다', () => {
    // 영원히 안 걸리는 것(UNSUPPORTED)과 봉·고저가 오면 걸리는 것
    // (DATA_MISSING)은 사용자가 할 일이 다르다. 뭉개지 않는다.
    const snap = buildSnapshot(rising(), vols());   // highs·lows 를 안 넘긴다
    const r = evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'golden_cross' }), snap);
    eq(r.verdict, 'DATA_MISSING');
    eq(r.pass, false);
    assert(!!r.note && r.note.includes('고가'), `무엇이 없는지 안 적었다: ${r.note}`);
  });

  // ══ ③ 새로 생긴 지표가 실제로 맞는 값을 낸다 ══

  test('MACD — 상승장은 MACD 가 시그널 위, 하락장은 아래', () => {
    const up = calcMACD(rising());
    const down = calcMACD(falling());
    assert(up != null && down != null, '둘 다 계산돼야 한다');
    assert(up!.macd > 0, `상승장 MACD 가 음수다: ${up!.macd}`);
    assert(down!.macd < 0, `하락장 MACD 가 양수다: ${down!.macd}`);
    eq(Math.abs((up!.macd - up!.signal) - up!.hist) < 1e-9, true);
  });

  test('MACD — 봉이 모자라면 지어내지 않고 null', () => {
    eq(calcMACD([1, 2, 3]), null);
    const r = evaluateCondition(cond({ indicator: 'MACD', operator: 'golden_cross' }),
      buildSnapshot([1, 2, 3], [1, 1, 1]));
    eq(r.verdict, 'DATA_MISSING');   // UNSUPPORTED 가 아니다 — 봉이 쌓이면 된다
  });

  test('볼린저밴드 — 하단 < 중심 < 상단, 중심은 SMA20', () => {
    const closes = rising();
    const bb = calcBollinger(closes)!;
    assert(bb.lower < bb.mid && bb.mid < bb.upper, '밴드 순서가 뒤집혔다');
    const sma20 = closes.slice(-20).reduce((s, v) => s + v, 0) / 20;
    assert(Math.abs(bb.mid - sma20) < 1e-9, `중심이 SMA20 이 아니다: ${bb.mid} vs ${sma20}`);
  });

  test('볼린저밴드 — 값이 똑같은 구간이면 폭이 0 이고 돌파는 거짓', () => {
    const flat = Array(40).fill(100);
    const bb = calcBollinger(flat)!;
    eq(bb.upper, 100); eq(bb.lower, 100);
    const r = evaluateCondition(cond({ indicator: 'BB', operator: 'breakout_above' }),
      buildSnapshot(flat, vols(40)));
    eq(r.pass, false);   // 100 > 100 은 거짓. 같다고 돌파로 적지 않는다
  });

  test('★ 스토캐스틱 — 고가·저가가 없으면 종가로 지어내지 않는다', () => {
    const closes = rising();
    eq(calcStochastic(undefined, undefined, closes), null);
    const noHL = evaluateCondition(cond({ indicator: 'Stochastic', operator: '>=', value: 20 }),
      buildSnapshot(closes, vols()));
    eq(noHL.verdict, 'DATA_MISSING');
    assert(!!noHL.note && noHL.note.includes('고가'), `왜 없는지 안 적었다: ${noHL.note}`);

    const withHL = evaluateCondition(cond({ indicator: 'Stochastic', operator: '>=', value: 20 }),
      buildSnapshot(closes, vols(), hiOf(closes), loOf(closes)));
    assert(withHL.verdict === 'PASS' || withHL.verdict === 'FAIL',
      `고가·저가를 줬는데도 못 쟀다: ${withHL.verdict} ${withHL.note}`);
  });

  test('스토캐스틱 — %K 는 0~100 안에 있고, 한 값만 있는 구간은 null', () => {
    const closes = rising();
    const st = calcStochastic(hiOf(closes), loOf(closes), closes)!;
    assert(st.k >= 0 && st.k <= 100, `%K 가 범위를 벗어났다: ${st.k}`);
    assert(st.d >= 0 && st.d <= 100, `%D 가 범위를 벗어났다: ${st.d}`);
    const flat = Array(40).fill(50);
    eq(calcStochastic(flat, flat, flat), null);   // 고=저 면 %K 가 정의되지 않는다
  });

  // `calcATR` 은 이 파일 밖으로 내보내지 않는다 — 저장소에 ATR 이 이미
  // 둘 더 있고(autobot · market) `check-wiring` 이 쌍둥이를 막는다.
  // 그래서 **실제로 쓰이는 길**인 스냅샷으로 확인한다.
  test('★ ATR — 고가·저가가 있으면 진짜 True Range, 없으면 근사라고 적는다', () => {
    const closes = rising();
    const approx = buildSnapshot(closes, vols());
    const real = buildSnapshot(closes, vols(), hiOf(closes), loOf(closes));
    eq(approx.atrBasis, 'close_only');
    eq(real.atrBasis, 'true_range');
    // 근사는 갭·봉 내부 폭을 못 보므로 변동성을 낮게 센다.
    assert(real.atr! > approx.atr!, `진짜 TR 이 근사보다 작다: ${real.atr} vs ${approx.atr}`);
  });

  test('ATR 은 봉이 모자라면 0 이 아니라 아예 없다', () => {
    // 저장소의 다른 ATR 둘은 이 상황에서 0 을 돌려준다. 0 은 "변동성
    // 없음"으로 읽히고, 손절 폭 계산에 들어가면 폭이 0 이 된다.
    const snap = buildSnapshot([1, 2, 3], [1, 1, 1]);
    eq(snap.atr, undefined);
    eq(snap.atrBasis, undefined);
    eq(evaluateCondition(cond({ indicator: 'ATR', operator: '>=', value: 0 }), snap).verdict,
      'DATA_MISSING');
  });

  test('★ ATR — 계산해 놓고 버리던 것을 이제 조건이 읽는다', () => {
    const closes = rising();
    const snap = buildSnapshot(closes, vols(), hiOf(closes), loOf(closes));
    assert(snap.atr != null && snap.atr > 0, 'ATR 이 스냅샷에 없다');
    eq(evaluateCondition(cond({ indicator: 'ATR', operator: '>=', value: 0 }), snap).pass, true);
    eq(evaluateCondition(cond({ indicator: 'ATR', operator: '>=', value: 1e9 }), snap).pass, false);
  });

  test('ATR — 비교값을 안 주면 짐작해서 통과시키지 않는다', () => {
    const snap = buildSnapshot(rising(), vols());
    const r = evaluateCondition(cond({ indicator: 'ATR' }), snap);
    eq(r.verdict, 'UNSUPPORTED');
    eq(r.pass, false);
  });

  test('EMA 수열 — 마지막 값이 calcEMA 와 같다 (식이 갈라지지 않았다)', () => {
    const closes = rising();
    const series = emaSeries(closes, 20)!;
    const last = series[series.length - 1];
    // calcEMA 를 직접 부르지 않고 스냅샷을 거쳐 비교한다 — 실제로 쓰이는 길이다.
    const ema20 = buildSnapshot(closes, vols()).ema20!;
    assert(Math.abs(last - ema20) < 1e-9, `두 식이 갈라졌다: ${last} vs ${ema20}`);
  });

  // ══ ③-b 봉 묶음을 통째로 넘기는 길 ══
  //
  // 라우트가 종가·거래량만 손으로 꺼내 넘기고 고가·저가를 버린 것이
  // 고장의 절반이었다. 묶어서 받으면 뺄 것이 없다.

  test('★ snapshotFromCandles 는 고가·저가를 흘리지 않는다', () => {
    const closes = rising();
    const candles = { closes, volumes: vols(), highs: hiOf(closes), lows: loOf(closes) };
    const snap = snapshotFromCandles(candles);
    eq(snap.atrBasis, 'true_range');          // 버렸으면 'close_only' 가 된다
    assert(snap.stochK != null, '스토캐스틱이 없다 — 고가·저가가 안 넘어갔다');
    // 손으로 넘긴 것과 완전히 같아야 한다 — 두 길이 갈라지면 안 된다
    const byHand = buildSnapshot(closes, vols(), hiOf(closes), loOf(closes));
    eq(JSON.stringify(snap), JSON.stringify(byHand));
  });

  // 고가·저가가 정말 없는 자리는 `buildSnapshot` 을 직접 쓴다.
  // `snapshotFromCandles` 는 둘을 **필수**로 받는다 — 라우트가 빼면
  // 컴파일이 안 되게 하려고 그렇게 뒀다(즉석 변이 M9 가 샜던 자리).
  test('고가·저가가 없으면 근사라고 적고 스토캐스틱은 안 낸다', () => {
    const closes = rising();
    const snap = buildSnapshot(closes, vols());
    eq(snap.atrBasis, 'close_only');
    eq(snap.stochK, undefined);
    assert(snap.rsi != null, 'RSI 는 종가만으로도 나와야 한다');
  });

  // ══ ④ 골든/데드를 어느 칸에 넣든 같게 돈다 ══

  test('★ 골든크로스를 operator 칸에 넣어도 signal 칸에 넣어도 같다', () => {
    const snap = buildSnapshot(rising(), vols());
    // 예전에는 `signal` 만 봤다. 화면 드롭다운은 `operator` 를 채운다 —
    // 그래서 "골든크로스"를 고르면 **언제나 false** 였다.
    const bySignal  = evaluateCondition(cond({ indicator: 'MA_Cross', signal: 'golden_cross' }), snap);
    const byOperator = evaluateCondition(cond({ indicator: 'MA_Cross', operator: 'golden_cross' }), snap);
    eq(byOperator.pass, bySignal.pass);
    eq(byOperator.verdict, bySignal.verdict);
    eq(bySignal.pass, true);   // 상승 고정구
  });

  test('골든/데드를 안 고르면 "안 맞았다"가 아니라 "안 골랐다"로 적는다', () => {
    const snap = buildSnapshot(rising(), vols());
    const r = evaluateCondition(cond({ indicator: 'MA_Cross' }), snap);
    eq(r.verdict, 'UNSUPPORTED');
    assert(!!r.note && r.note.includes('골든'), r.note || '(note 없음)');
  });

  // ══ ⑤ 통과 판정은 바뀌지 않았다 — 미지원은 통과가 아니다 ══

  test('★ 미지원 조건이 섞여도 allPass 가 참이 되지 않는다 (fail-closed 유지)', () => {
    const snap = buildSnapshot(rising(), vols());
    const r = evaluateAll([
      cond({ indicator: 'RSI', operator: '>=', value: 1 }),     // 참
      // 미지원 자리를 **일목에서 펀딩비로 바꿨다.** 일목은 분기가
      // 생겼으므로 더 이상 "영원히 안 걸리는" 예가 아니다. 판정 자체는
      // 그대로 — 미지원이 하나라도 섞이면 allPass 가 아니다.
      cond({ indicator: 'FundingRate' }),                        // 미지원
    ], snap);
    eq(r.allPass, false);
    eq(r.passCount, 1);
    eq(r.unsupported.join(','), 'FundingRate');
    eq(r.neverPasses, true);
  });

  test('★ 기다리면 되는 것과 기다려도 소용없는 것을 나눈다', () => {
    const snap = buildSnapshot(rising(), vols());
    const waitable = evaluateAll([cond({ indicator: 'Stochastic', operator: '>=', value: 20 })], snap);
    eq(waitable.dataMissing.join(','), 'Stochastic');
    eq(waitable.neverPasses, false);          // 고가·저가가 붙으면 돈다

    const hopeless = evaluateAll([cond({ indicator: 'FundingRate' })], snap);
    eq(hopeless.unsupported.join(','), 'FundingRate');
    eq(hopeless.neverPasses, true);
  });

  test('조건이 하나도 없으면 통과가 아니다', () => {
    const r = evaluateAll([], buildSnapshot(rising(), vols()));
    eq(r.allPass, false);
    eq(r.neverPasses, true);   // 조건 없는 전략은 영원히 안 걸린다
  });

  test('★ 전부 통과하면 예전과 똑같이 allPass 다 (대조군)', () => {
    const closes = rising();
    const snap = buildSnapshot(closes, vols(), hiOf(closes), loOf(closes));
    const r = evaluateAll([
      cond({ indicator: 'RSI', operator: '>=', value: 1 }),
      cond({ indicator: 'EMA', operator: '>' }),
      cond({ indicator: 'MACD', operator: 'golden_cross' }),
    ], snap);
    eq(r.passCount, 3);
    eq(r.allPass, true);
    eq(r.neverPasses, false);
    eq(r.unsupported.length, 0);
  });

  // ══ ⑥ 화면이 고르게 해 주는 연산자는 전부 **판정을 받는다** ══

  test('★ 드롭다운의 연산자 15개 중 어느 것도 조용히 뜻이 바뀌지 않는다', () => {
    const closes = rising();
    const snap = buildSnapshot(closes, vols(), hiOf(closes), loOf(closes));
    const ops = Object.keys(OPERATOR_LABEL);
    assert(ops.length === 15, `연산자 수가 바뀌었다: ${ops.length}`);
    for (const op of ops) {
      const r = evaluateCondition(cond({ indicator: 'RSI', operator: op as any, value: 70 }), snap);
      const known = (COMPARISON_OPS as readonly string[]).includes(op);
      if (known) {
        assert(r.verdict === 'PASS' || r.verdict === 'FAIL', `${op} 가 막혔다`);
      } else {
        // 모르는 것은 **모른다고** 한다. 예전에는 전부 `<=` 로 계산됐다.
        eq(r.verdict, 'UNSUPPORTED');
        assert(!!r.note && r.note.includes(op), `어떤 연산자인지 안 적었다: ${op}`);
      }
    }
  });

  // ══ ⑦ 입력이 더러워도 통과를 만들지 않는다 ══

  test('값이 숫자가 아니면 기본값으로 떨어지되 통과를 지어내지 않는다', () => {
    const snap = buildSnapshot(rising(), vols());
    // RSI 기본 비교값은 30. 고정구 RSI 는 100 이므로 `<=` 기본은 거짓.
    eq(evaluateCondition(cond({ indicator: 'RSI', value: 'abc' as any }), snap).pass, false);
    eq(evaluateCondition(cond({ indicator: 'RSI', value: NaN }), snap).pass, false);
  });

  test('평균 거래량이 0 이면 배수를 지어내지 않는다', () => {
    const snap = buildSnapshot(rising(), Array(160).fill(0));
    const r = evaluateCondition(cond({ indicator: 'Volume', operator: 'volume_surge' }), snap);
    eq(r.verdict, 'DATA_MISSING');
    eq(r.pass, false);
  });

  test('모르는 지표 이름은 통과시키지 않는다', () => {
    const r = evaluateCondition(cond({ indicator: 'DOGE_MAGIC' as any }), buildSnapshot(rising(), vols()));
    eq(r.verdict, 'UNSUPPORTED');
    eq(r.pass, false);
  });

  // ══ ④ 일목균형표 — 계산은 있었고 읽는 분기만 없었다 ══
  //
  // 전략 빌더는 '일목구름'을 고르게 해 준다(`INDICATOR_LABEL`). 그런데
  // 평가기가 UNSUPPORTED 를 돌려줘서, 일목으로 만든 전략은 조건이 맞아도
  // **영원히 진입하지 않았다.** 아래 시험들이 그 자리를 잠근다.

  const ichSnap = (closes: number[]) =>
    buildSnapshot(closes, vols(closes.length), hiOf(closes), loOf(closes));

  test('★ 일목 전환선·기준선이 손계산과 같다', () => {
    const closes = rising();
    const snap = ichSnap(closes);
    const his = hiOf(closes), los = loOf(closes);
    const mid = (p: number) =>
      (Math.max(...his.slice(-p)) + Math.min(...los.slice(-p))) / 2;
    assert(snap.ichTenkan != null && snap.ichKijun != null, '전환·기준선이 스냅샷에 없다');
    assert(Math.abs(snap.ichTenkan! - mid(9)) < 1e-9, `전환선 ${snap.ichTenkan} != ${mid(9)}`);
    assert(Math.abs(snap.ichKijun! - mid(26)) < 1e-9, `기준선 ${snap.ichKijun} != ${mid(26)}`);
  });

  test('★ 상승에서 골든크로스는 통과, 데드크로스는 불충족', () => {
    const snap = ichSnap(rising());
    const g = evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'golden_cross' }), snap);
    const d = evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'dead_cross' }), snap);
    eq(g.verdict, 'PASS');
    eq(d.verdict, 'FAIL');     // 안 맞은 것이다 — 모르는 것이 아니다
  });

  test('★ 하락에서는 반대로 데드크로스가 통과한다', () => {
    const snap = ichSnap(falling());
    eq(evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'dead_cross' }), snap).verdict, 'PASS');
    eq(evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'golden_cross' }), snap).verdict, 'FAIL');
  });

  test('★ signal 칸에 적어도 연산자 칸과 같게 읽는다', () => {
    // 화면은 교차를 연산자 칸에도, signal 칸에도 넣을 수 있다.
    const snap = ichSnap(rising());
    const viaSignal = evaluateCondition(cond({ indicator: 'Ichimoku', signal: 'golden_cross' }), snap);
    eq(viaSignal.verdict, 'PASS');
  });

  test('★ 구름 위/아래는 가격과 구름을 비교한다', () => {
    const up = ichSnap(rising());
    eq(evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'breakout_above' }), up).verdict, 'PASS');
    eq(evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'break_below' }), up).verdict, 'FAIL');
    const down = ichSnap(falling());
    eq(evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'break_below' }), down).verdict, 'PASS');
    eq(evaluateCondition(cond({ indicator: 'Ichimoku', operator: '>' }), down).verdict, 'FAIL');
  });

  test('★ 구름 판정에 78봉이 없으면 밀지 않은 스팬으로 대신하지 않는다', () => {
    // 52~77봉 — 선은 만들 수 있지만 **지금 봉 자리의 구름**은 아직 없다.
    const snap = ichSnap(rising(60));
    eq(evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'golden_cross' }), snap).verdict, 'PASS');
    const cloud = evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'breakout_above' }), snap);
    eq(cloud.verdict, 'DATA_MISSING');
    eq(cloud.pass, false);
    assert(!!cloud.note && cloud.note.includes('78'), `몇 봉이 필요한지 안 적었다: ${cloud.note}`);
  });

  test('★ 52봉 미만은 교차도 판정하지 않는다', () => {
    const snap = ichSnap(rising(51));
    const r = evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'golden_cross' }), snap);
    eq(r.verdict, 'DATA_MISSING');
    eq(r.pass, false);
  });

  test('★ 못 읽은 고가 한 개를 "구름 아래"로 적지 않는다', () => {
    const closes = rising();
    const his = hiOf(closes);
    his[his.length - 1] = Number.NaN;            // 마지막 봉의 고가를 못 읽었다
    const snap = buildSnapshot(closes, vols(), his, loOf(closes));
    for (const op of ['golden_cross', 'break_below', 'breakout_above'] as const) {
      const r = evaluateCondition(cond({ indicator: 'Ichimoku', operator: op }), snap);
      eq(r.verdict, 'DATA_MISSING');
      eq(r.pass, false);
    }
  });

  test('★ 교차인지 구름인지 안 골랐으면 짐작해 통과시키지 않는다', () => {
    const snap = ichSnap(rising());
    const none = evaluateCondition(cond({ indicator: 'Ichimoku' }), snap);
    eq(none.verdict, 'UNSUPPORTED');
    eq(none.pass, false);
    const weird = evaluateCondition(cond({ indicator: 'Ichimoku', operator: 'volume_surge' }), snap);
    eq(weird.verdict, 'UNSUPPORTED');
    assert(!!weird.note && weird.note.includes('golden_cross'),
      `쓸 수 있는 것을 안 알려 준다: ${weird.note}`);
  });

  test('★ 일목 조건만으로 만든 전략이 neverPasses 가 아니다', () => {
    // 이것이 이 묶음의 핵심이다 — `userStrategySignal` 은 `neverPasses` 면
    // 진입을 거부한다. 예전에는 일목 조건 하나로 그 상태가 됐다.
    const snap = ichSnap(rising());
    const r = evaluateAll([cond({ indicator: 'Ichimoku', operator: 'golden_cross' })], snap);
    eq(r.neverPasses, false);
    eq(r.unsupported.length, 0);
    eq(r.allPass, true);
  });
}
