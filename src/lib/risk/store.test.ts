// src/lib/risk/store.test.ts
//
// `src/lib/risk/store.ts` 의 시험이 0건이었다. 이 파일이 들고 있는 것은
// 자동매매 안전 가드가 읽는 **한도 전부**다 (일일 손실 · 연속 손실 ·
// 쿨다운 · 레버리지 · 안전장치 마스터 스위치).
//
// 무엇이 고장나 있었나 — 탐침을 실제로 돌려 잡았다
// ──────────────────────────────────────────────────
// `clampSetting` 은 **쓰기 경로에만** 걸려 있었다
// (`RiskSettingsPage` 가 저장 직전에 부른다). 읽기 경로인 `loadSettings`
// 는 저장 원문을 `{ ...getDefaultSettings(), ...parsed }` 로 그대로 펼쳐
// 넘겼다. 그래서 저장값의 **한 칸만 깨져도** 그 값이 가드까지 흘러갔다:
//
//  1. `dailyMaxLossKRW: "abc"` → `today.pnl <= -settings.dailyMaxLossKRW`
//     가 `-1000000 <= NaN` 이라 **거짓**이 되어, 오늘 100만원을 잃은
//     상태에서도 일일 손실 관문이 조용히 사라졌다 (`pass=true` 실측)
//  2. `consecutiveLossLimit: "x"` → `7 >= "x"` 가 거짓이라 7연패 통과
//  3. `safetyEnabled: 0` → `!settings.safetyEnabled` 가 참이 되어
//     **가드 전체가 "사용자 책임"으로 통과**했다. 사용자는 안전장치를
//     끈 적이 없다. JSON 은 `0` 을 보존하므로 실제로 닿는 값이다
//  4. `mode: 'turbo'` → `MODE_LABEL[mode]` 가 undefined 가 되어
//     자동매매 화면의 모드 배지가 `.color` 에서 죽는다
//
// 이것이 저장소가 적어 둔 고장 ②다 — **경로가 둘인데 한쪽만 고쳤다.**
// 그래서 판정을 복제하지 않고 이미 있는 `clampSetting` 한 곳으로 모았다.
//
// 왜 `window.localStorage` 를 바꿔 끼우지 않는가
// ───────────────────────────────────────────────
// 이 하네스는 async 시험을 동시에 돌려서 전역 스텁이 다른 시험으로 샌다
// — `regimeCheck.test.ts` 가 그것을 실측으로 적어 뒀다. 그래서 저장
// 원문을 받는 순수 함수 `settingsFromRaw` 를 시험한다. `loadSettings`
// 는 저장소에서 문자열을 꺼내는 일만 하고 판정은 전부 그 함수에 있다.

import { test, eq, assert } from '../../test/harness';
import {
  settingsFromRaw, clampSetting, isRiskMode, RISK_MODES,
  RISK_PRESETS, getDefaultSettings, MODE_LABEL,
} from './store';

const raw = (o: unknown) => JSON.stringify(o);
const safeRec = (patch: Record<string, unknown> = {}) =>
  raw({ ...RISK_PRESETS.safe, updatedAt: 1_700_000_000_000, ...patch });

