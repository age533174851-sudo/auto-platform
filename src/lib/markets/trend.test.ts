// src/lib/markets/trend.test.ts
//
// 막으려는 것:
//  1. 봉이 모자란데 있는 것만으로 계산해, 다른 기간의 지표를 같은
//     이름으로 쓰는 것
//  2. 기준선 근처에서 방향을 강제로 골라, 값이 흔들릴 때마다 추세가
//     뒤집히고 그 판정으로 주문이 나가는 것
//  3. 못 구한 것을 'RANGE'로 적어, 판정한 적 없는 것을 판정한 것처럼 만드는 것
import { test, assert, eq } from '../../test/harness';
import { trendOf, trailingFiniteRun } from './trend';

/** 일정하게 오르는 종가 */
const rising = (n: number, from = 100, step = 1) =>
  Array.from({ length: n }, (_, i) => from + i * step);
const falling = (n: number, from = 200, step = 1) =>
  Array.from({ length: n }, (_, i) => from - i * step);
const flat = (n: number, v = 100) => Array.from({ length: n }, () => v);

export function runTrendTests() {
  console.log('[추세 — 봉이 모자라면 판정하지 않는다]');

  test('기간보다 봉이 적으면 null이다', () => {
    // 있는 것만으로 계산하면 기간이 짧아진 평균이 나오는데,
    // 그건 다른 지표이지 짧은 버전이 아니다.
    const r = trendOf(rising(20), 50);
    eq(r.dir, null);
    assert(r.reason.includes('필요'), r.reason);
  });

  test('빈 입력에도 터지지 않는다', () => {
    eq(trendOf(null).dir, null);
    eq(trendOf([]).dir, null);
    eq(trendOf(undefined).dir, null);
  });

  test('못 구한 것을 RANGE로 적지 않는다', () => {
    // RANGE는 '횡보'라는 판정이지 '모름'이 아니다. 섞으면 판정한 적
    // 없는 것을 판정한 것처럼 쓰게 된다.
    eq(trendOf(rising(10), 50).dir, null, 'RANGE가 아니라 null이어야 한다');
  });

  console.log('[추세 — 방향]');

  test('오르는 구간은 UP이다', () => {
    const r = trendOf(rising(120), 50);
    eq(r.dir, 'UP');
    assert((r.distancePct as number) > 0);
  });

  test('내리는 구간은 DOWN이다', () => {
    const r = trendOf(falling(120), 50);
    eq(r.dir, 'DOWN');
    assert((r.distancePct as number) < 0);
  });

  test('평평하면 RANGE다', () => {
    const r = trendOf(flat(120), 50);
    eq(r.dir, 'RANGE');
  });

  console.log('[추세 — 기준선 근처에서 뒤집히지 않는다]');

  test('밴드 안이면 RANGE로 둔다', () => {
    // 선 위/아래로만 가르면 값이 선 근처에서 흔들릴 때 추세가 매 봉
    // 뒤집히고, 그 판정으로 주문이 나간다.
    const closes = flat(120, 100);
    closes[closes.length - 1] = 100.2;   // 기준선 대비 +0.2%
    eq(trendOf(closes, 50, 0.5).dir, 'RANGE');
  });

  test('밴드를 넘으면 방향이 잡힌다', () => {
    const closes = flat(120, 100);
    closes[closes.length - 1] = 101;     // +1%
    eq(trendOf(closes, 50, 0.5).dir, 'UP');
  });

  test('밴드를 0으로 두면 예전처럼 선 하나로 가른다', () => {
    const closes = flat(120, 100);
    closes[closes.length - 1] = 100.01;
    eq(trendOf(closes, 50, 0).dir, 'UP', '밴드가 없으면 미세한 차이도 방향이 된다');
  });

  console.log('[추세 — 숏 검사와 이어진다]');

  test('상승 추세를 숏 검사에 넘기면 막힌다', async () => {
    // 이 값을 만들어 주는 곳이 없어서 그 검사는 **한 번도 돈 적이 없었다.**
    const { shortGuard } = await import('../engine/shortGuard');
    const t = trendOf(rising(120), 50);
    eq(t.dir, 'UP');
    const g = shortGuard({
      entryPrice: 64000, stopPrice: 64640, liquidationPrice: 70000,
      higherTrend: t.dir,
    });
    eq(g.allowed, false, '상승 추세에서 숏이 통과했다');
  });

  test('★ 판정 못 한 추세는 숏을 막는다', async () => {
    // **이 시험은 뒤집혔다.** 예전 기대는 `allowed: true` 였고 이유도
    // 적혀 있었다 — "못 읽었다고 막으면 조회가 흔들릴 때마다 숏이 멈춘다".
    // 소유자가 그 맞교환을 보고 **막는 쪽**을 골랐다(2026-12-02).
    // 바뀐 비용: 상위 시간봉 조회가 흔들리면 숏이 멈춘다.
    const { shortGuard } = await import('../engine/shortGuard');
    const t = trendOf(rising(10), 50);
    eq(t.dir, null);
    const g = shortGuard({
      entryPrice: 64000, stopPrice: 64640, liquidationPrice: 70000,
      higherTrend: t.dir,
    });
    eq(g.allowed, false, '모르는 방향으로 숏이 나갔다');
    eq(g.findings.filter(f => f.code === 'TREND_UNKNOWN' && f.blocking).length, 1);
  });

  test('★ 구멍 난 봉이 숏 관문을 통과시키지 않는다 (끝까지 이어 본다)', async () => {
    // trendOf -> shortGuard 를 한 줄로 이어 본다. 예전에는 마지막 봉을
    // 못 읽어도 trendOf 가 DOWN 을 내서 관문이 **열렸다.**
    const { shortGuard } = await import('../engine/shortGuard');
    const closes = rising(120);
    closes[closes.length - 1] = Number.NaN;      // 가장 최근 봉을 못 읽었다
    const t = trendOf(closes, 50);
    eq(t.dir, null, '구멍 난 창으로 방향을 냈다');
    const g = shortGuard({
      entryPrice: 64000, stopPrice: 64640, liquidationPrice: 70000,
      higherTrend: t.dir,
    });
    eq(g.allowed, false);
  });

  // ── 구멍을 건너뛴 창에서 방향을 내지 않는다 ──────────────────
  //
  // 기준 SHA `5c29f5d2` 에서 51봉(앞 25봉 급등·뒤 26봉 급락)으로 실측:
  //   25번째 봉 NaN          -> DOWN · "50봉 기준선 아래 20.66%" (표시 없음)
  //   48번째 봉 NaN          -> DOWN  (끝에서 연속으로 읽히는 봉은 2개뿐)
  //   **마지막 봉** NaN      -> DOWN · "50봉 기준선 아래 19.48%"
  //
  // 이 값은 `shortGuard` 의 상위 시간봉 검사로 간다. 못 읽은 봉으로 낸
  // 방향이 그 관문을 열거나 닫는다.

  /** 앞 25봉 급등 · 뒤 26봉 급락. 한 봉만 못 읽게 만든다 */
  function spike(holeAt = -1): number[] {
    const out: number[] = [];
    for (let i = 0; i < 51; i++) out.push(i < 25 ? 100 + i * 4 : 196 - (i - 25) * 3);
    if (holeAt >= 0) out[holeAt] = Number.NaN;
    return out;
  }

  test('★ 전부 읽히면 예전과 같은 방향·거리를 낸다', () => {
    const r = trendOf(spike(), 50);
    eq(r.dir, 'DOWN');
    assert(Math.abs((r.distancePct as number) + 20.7627) < 0.001, String(r.distancePct));
    assert(!r.reason.includes('→'), `안 잘렸는데 표시가 붙었다: ${r.reason}`);
  });

  test('★ 가운데 구멍이 있으면 방향을 내지 않는다', () => {
    const r = trendOf(spike(25), 50);
    eq(r.dir, null, '구멍을 건너뛴 50봉으로 방향을 냈다');
    eq(r.distancePct, null);
    assert(r.reason.includes('끊겼'), r.reason);
  });

  test('★ 구멍이 최근이면 연속 구간이 짧아 판정하지 않는다', () => {
    const r = trendOf(spike(48), 50);
    eq(r.dir, null);
    assert(r.reason.includes('2개뿐'), r.reason);
  });

  test('★ 가장 최근 봉을 못 읽으면 판정하지 않는다', () => {
    const r = trendOf(spike(50), 50);
    eq(r.dir, null);
    assert(r.reason.includes('0개뿐'), r.reason);
  });

  test('★ 구멍이 창 밖이면 그대로 판정하고, 잘린 것을 적는다', () => {
    const closes = [Number.NaN, ...spike()];     // 52봉 중 첫 봉만 못 읽음
    const r = trendOf(closes, 50);
    eq(r.dir, 'DOWN');
    assert(r.reason.includes('52→51'), `잘린 것을 안 적었다: ${r.reason}`);
  });

  test('★ trailingFiniteRun 은 끝에서부터 끊긴다', () => {
    eq(trailingFiniteRun([1, 2, 3]).length, 3);
    eq(trailingFiniteRun([1, Number.NaN, 3]).length, 1);
    eq(trailingFiniteRun([1, 2, Number.NaN]).length, 0);
    eq(trailingFiniteRun([]).length, 0);
    eq(trailingFiniteRun(null).length, 0);
    eq(trailingFiniteRun(undefined).length, 0);
    eq(trailingFiniteRun(['1', '2']).length, 2);   // 숫자로 읽히면 읽힌 것이다
    eq(trailingFiniteRun([1, 'x', 3]).length, 1);
  });
}
