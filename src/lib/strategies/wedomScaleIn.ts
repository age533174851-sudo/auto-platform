// src/lib/strategies/wedomScaleIn.ts
//
// **웨돔 매매 규칙 중 아직 없던 둘 — 분할 진입 · 약반등 탈출.**
//
// ★ 지금 이 저장소의 엔진은 **단계별 진입을 실행하지 못한다** (실측)
// ────────────────────────────────────────────────────────────────
// 이 파일은 눌림 구간 사다리를 **계산한다.** 그 계산이 실제 분할 체결이
// 되려면 공용 진입 경로가 두 가지를 해 줘야 하는데, 둘 다 아직 없다:
//
//   1. `SignalVerdict`는 `{ side, reason }` 둘뿐이다 — **수량 몫을 전달할
//      칸이 없다.** `planEntry`의 `qty = riskUsd / stopDist`는 단계를 모른다.
//      ATR 10 · 전고 1000 · 현재 990 · 잔고 10000 · 위험 1%로 실제 돌리면
//      1단계 주문이 qty 5.050505 · SL 970.2로 **위험 예산 100을 전부** 쓴다.
//   2. `DEFAULT_RUNNER.maxOpenPositions`는 1이다. `openCount` 1로 다시
//      부르면 `NONE · 이미 1개 열려 있습니다 (최대 1)`가 돌아온다 —
//      **2·3단계는 들어갈 수 없다.**
//
// 그래서 이 전략을 켜면 **1단계 한 번만** 들어간다. 그건 분할 진입이
// 아니라 **눌림목 진입**이다. 등록 이름과 라벨이 그렇게 적혀 있고
// (`wedom-pullback` · '웨돔 눌림목 진입'), 시험이 그 이름을 고정한다 —
// 수량 배분과 단계 복구가 생길 때까지 '분할'이라고 적지 않는다.
//
// 바꿔야 하는 것은 공용 수량 계산과 포지션 수 상한이고, 그건 **모든
// 전략의 매매 정책**이라 승인이 필요하다.
//
// 어디서 온 요구인가
// ──────────────────
// 이슈 #724 작업 17번이 웨돔 규칙을 셋으로 적었다:
//
//     반익반본 · 분할 · 약반등 탈출
//
// 저장소를 실측한 결과:
//
//   · **반익반본** — 이미 있다 (`engine/asymmetricExit.ts`, `engine/trailPlan.ts`,
//     `engine/exitPlan.ts`). 여기서 다시 만들지 않는다.
//   · **분할 진입** — 없었다 (`scaleIn`·`분할진입` 검색 0건)
//   · **약반등 탈출** — 없었다 (`약반등`·`weakBounce` 검색 0건)
//
// `strategies/wedomDiscipline.ts`는 스스로 적어 둔 대로 **"진입 조건이 아니라
// '안 하는 규칙'"**이다 — 횟수·회전율 제한과 개입 금지. 그래서 그 파일에
// 섞지 않고 독립 모듈로 둔다. Exact100X 계약도 건드리지 않는다.
//
// 왜 코인 단타가 아닌가
// ─────────────────────
// 둘 다 **되돌림을 기다리는 쪽**이다. 분할 진입은 추세가 살아 있는 동안
// 눌림을 ATR 단위로 재서 **단계별로** 들어가고, 한 번에 전량 넣지 않는다.
// 약반등 탈출은 하락 뒤 반등이 힘이 없으면 정리한다. 1분봉 돌파를 쫓는
// 기존 7개 신호와 성격이 다르고, 봉 간격을 길게 두면 그대로 스윙이 된다.
//
// 모르면 하지 않는다
// ──────────────────
// 봉·ATR을 못 받으면 **진입도 청산도 하지 않는다.** 종가로 고가·저가를
// 지어내지 않고, 빈 배열을 "없음"으로 읽지 않는다. 판단에 쓸 값이 없으면
// 그 사실을 `reason`에 적고 아무것도 하지 않는다 — 모르는 것을 신호로
// 바꾸지 않는다.
import type { Bar } from '../risk/bars';

// ════════════════════════════════════════════════════════════
// 분할 진입
// ════════════════════════════════════════════════════════════

