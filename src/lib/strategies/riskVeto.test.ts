// src/lib/strategies/riskVeto.test.ts
//
// **Risk Veto는 안전 심판이다. 그 심판이 "확인했다"고 말하는 수를 믿을 수
// 있어야 한다.**
//
// 실제로 났던 거짓 보고
// ─────────────────────
// 판정하지 못한 규칙도 `checkedCount`에 들어갔다. 그래서 아무 것도 확인
// 하지 못한 입력이 **통과로 보고됐다** (기준 SHA `a5f8cb53`에서 실측):
//
//     evaluateVeto({})            → checked=2  "2개 위험 조건 통과 — 진입 가능"
//     ATR = NaN · 100배            → checked=3  "3개 위험 조건 통과 — 진입 가능"
//     데이터 나이 = NaN · 100배     → checked=3  "3개 위험 조건 통과 — 진입 가능"
//
// 같은 축에 정상 숫자를 넣으면 전부 차단된다(ATR 10배·데이터 600분·청산
// 1시간 전 → `vetoed=true`). 즉 **숫자가 깨진 것이 통과로 읽혔다.** `NaN`과의
// 비교는 `>=`·`<`·`>` 모두 false이기 때문이다.
//
// `CLAUDE.md`: "UNKNOWN을 0으로 적지 않는다. 확인하지 못한 것은 통과가 아니다."
//
// ★ 이 시험이 **지키는 경계**
// ───────────────────────────
// 이번 수정은 **차단 여부(`vetoed`)를 바꾸지 않는다.** 숫자가 깨졌을 때
// 막을지 말지는 매매 정책이고 승인 사항이다. 그래서 아래에 `vetoed`가
// 기준 SHA와 같은지 못박는 시험을 둔다 — 누군가 "고치는 김에" 차단까지
// 켜면 그 자리에서 빨개진다.
import { test, eq, assert } from '../../test/harness';
import { evaluateVeto, DEFAULT_VETO_RULES, type VetoCode, type VetoInput } from './riskVeto';

const ALL = DEFAULT_VETO_RULES.length;          // 11
const un = (i: VetoInput) => evaluateVeto(i).unverified;
const has = (i: VetoInput, c: VetoCode) => un(i).includes(c);