export function runRiskStoreTests() {

  // ── ① 멀쩡한 저장값은 그대로 읽는다 ──────────────────────────
  test('저장해 둔 safe 모드는 한 칸도 바뀌지 않는다', () => {
    const s = settingsFromRaw(safeRec());
    eq(s.mode, 'safe');
    eq(s.maxLeverage, 2);
    eq(s.dailyMaxLossKRW, 100_000);
    eq(s.consecutiveLossLimit, 2);
    eq(s.safetyEnabled, true);
  });

  test('저장값이 없으면 기본(standard)이다 — 처음 쓰는 사용자', () => {
    eq(settingsFromRaw(null).mode, 'standard');
    eq(settingsFromRaw(undefined).mode, 'standard');
    eq(settingsFromRaw('').mode, 'standard');
  });

  // ── ② 사용자가 **진짜로 고른** 값은 뒤집지 않는다 ────────────
  test('사용자가 고른 안전장치 OFF 는 지켜진다 — 내 수정이 사용자 선택을 되돌리지 않는다', () => {
    const s = settingsFromRaw(raw({ ...RISK_PRESETS.unlimited, updatedAt: 1 }));
    eq(s.mode, 'unlimited');
    eq(s.safetyEnabled, false);          // 불리언 false 는 사용자의 선택이다
    eq(s.dailyMaxLossKRW, null);         // null 은 "제한 없음"이라는 선택이다
    eq(s.maxDrawdownPct, null);
  });

  test('제한 없음(null)을 숫자로 바꿔 적지 않는다', () => {
    const s = settingsFromRaw(safeRec({ dailyMaxLossKRW: null, maxDrawdownPct: null }));
    eq(s.dailyMaxLossKRW, null);
    eq(s.maxDrawdownPct, null);
  });

  // ── ③ 깨진 칸이 관문을 열지 못한다 ───────────────────────────
  // NaN·Infinity 는 이 목록에 없다 — **내 첫 시험이 여기서 틀렸다.**
  // `JSON.stringify(NaN)` 은 `null` 을 쓴다. 그래서 저장된 원문에는 이미
  // `null` 이 들어 있고, `null` 은 이 저장소에서 사용자가 고른 "제한 없음"이다.
  // 코드가 아니라 내 기대가 틀렸다 (아래 ⑤에 그 경계를 따로 적었다).
  for (const [i, bad] of (['abc', '', ' ', true, false, [], {}] as unknown[]).entries()) {
    test(`깨진 일일 손실 한도를 한도 없음으로 읽지 않는다 #${i + 1}: ${JSON.stringify(bad)}`, () => {
      const s = settingsFromRaw(safeRec({ dailyMaxLossKRW: bad }));
      assert(s.dailyMaxLossKRW !== null, '못 읽은 것을 "제한 없음"으로 적었다');
      assert(typeof s.dailyMaxLossKRW === 'number' && Number.isFinite(s.dailyMaxLossKRW),
        `숫자가 아닌 한도가 통과했다: ${JSON.stringify(s.dailyMaxLossKRW)}`);
      assert(s.dailyMaxLossKRW! >= 1, '0 이하 한도는 모든 손실을 통과시킨다');
    });
  }

  for (const [i, bad] of (['x', null, true, [], {}, -5, 0] as unknown[]).entries()) {
    test(`깨진 연속 손실 한도가 1 미만이 되지 않는다 #${i + 1}: ${JSON.stringify(bad)}`, () => {
      const s = settingsFromRaw(safeRec({ consecutiveLossLimit: bad }));
      assert(Number.isFinite(s.consecutiveLossLimit) && s.consecutiveLossLimit >= 1,
        `연속 손실 한도가 ${JSON.stringify(s.consecutiveLossLimit)} 이 되면 비교가 무너진다`);
    });
  }

  for (const [i, bad] of ([0, 1, 'true', 'false', '', null, [], {}] as unknown[]).entries()) {
    test(`불리언 아닌 safetyEnabled 를 "안전장치 OFF"로 읽지 않는다 #${i + 1}: ${JSON.stringify(bad)}`, () => {
      const s = settingsFromRaw(safeRec({ safetyEnabled: bad }));
      eq(s.safetyEnabled, true);   // 확인하지 못한 것은 통과가 아니다
    });
    test(`불리언 아닌 killSwitchEnabled 를 "긴급정지 꺼짐"으로 읽지 않는다 #${i + 1}: ${JSON.stringify(bad)}`, () => {
      const s = settingsFromRaw(safeRec({ killSwitchEnabled: bad }));
      eq(s.killSwitchEnabled, true);
    });
  }

  test('깨진 레버리지·동시거래 한도가 상한을 넘지 않는다', () => {
    const s = settingsFromRaw(safeRec({ maxLeverage: 9_999, maxOpenPositions: 9_999 }));
    assert(s.maxLeverage <= 125, `레버리지 상한을 넘었다: ${s.maxLeverage}`);
    assert(s.maxOpenPositions <= 50, `동시거래 상한을 넘었다: ${s.maxOpenPositions}`);
  });

  // ── ④ 모르는 모드가 화면을 죽이지 않는다 ─────────────────────
  for (const [i, bad] of (['turbo', 'SAFE', '', 0, null, [], {}] as unknown[]).entries()) {
    test(`모르는 모드가 화면에 그대로 가지 않는다 #${i + 1}: ${JSON.stringify(bad)}`, () => {
      const s = settingsFromRaw(safeRec({ mode: bad }));
      assert(isRiskMode(s.mode), `모르는 모드가 통과했다: ${JSON.stringify(s.mode)}`);
      // 자동매매 화면은 MODE_LABEL[mode].color 를 읽는다 — undefined 면 죽는다
      assert(MODE_LABEL[s.mode] != null, '모드 라벨이 없다 — 화면이 죽는다');
    });
  }

  test('RISK_MODES 는 MODE_LABEL·RISK_PRESETS 와 같은 목록이다 — 목록이 둘로 갈리지 않는다', () => {
    eq([...RISK_MODES].sort().join(','), Object.keys(MODE_LABEL).sort().join(','));
    eq([...RISK_MODES].sort().join(','), Object.keys(RISK_PRESETS).sort().join(','));
  });

  // ── ⑤ 원문이 아예 설정이 아닐 때 ─────────────────────────────
  for (const bad of ['{', 'null', '7', '"safe"', '[]', '[{"mode":"unlimited"}]', 'true'] as string[]) {
    test(`설정이 아닌 저장 원문을 설정으로 읽지 않는다: ${bad}`, () => {
      const s = settingsFromRaw(bad);
      assert(isRiskMode(s.mode), `모드가 깨졌다: ${JSON.stringify(s.mode)}`);
      assert(typeof s.safetyEnabled === 'boolean', '안전장치 값이 불리언이 아니다');
      assert(s.dailyMaxLossKRW === null || Number.isFinite(s.dailyMaxLossKRW), '한도가 숫자가 아니다');
    });
  }

  // JSON 이 NaN·Infinity 를 null 로 바꾼다 — 그 null 은 "제한 없음"으로 읽힌다.
  // 지금 제품 경로로는 닿지 않는다: 화면은 저장 직전에 clampSetting 을 부르고
  // (`Number(NaN) || 100_000` → 100,000), 프리셋 저장은 상수를 쓴다.
  // **닿지 않는다는 것을 확인했을 뿐 "없다"고 적지 않는다** — 한도 칸에
  // NaN 을 넣는 새 저장 경로가 생기면 그 한도는 조용히 사라진다.
  test('NaN 한도는 저장되는 순간 null 이 된다 — 새 저장 경로를 만들 때 clampSetting 을 거쳐야 하는 이유', () => {
    eq(JSON.parse(raw({ dailyMaxLossKRW: NaN })).dailyMaxLossKRW, null);
    eq(settingsFromRaw(raw({ ...RISK_PRESETS.safe, updatedAt: 1, dailyMaxLossKRW: NaN })).dailyMaxLossKRW, null);
    // 반면 clampSetting 을 지나면 숫자로 남는다 (쓰기 경로가 이것을 부른다)
    eq(clampSetting({ ...RISK_PRESETS.safe, updatedAt: 1, dailyMaxLossKRW: NaN } as never).dailyMaxLossKRW, 100_000);
  });

  test('배열을 펼쳐 설정으로 쓰지 않는다', () => {
    const s = settingsFromRaw('[]');
    eq(s.mode, getDefaultSettings().mode);
  });

  for (const bad of ['Infinity', '1e999']) {
    test(`overflow daily limit uses the existing invalid-number fallback: ${bad}`, () => {
      eq(settingsFromRaw(safeRec({ dailyMaxLossKRW: bad })).dailyMaxLossKRW, 100_000);
    });
  }
  test('JSON numeric exponent overflow is not an unlimited daily limit', () => {
    const overflow = safeRec().replace('"dailyMaxLossKRW":100000', '"dailyMaxLossKRW":1e999');
    eq(settingsFromRaw(overflow).dailyMaxLossKRW, 100_000);
  });
  test('write clamp removes positive infinity before JSON can turn it into null', () => {
    const s = clampSetting({ ...RISK_PRESETS.safe, updatedAt: 1, dailyMaxLossKRW: Infinity });
    eq(s.dailyMaxLossKRW, 100_000);
    eq(JSON.parse(raw(s)).dailyMaxLossKRW, 100_000);
  });
  test('a large finite user daily limit is preserved without introducing a new ceiling', () => {
    eq(settingsFromRaw(safeRec({ dailyMaxLossKRW: 1e12 })).dailyMaxLossKRW, 1e12);
  });
  test('negative infinity keeps the existing lower clamp', () => {
    eq(settingsFromRaw(safeRec({ dailyMaxLossKRW: '-Infinity' })).dailyMaxLossKRW, 1);
  });

  // ── ⑥ 쓰기 경로와 읽기 경로가 같은 판정을 쓴다 ───────────────
  test('clampSetting 과 settingsFromRaw 의 판정이 갈리지 않는다', () => {
    const broken = { ...RISK_PRESETS.safe, updatedAt: 1, mode: 'turbo', safetyEnabled: 0,
      dailyMaxLossKRW: 'abc', consecutiveLossLimit: 'x' } as unknown;
    const read  = settingsFromRaw(raw(broken));
    const write = clampSetting(broken as never);
    eq(read.mode, write.mode);
    eq(read.safetyEnabled, write.safetyEnabled);
    eq(read.dailyMaxLossKRW, write.dailyMaxLossKRW);
    eq(read.consecutiveLossLimit, write.consecutiveLossLimit);
  });
}