export interface ScaleInConfig {
  /** 직전 고점을 어디까지 거슬러 볼지 (봉 수) */
  lookback: number;
  /**
   * 분할 단계의 되돌림 깊이 (ATR 배수). **얕은 것부터 적는다.**
   *
   * 한 번에 전량 넣지 않는 것이 이 규칙의 전부다. 0.8·1.6·2.4는
   * "조금 눌리면 조금, 더 눌리면 더"를 뜻한다.
   */
  stepsAtr: readonly number[];
  /**
   * 이보다 더 빠지면 **추세가 깨진 것**으로 보고 들어가지 않는다.
   *
   * 분할 매수의 가장 흔한 실패는 "더 싸졌으니 더 산다"를 끝까지 하는
   * 것이다. 하한이 없으면 분할은 물타기가 된다.
   */
  invalidateAtr: number;
}

export const WEDOM_SCALE_IN_DEFAULTS: ScaleInConfig = {
  lookback: 20,
  stepsAtr: [0.8, 1.6, 2.4],
  invalidateAtr: 3.5,
};

export interface ScaleInDecision {
  /** 들어갈 분할 단계 (1부터). `null`이면 들어가지 않는다 */
  step: number | null;
  side: 'LONG' | 'SHORT' | null;
  /** 들어가는 이유 또는 들어가지 않는 이유. 그대로 로그·화면에 남는다 */
  reason: string;
  /** 직전 고점에서 지금까지의 되돌림 깊이 (ATR 배수). 못 재면 null */
  pullbackAtr: number | null;
}

const fin = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/**
 * 거래량 칸. **음수는 0과 다르다.**
 *
 * 0은 "그 봉에 거래가 없었다"는 사실이고, 음수는 **데이터가 깨진 것**이다.
 * 그런데 `fin()`은 유한하기만 하면 받으므로 음수가 평균에 섞여 들어가
 * 반등 거래량을 끌어내린다 — 실측: 반등 네 봉의 거래량만 -10으로 바꾸면
 * 같은 함수가 비율 0.84 → 0.12, `exit:false` → **`exit:true`** 로 뒤집힌다.
 * 깨진 데이터가 "약한 반등"이라는 **청산 신호**가 되는 자리다.
 *
 * 그래서 음수는 `null`(못 읽음)로 접는다. 아래 비율 계산이 못 읽은 칸이
 * 하나라도 있으면 비율을 만들지 않으므로, 결과는 **정리하지 않음**이다.
 */
const vol = (v: unknown): number | null => {
  const n = fin(v);
  return n != null && n >= 0 ? n : null;
};

/**
 * 설정값이 전부 유한한가. **하나라도 아니면 돌지 않는다.**
 *
 * `NaN`은 비교를 전부 `false`로 만든다. 실측: `invalidateAtr: NaN`이면
 * `pullbackAtr > cfg.invalidateAtr`가 false가 되어 **"과도한 눌림에서
 * 추가 진입 금지"라는 한계가 조용히 사라진다** — 5 ATR 되돌림에서
 * `side: LONG`이 나온다. 같은 이유로 `lookback`·`window`가 `NaN`이면
 * 봉 개수 검사도 건너뛴다.
 *
 * 지금 등록된 래퍼는 기본 설정만 쓰지만, 버전별 프리셋이나 저장된 상태를
 * 붙이는 순간 이 입력이 들어온다. **관문은 그 전에 있어야 한다.**
 */
const finiteCfg = (cfg: Record<string, unknown>, keys: readonly string[]): string | null => {
  const bad = keys.filter((k) => fin(cfg?.[k]) == null);
  return bad.length ? `설정값을 읽지 못했습니다: ${bad.join(', ')}` : null;
};

const no = (reason: string, pullbackAtr: number | null = null): ScaleInDecision =>
  ({ step: null, side: null, reason, pullbackAtr });

/**
 * 추세가 살아 있는 동안 **눌림을 단계로 나눠** 들어간다.
 *
 * 이미 채운 단계(`filledSteps`)보다 **깊은 단계에 닿았을 때만** 새로
 * 들어간다. 같은 자리에서 두 번 들어가지 않는다 — 그러면 분할이 아니라
 * 같은 가격에 두 번 산 것이다.
 *
 * @param i.bars         최근 봉. 마지막이 현재 봉이다
 * @param i.atr          평균 변동폭. 되돌림을 재는 단위
 * @param i.trendUp      추세가 위인가. `null`이면 **들어가지 않는다**
 * @param i.filledSteps  확인된 비음수 정수 단계 수. 최초 호출의 생략만 0이다.
 */