export function runRiskVetoTests() {
  console.log('[Risk Veto — 확인하지 못한 것은 통과가 아니다]');

  test('★ 입력이 하나도 없으면 판정 0개다 — 예전에는 2개를 통과로 셌다', () => {
    const r = evaluateVeto({});
    eq(r.checkedCount, 0);
    eq(r.unverified.length, ALL);
    eq(r.vetoed, false);
    assert(!r.summary.includes('위험 조건 통과'),
      `아무 것도 확인하지 못했는데 통과로 적었다: ${r.summary}`);
    assert(r.summary.includes('통과가 아닙니다'), `확인 못 한 것을 안 적었다: ${r.summary}`);
  });

  // ★ 이번 수정의 경계. 차단 여부는 기준 SHA와 같아야 한다.
  test('★ 숫자가 깨져도 차단 여부는 바꾸지 않는다 (정책은 승인 사항)', () => {
    const lev = { currentLeverage: 100 };
    for (const [name, input] of [
      ['ATR', { ...lev, currentAtrPct: NaN, baselineAtrPct: 1 }],
      ['기준선', { ...lev, currentAtrPct: 9.9, baselineAtrPct: NaN }],
      ['펀딩비', { ...lev, side: 'LONG' as const, fundingRate: NaN }],
      ['갭', { ...lev, gapPct: NaN }],
      ['청산경과', { ...lev, hoursSinceLiquidation: NaN }],
      ['데이터나이', { ...lev, dataAgeMinutes: NaN }],
      ['연속손실', { ...lev, consecutiveLosses: NaN }],
    ] as [string, VetoInput][]) {
      eq(evaluateVeto(input).vetoed, false);
      assert(evaluateVeto(input).checkedCount < ALL, `${name}: 깨진 숫자를 판정했다고 셌다`);
    }
  });

  test('★ 같은 축의 정상 숫자는 그대로 차단한다 (대조군 — 못 막게 되지 않았다)', () => {
    eq(evaluateVeto({ currentLeverage: 100, currentAtrPct: 10, baselineAtrPct: 1 }).vetoed, true);
    eq(evaluateVeto({ currentLeverage: 100, dataAgeMinutes: 600 }).vetoed, true);
    eq(evaluateVeto({ currentLeverage: 100, hoursSinceLiquidation: 1 }).vetoed, true);
    eq(evaluateVeto({ currentLeverage: 100, gapPct: -9 }).vetoed, true);
    eq(evaluateVeto({ currentLeverage: 100, consecutiveLosses: 4 }).vetoed, true);
    eq(evaluateVeto({ currentLeverage: 100, currentVolume: 10, avgVolume: 100 }).vetoed, true);
    eq(evaluateVeto({ side: 'LONG', fundingRate: 0.5 }).vetoed, true);
  });

  test('★ 정상 숫자를 준 축은 판정했다고 센다', () => {
    eq(evaluateVeto({ dataAgeMinutes: 1 }).checkedCount, 1);
    eq(has({ dataAgeMinutes: 1 }, 'DATA_STALE'), false);
    eq(evaluateVeto({ gapPct: 0 }).checkedCount, 1);
    eq(evaluateVeto({ consecutiveLosses: 0 }).checkedCount, 1);
    eq(evaluateVeto({ hoursSinceLiquidation: 999 }).checkedCount, 1);
    eq(evaluateVeto({ fundingRate: 0 }).checkedCount, 1);
  });

  test('★ 깨진 숫자를 준 축은 판정 못 한 것으로 적는다', () => {
    eq(has({ dataAgeMinutes: NaN }, 'DATA_STALE'), true);
    eq(has({ dataAgeMinutes: Infinity }, 'DATA_STALE'), true);
    eq(has({ gapPct: NaN }, 'GAP_RISK'), true);
    eq(has({ hoursSinceLiquidation: NaN }, 'RECENT_LIQUIDATION'), true);
    eq(has({ consecutiveLosses: NaN }, 'CONSECUTIVE_LOSSES'), true);
    eq(has({ fundingRate: NaN }, 'FUNDING_EXTREME'), true);
  });

  // 숫자 칸에 문자열이 들어오는 길은 실제로 있다 — 저장된 설정·JSON 본문.
  test('★ 숫자 칸의 문자열·null·boolean은 숫자가 아니다', () => {
    for (const bad of ['60', '', 'abc', null, true, false, {}, []] as unknown[]) {
      eq(has({ dataAgeMinutes: bad as number }, 'DATA_STALE'), true);
    }
  });

  test('★ 아무도 "확인했다/못했다"를 답하지 않으면 캘린더는 판정 못 한 것이다', () => {
    eq(has({}, 'CALENDAR_UNAVAILABLE'), true);
    eq(has({ calendarAvailable: true }, 'CALENDAR_UNAVAILABLE'), false);
    eq(has({ calendarAvailable: false }, 'CALENDAR_UNAVAILABLE'), false);
    // 못 했다고 답했으면 기존 fail-closed 동작은 그대로다.
    eq(evaluateVeto({ calendarAvailable: false, currentLeverage: 100 }).vetoed, true);
    eq(evaluateVeto({ calendarAvailable: false, currentLeverage: 2 }).vetoed, false);
  });

  test('★ 변동성 기준 없음도 같은 규칙이다', () => {
    eq(has({}, 'VOLATILITY_DATA_MISSING'), true);
    eq(has({ volatilityDataAvailable: false }, 'VOLATILITY_DATA_MISSING'), false);
    eq(evaluateVeto({ volatilityDataAvailable: false, currentLeverage: 100 }).vetoed, true);
    eq(evaluateVeto({ volatilityDataAvailable: false, currentLeverage: 2 }).vetoed, false);
  });

  // ★ 0으로 나눌 수 없는 것도 판정이 아니다. 예전에는 '통과'로 셌다.
  test('★ 기준선이 0 이하면 변동성을 판정할 수 없다', () => {
    eq(has({ currentAtrPct: 5, baselineAtrPct: 0 }, 'VOLATILITY_SPIKE'), true);
    eq(has({ currentAtrPct: 5, baselineAtrPct: -1 }, 'VOLATILITY_SPIKE'), true);
    eq(has({ currentAtrPct: 5, baselineAtrPct: 1 }, 'VOLATILITY_SPIKE'), false);
    // 차단 여부는 그대로 — 0 기준선에서는 예전에도 막지 않았다.
    eq(evaluateVeto({ currentAtrPct: 5, baselineAtrPct: 0 }).vetoed, false);
  });

  test('★ 평균 거래량이 0 이하면 유동성을 판정할 수 없다', () => {
    eq(has({ currentVolume: 1, avgVolume: 0 }, 'LOW_LIQUIDITY'), true);
    eq(has({ currentVolume: 1, avgVolume: 100 }, 'LOW_LIQUIDITY'), false);
    eq(evaluateVeto({ currentVolume: 1, avgVolume: 0 }).vetoed, false);
  });

  test('★ 이벤트 시각이 숫자가 아니면 그 규칙은 판정 못 한 것이다', () => {
    const broken = { upcomingEvents: [{ event: 'CPI', impact: 'high' as const, hoursUntil: NaN }] };
    eq(has(broken, 'HIGH_IMPACT_EVENT'), true);
    eq(evaluateVeto(broken).vetoed, false);
    const ok = { upcomingEvents: [{ event: 'CPI', impact: 'high' as const, hoursUntil: 1 }] };
    eq(has(ok, 'HIGH_IMPACT_EVENT'), false);
    eq(evaluateVeto(ok).vetoed, true);
    // 목록 자체가 없으면 판정 못 한 것이다 (예전에도 세지 않았다).
    eq(has({}, 'HIGH_IMPACT_EVENT'), true);
  });

  test('★ 사용자가 끈 규칙은 판정도 미판정도 아니다', () => {
    const rules = DEFAULT_VETO_RULES.map(r => ({ ...r, enabled: false }));
    const r = evaluateVeto({ dataAgeMinutes: NaN, gapPct: NaN }, rules);
    eq(r.checkedCount, 0);
    eq(r.unverified.length, 0);
    eq(r.vetoed, false);
  });

  // ★ 전부 읽히는 입력에서는 예전 문구가 그대로 나와야 한다.
  test('★ 11개 전부 판정했으면 "통과"라고 적는다', () => {
    const full: VetoInput = {
      side: 'LONG',
      upcomingEvents: [{ event: 'ISM', impact: 'low', hoursUntil: 20 }],
      calendarAvailable: true,
      volatilityDataAvailable: true,
      currentLeverage: 3,
      currentAtrPct: 1.0, baselineAtrPct: 1.0,
      fundingRate: 0.01,
      currentVolume: 100, avgVolume: 100,
      gapPct: 0.1,
      hoursSinceLiquidation: 999,
      consecutiveLosses: 0,
      dataAgeMinutes: 1,
    };
    const r = evaluateVeto(full);
    eq(r.unverified.length, 0);
    eq(r.checkedCount, ALL);
    eq(r.vetoed, false);
    eq(r.summary, `${ALL}개 위험 조건 통과 — 진입 가능`);
  });

  test('★ 차단될 때도 확인 못 한 것을 함께 적는다 — 차단만으로 안심시키지 않는다', () => {
    const r = evaluateVeto({ currentLeverage: 100, dataAgeMinutes: 600 });
    eq(r.vetoed, true);
    assert(r.summary.includes('진입 차단'), r.summary);
    assert(r.summary.includes('통과가 아닙니다'), `차단 보고에 미판정이 빠졌다: ${r.summary}`);
  });

  test('경고만 있을 때도 미판정을 적는다', () => {
    const r = evaluateVeto({ currentLeverage: 2, calendarAvailable: false });
    eq(r.vetoed, false);
    assert(r.warnings.length > 0, '경고가 없다');
    assert(r.summary.includes('통과가 아닙니다'), r.summary);
  });
}