export function wedomScaleIn(i: {
  bars?: Bar[] | null;
  atr?: number | null;
  trendUp?: boolean | null;
  filledSteps?: number | null;
  cfg?: ScaleInConfig;
}): ScaleInDecision {
  const cfg = i.cfg ?? WEDOM_SCALE_IN_DEFAULTS;
  const cfgBad = finiteCfg(cfg as unknown as Record<string, unknown>, ['lookback', 'invalidateAtr']);
  if (cfgBad) return no(cfgBad);
  const steps = Array.isArray(cfg.stepsAtr) ? cfg.stepsAtr.filter((s) => fin(s) != null && s > 0) : [];
  if (steps.length === 0) return no('눌림 구간이 설정돼 있지 않습니다');

  const atr = fin(i.atr);
  if (atr == null || atr <= 0) return no('ATR을 받지 못했습니다 — 되돌림 깊이를 잴 수 없습니다');

  // **`null`은 "추세 아님"이 아니라 "모름"이다.** 모르면 들어가지 않는다.
  if (i.trendUp == null) return no('추세 판정을 받지 못했습니다 — 애매하면 들어가지 않습니다');
  if (i.trendUp !== true) return no('상승 추세가 아닙니다 — 눌림 분할은 추세 안에서만 합니다');

  const bars = i.bars;
  if (!bars) return no('봉을 받지 못했습니다');
  const need = Math.max(2, Math.floor(cfg.lookback));
  if (bars.length < need) return no(`봉이 ${bars.length}개뿐입니다 — ${need}개가 필요합니다`);

  const window = bars.slice(-need);
  const last = window[window.length - 1];
  const price = fin(last?.close);
  if (price == null || price <= 0) return no('현재 종가를 읽지 못했습니다');

  const highs = window.map((b) => fin(b?.high)).filter((h): h is number => h != null && h > 0);
  if (highs.length < need) return no('구간에 고가를 못 읽은 봉이 있습니다 — 고점을 정할 수 없습니다');
  const swingHigh = Math.max(...highs);

  const pullbackAtr = (swingHigh - price) / atr;
  if (!Number.isFinite(pullbackAtr)) return no('되돌림 깊이를 계산할 수 없습니다');

  // **"신고가라서 음수" 분기는 두지 않는다.** `swingHigh`는 마지막 봉까지
  // 포함한 최고가이고 올바른 봉은 `close <= high`이므로 `pullbackAtr`는
  // 음수가 될 수 없다. 시험을 쓰다가 그 분기가 **도달 불가**인 것을 알았다.
  // 처리하는 척하는 코드는 없는 것보다 나쁘다 — 누군가 그것을 믿는다.
  // 고점을 막 찍은 자리는 `pullbackAtr === 0`이고, 아래 "첫 단계에 못
  // 닿았습니다"로 **기다린다**. 그것이 맞는 행동이다.
  if (pullbackAtr > cfg.invalidateAtr) {
    return no(
      `되돌림이 ${pullbackAtr.toFixed(2)} ATR로 한계(${cfg.invalidateAtr})를 넘었습니다`
      + ' — 추세가 깨진 자리에서 물타기하지 않습니다',
      pullbackAtr,
    );
  }

  // 닿은 가장 깊은 단계
  const sorted = [...steps].sort((a, b) => a - b);
  let reached = 0;
  for (const depth of sorted) if (pullbackAtr >= depth) reached += 1;
  if (reached === 0) {
    return no(
      `되돌림 ${pullbackAtr.toFixed(2)} ATR — 첫 단계(${sorted[0]} ATR)에 아직 못 닿았습니다`,
      pullbackAtr,
    );
  }

  const filled = i.filledSteps === undefined ? 0 : i.filledSteps;
  if (typeof filled !== 'number' || !Number.isSafeInteger(filled) || filled < 0) {
    return no('이미 체결된 눌림 단계 수를 확인하지 못했습니다 — 단계 기록 복구 전 추가 진입하지 않습니다', pullbackAtr);
  }
  if (filled >= sorted.length) {
    return no(`눌림 구간 ${filled}/${sorted.length}을 모두 채웠습니다 — 더 늘리지 않습니다`, pullbackAtr);
  }
  if (reached <= filled) {
    return no(
      `이미 ${filled}단계까지 채웠고 되돌림 ${pullbackAtr.toFixed(2)} ATR은 같은 단계입니다`
      + ' — 같은 자리에서 두 번 넣지 않습니다',
      pullbackAtr,
    );
  }

  const step = filled + 1;
  return {
    step,
    side: 'LONG',
    pullbackAtr,
    reason: `상승 추세 눌림 ${pullbackAtr.toFixed(2)} ATR — ${step}/${sorted.length}번째 눌림 구간`
      + ` (단계 깊이 ${sorted[step - 1]} ATR)`,
  };
}

// ════════════════════════════════════════════════════════════
// 약반등 탈출
// ════════════════════════════════════════════════════════════

export interface WeakBounceConfig {
  /** 하락과 반등을 볼 봉 수 */
  window: number;
  /** 하락분의 이 비율도 못 되찾으면 약반등 (0.35 = 35%) */
  minRecoverPct: number;
  /** 반등 거래량이 하락 거래량의 이 비율 미만이면 힘이 없다 */
  minVolumeRatio: number;
  /** 이만큼은 떨어져 있어야 "하락"으로 본다 (ATR 배수) */
  minDropAtr: number;
}

export const WEDOM_WEAK_BOUNCE_DEFAULTS: WeakBounceConfig = {
  window: 12,
  minRecoverPct: 0.35,
  minVolumeRatio: 0.6,
  minDropAtr: 1.0,
};

export interface WeakBounceVerdict {
  /** 정리할 것인가 */
  exit: boolean;
  reason: string;
  /** 하락분을 되찾은 비율. 못 재면 null */
  recoverPct: number | null;
  /** 반등 거래량 / 하락 거래량. 못 재면 null */
  volumeRatio: number | null;
}

const keep = (reason: string, recoverPct: number | null = null, volumeRatio: number | null = null):
  WeakBounceVerdict => ({ exit: false, reason, recoverPct, volumeRatio });

/**
 * 하락 뒤 반등이 **힘이 없으면** 정리한다.
 *
 * 웨돔 원칙의 "하락 패턴이 보이면 미련 없이 정리한다"에 해당한다. 두
 * 조건을 **둘 다** 봐야 한다:
 *
 *   · 하락분을 얼마나 되찾았나 (가격)
 *   · 그 반등에 거래량이 따라왔나 (힘)
 *
 * 가격만 보면 거래량 없는 기술적 반등을 회복으로 읽고, 거래량만 보면
 * 하락 중 투매를 반등으로 읽는다.
 *
 * **못 읽으면 정리하지 않는다.** 청산은 되돌릴 수 없고, 모르는 것을
 * 근거로 닫으면 멀쩡한 포지션이 사라진다.
 */
export function wedomWeakBounce(i: {
  bars?: Bar[] | null;
  atr?: number | null;
  side?: 'LONG' | 'SHORT' | null;
  cfg?: WeakBounceConfig;
}): WeakBounceVerdict {
  const cfg = i.cfg ?? WEDOM_WEAK_BOUNCE_DEFAULTS;
  const cfgBad = finiteCfg(cfg as unknown as Record<string, unknown>,
    ['window', 'minRecoverPct', 'minVolumeRatio', 'minDropAtr']);
  if (cfgBad) return keep(cfgBad);

  // 지금은 LONG만 본다. SHORT의 "약반등"은 거울이 아니라 다른 규칙이고,
  // 검증하지 않은 것을 돌리지 않는다.
  if (i.side !== 'LONG') return keep('LONG 포지션에만 적용합니다 (SHORT 규칙은 아직 없습니다)');

  const atr = fin(i.atr);
  if (atr == null || atr <= 0) return keep('ATR을 받지 못했습니다 — 하락 폭을 잴 수 없습니다');

  const bars = i.bars;
  if (!bars) return keep('봉을 받지 못했습니다 — 정리하지 않습니다');
  const need = Math.max(4, Math.floor(cfg.window));
  if (bars.length < need) return keep(`봉이 ${bars.length}개뿐입니다 — ${need}개가 필요합니다`);

  const w = bars.slice(-need);
  const highs = w.map((b) => fin(b?.high));
  const lows = w.map((b) => fin(b?.low));
  const closes = w.map((b) => fin(b?.close));
  // **음수 거래량은 못 읽은 것으로 접는다** — 위 `vol()` 머리말의 실측.
  const vols = w.map((b) => vol(b?.volume));
  if (highs.some((v) => v == null) || lows.some((v) => v == null) || closes.some((v) => v == null)) {
    return keep('구간에 못 읽은 봉이 있습니다 — 정리하지 않습니다');
  }

  // 고점 → 그 뒤의 저점 → 지금. 하락이 먼저고 반등이 나중이다.
  let peakIdx = 0;
  for (let k = 1; k < highs.length; k += 1) if ((highs[k] as number) > (highs[peakIdx] as number)) peakIdx = k;
  if (peakIdx >= highs.length - 2) {
    return keep('고점이 구간 끝에 있습니다 — 아직 하락·반등을 볼 수 없습니다');
  }
  let troughIdx = peakIdx + 1;
  for (let k = peakIdx + 1; k < lows.length; k += 1) {
    if ((lows[k] as number) < (lows[troughIdx] as number)) troughIdx = k;
  }
  if (troughIdx >= lows.length - 1) {
    return keep('저점이 마지막 봉입니다 — 반등이 아직 없습니다');
  }

  const peak = highs[peakIdx] as number;
  const trough = lows[troughIdx] as number;
  const now = closes[closes.length - 1] as number;
  const drop = peak - trough;
  if (drop <= 0) return keep('하락 구간을 찾지 못했습니다');
  if (drop / atr < cfg.minDropAtr) {
    return keep(`하락이 ${(drop / atr).toFixed(2)} ATR로 작습니다 — 약반등을 따질 구간이 아닙니다`);
  }

  const recoverPct = (now - trough) / drop;

  // 거래량: 하락 구간 평균 vs 반등 구간 평균. 못 읽은 칸이 있으면 비율을
  // 만들지 않는다 — 0으로 세면 "힘이 전혀 없다"가 되어 멀쩡한 반등을 닫는다.
  const dropVols = vols.slice(peakIdx, troughIdx + 1);
  const bounceVols = vols.slice(troughIdx, vols.length);
  let volumeRatio: number | null = null;
  if (!dropVols.some((v) => v == null) && !bounceVols.some((v) => v == null)
      && dropVols.length > 0 && bounceVols.length > 0) {
    const avg = (xs: (number | null)[]) => (xs as number[]).reduce((a, b) => a + b, 0) / xs.length;
    const dv = avg(dropVols);
    const bv = avg(bounceVols);
    if (dv > 0) volumeRatio = bv / dv;
  }
  if (volumeRatio == null) {
    return keep('반등 거래량을 읽지 못했습니다 — 가격만으로 정리하지 않습니다', recoverPct, null);
  }

  const priceWeak = recoverPct < cfg.minRecoverPct;
  const volumeWeak = volumeRatio < cfg.minVolumeRatio;

  if (priceWeak && volumeWeak) {
    return {
      exit: true,
      recoverPct,
      volumeRatio,
      reason: `약반등 — 하락분의 ${(recoverPct * 100).toFixed(0)}%만 회복(기준 ${(cfg.minRecoverPct * 100).toFixed(0)}%)`
        + `하고 반등 거래량이 하락의 ${(volumeRatio * 100).toFixed(0)}%(기준 ${(cfg.minVolumeRatio * 100).toFixed(0)}%)입니다`
        + ' — 미련 없이 정리합니다',
    };
  }
  const why = !priceWeak && !volumeWeak
    ? '가격·거래량 모두 회복 중입니다'
    : priceWeak
      ? `가격 회복은 약하지만(${(recoverPct * 100).toFixed(0)}%) 거래량이 따라옵니다(${(volumeRatio * 100).toFixed(0)}%)`
      : `거래량은 약하지만(${(volumeRatio * 100).toFixed(0)}%) 가격은 ${(recoverPct * 100).toFixed(0)}% 회복했습니다`;
  return keep(`${why} — 두 조건이 함께 약할 때만 정리합니다`, recoverPct, volumeRatio);
}
