// src/lib/engine/paperRunner.ts
//
// 모의 자동매매 한 사이클의 **판정** — 순수 함수.
//
// 왜 따로 만드는가 (daily-ladder가 이미 있는데)
// ────────────────────────────────────────────
// daily-ladder는 `ladder_cycles`·`ladder_daily_trades`(마이그레이션 017)를
// 쓴다. 그게 적용되기 전에는 아예 못 돈다. 데모는 **지금 바로** 돌아야
// 하므로 010(paper_positions·paper_accounts)만 있으면 되는 경로를 따로 둔다.
//
// 그리고 데모에는 daily-ladder에 없는 것이 하나 더 필요하다: **청산**.
// 모의 포지션은 지금 손으로 닫지 않으면 영원히 열려 있다. 손절·익절이
// 자동으로 걸리지 않는 연습은 실전과 다른 것을 연습하는 것이다.
//
// 진입 규칙은 단순하고 **명시적**이다
// ──────────────────────────────────
// 여기서 정교한 알파를 만들지 않는다. 만들 수 없고, 만들었다고 말해서도
// 안 된다. 이 파일이 하는 일은 "규칙을 정해 두고 그대로 지키는 기계"를
// 돌려 보는 것이다 — 그 규칙에 우위가 있는지는 백테스트가 답할 질문이다.

import { exitOnMark, DEFAULT_EXIT } from './exitRules';
import {
  entrySignal, DEFAULT_ENTRY_SIGNAL, ENTRY_SIGNAL_LABEL,
  type EntrySignalId,
} from './entrySignals';
import type { UserStrategySignalSpec } from './userStrategySignal';
import type { RegimeView } from '../risk/regime';
import type { Bar } from '../risk/bars';

export interface PaperBar {
  close: number;
}

export interface OpenPaperPos {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  fillPrice: number;
  quantity: number;
  stopLoss: number | null;
  takeProfit: number | null;
  liquidationPrice: number | null;
  openedAt: number;
}

export interface RunnerConfig {
  /** 한 번에 걸 위험(가용 잔고 대비 %) */
  riskPctPerTrade: number;
  /** 손절 폭(%) */
  stopPct: number;
  /** 익절 폭(%). 0이면 익절을 걸지 않는다 */
  takeProfitPct: number;
  leverage: number;
  /** 동시에 열어 둘 수 있는 포지션 수 */
  maxOpenPositions: number;
  /** 최대 보유 시간(시간). 지나면 시간 청산 */
  maxHoldHours: number;
}

export const DEFAULT_RUNNER: RunnerConfig = {
  riskPctPerTrade: 1,
  // 손절·익절·보유시간은 **백테스트와 같은 값**을 쓴다. 여기에 숫자를
  // 다시 적으면 한쪽만 바뀐 채로 두 성적표를 비교하게 된다.
  stopPct: DEFAULT_EXIT.stopPct,
  takeProfitPct: DEFAULT_EXIT.takeProfitPct,
  maxHoldHours: DEFAULT_EXIT.maxHoldHours,
  leverage: 5,
  maxOpenPositions: 1,
};

export type RunnerActionKind = 'OPEN' | 'CLOSE' | 'NONE';

export interface RunnerAction {
  kind: RunnerActionKind;
  reason: string;
  /** OPEN */
  side?: 'LONG' | 'SHORT';
  quantity?: number;
  stopPrice?: number;
  takeProfit?: number;
  /** CLOSE */
  positionId?: string;
  signalDay?: number;
  exitReason?: 'SL' | 'TP' | 'LIQUIDATION' | 'MAX_HOLD';
}

/**
 * 열린 포지션들을 지금 가격으로 점검한다.
 *
 * **청산이 진입보다 먼저다.** 자리를 비워야 새로 들어갈 수 있고, 무엇보다
 * 손절은 미룰 수 없다.
 *
 * 순서도 중요하다: 청산가 → 손절 → 익절. 같은 봉 안에서 셋이 다 닿았다면
 * 가장 나쁜 것이 먼저 일어났다고 본다 — 모의가 실전보다 유리하게 나오면
 * 그 성적표는 쓸모가 없다.
 */
export function planExits(
  positions: OpenPaperPos[] | null | undefined,
  markPrice: number | null,
  nowMs: number,
  cfg: RunnerConfig = DEFAULT_RUNNER,
): RunnerAction[] {
  if (!Array.isArray(positions) || positions.length === 0) return [];

  const out: RunnerAction[] = [];
  for (const p of positions) {
    // **규칙을 여기서 다시 쓰지 않는다.** 백테스트와 같은 함수를 부른다.
    //
    // 예전에는 이 자리에 청산→손절→익절→시간 판정이 그대로 적혀 있었고,
    // 백테스트에는 그 넷이 아예 없었다. 두 벌로 두면 한쪽만 고쳐지고,
    // 그때 성적표는 실전과 다른 기계의 성적이 된다.
    const hit = exitOnMark(
      {
        side: p.side, entry: p.fillPrice,
        stop: p.stopLoss, takeProfit: p.takeProfit,
        liquidation: p.liquidationPrice, openedAt: p.openedAt,
      },
      markPrice, nowMs, { maxHoldHours: cfg.maxHoldHours },
    );
    if (!hit) continue;
    out.push({
      kind: 'CLOSE', positionId: p.id, exitReason: hit.reason,
      reason: `${hit.note} (현재 ${markPrice})`,
    });
  }
  return out;
}

export interface EntryInput {
  symbol: string;
  /** 국면 판정 결과. 'ok'가 아니면 진입하지 않는다 */
  regimeStatus: 'ok' | 'blocked' | 'unknown';
  regimeReason: string;
  /** 국면이 알려준 추세 방향 */
  trend: 'uptrend' | 'downtrend' | 'sideways' | null;
  /**
   * 국면이 함께 준 관측값 — 종가·EMA·ATR·박스·돌파선.
   *
   * 추세 추종은 이것 없이도 돌지만(추세 방향만 쓴다), 역추세·돌파는
   * 이것이 없으면 방향을 내지 않는다. 없는 것을 0으로 바꿔 계산하면
   * "폭 0인 박스의 바닥"·"전고점 0 돌파"가 되어 무조건 진입이 된다.
   */
  view?: RegimeView | null;
  /** 국면이 쓴 봉 전체. **없으면 null** — 봉이 필요한 전략은 쉰다 */
  bars?: Bar[] | null;
  nowMs?: number;
  /**
   * 어느 진입 전략으로 판정할지. 없으면 지금까지 돌던 추세 추종이다.
   *
   * 기본값을 바꾸면 `paper-auto-v1`의 기록이 조용히 다른 기계의 기록이
   * 되므로, 기본값은 고정이고 바꾸려면 **명시해야** 한다.
   */
  signal?: EntrySignalId;
  /**
   * 사용자가 만든 전략. `signal === 'user-strategy'` 일 때만 쓰인다.
   *
   * **여기서 조건을 평가하지 않는다** — 그 판정은 `entrySignals` 가
   * 하고, 이 파일은 수량·증거금·손절 집행만 한다. 전략마다 수량 식이
   * 달라지면 성적표를 비교할 수 없다.
   */
  userStrategy?: UserStrategySignalSpec | null;
  markPrice: number | null;
  /** 진입에 쓸 수 있는 가상 잔고 */
  availableUsd: number | null;
  openCount: number;
  cfg?: Partial<RunnerConfig>;
}

/**
 * 지금 새로 들어갈 것인가.
 *
 * **방향은 전략이 정하고, 크기는 여기서 정한다.**
 *
 * 전에는 "추세 방향으로만 들어간다"가 이 함수 안에 박혀 있었다. 그래서
 * 전략을 몇 개 만들든 전부 추세 추종의 변주였다. 이제 방향은
 * `entrySignals.ts`가 정하고(기본값은 그 추세 추종 그대로), 수량·손절·
 * 익절은 전략과 무관하게 **같은 식**으로 정한다 — 전략마다 사이징이
 * 다르면 어느 쪽이 좋았는지가 아니라 어느 쪽이 더 크게 걸었는지를 보는
 * 것이 된다.
 *
 * 어느 규칙이 돈을 번다고 말하지 않는다. 정해진 규칙을 그대로 지키는지
 * 보려는 것이고, 우위가 있는지는 백테스트가 답할 질문이다.
 */
/**
 * 사용자가 전략에 적은 **최대 배율**과 봇이 쓰는 배율이 어긋나는가.
 *
 * **이 함수는 수량을 바꾸지 않는다.** 지금 모의 봇의 증거금 상한은
 * `cfg.leverage`(봇 설정 · 기본 `PAPER_LEVERAGE`)만 쓰고, 전략에 적은
 * 상한은 어느 경로도 읽지 않는다. 그래서 「최대 2배」로 만든 전략이
 * 봇 배율 5배로 돌아도 사용자는 그 사실을 어디서도 볼 수 없었다.
 *
 * 어느 쪽을 따를지는 **사람이 정할 일**이다 — 봇 배율과 전략 상한은
 * 둘 다 사용자가 넣은 값이고, 한쪽을 자동으로 낮추는 것은
 * `CLAUDE.md` 가 금지한다. 그래서 이 함수는 **적기만 한다.**
 *
 * 못 읽은 값을 0·무한으로 적지 않는다 — 칸이 비어 있는 것과
 * 쓰레기가 적혀 있는 것은 다른 상태이고, 뒤쪽은 그대로 말한다.
 */
export interface OwnLeverageCap {
  /** 전략이 적은 상한. 칸이 없거나 못 읽으면 `null` — 0 으로 적지 않는다 */
  declared: number | null;
  /** 칸은 있는데 수로 읽을 수 없었나 (빈칸과 구분한다) */
  unreadable: boolean;
  /** 봇 배율이 전략 상한을 넘는가. 상한을 모르면 `null` */
  exceeds: boolean | null;
  /**
   * 증거금 상한에 **실제로 쓸** 배율 = `min(봇 배율, 전략 상한)`.
   *
   * 전략 상한이 봇 배율보다 **높으면 올리지 않는다** — 그러면 운영이
   * 정한 설정이 전략 한 줄로 느슨해진다. 봇 배율을 못 읽으면 `null`
   * 이고, 호출부는 지금까지 쓰던 값을 그대로 쓴다(0 으로 떨어뜨리지
   * 않는다 — 수량 0 은 "위험이 없다"가 아니라 "주문이 없다"다).
   */
  effective: number | null;
  /** 사유에 덧붙일 문장. 덧붙일 것이 없으면 빈 문자열 */
  note: string;
}

export function ownLeverageCap(
  spec: UserStrategySignalSpec | null | undefined,
  botLeverage: unknown,
): OwnLeverageCap {
  const bot = posNum(botLeverage);
  const none: OwnLeverageCap = {
    declared: null, unreadable: false, exceeds: null, effective: bot, note: '',
  };
  if (spec == null || typeof spec !== 'object') return none;

  const raw = (spec as Record<string, unknown>).maxLeverage
    ?? (spec as Record<string, unknown>).max_leverage;
  // 칸 자체가 없으면 사용자가 적지 않은 것이다 — 할 말이 없다.
  if (raw === undefined || raw === null) return none;

  const declared = posNum(raw);
  if (declared == null) {
    // 쓰레기가 적혀 있다. **그 값으로 묶지 않는다** — 못 읽은 상한을
    // 0·무한으로 바꿔 쓰면 사용자가 적은 것과 다른 상한이 된다.
    // 그래서 봇 배율을 그대로 쓰고, 지켰다고 적지 않는다.
    return { declared: null, unreadable: true, exceeds: null, effective: bot,
      note: bot == null
        ? ' · 전략에 적은 최대 배율을 읽지 못했습니다 — 상한을 지켰다고 적지 않습니다'
        : ` · 전략에 적은 최대 배율을 읽지 못했습니다 — 봇 배율 ${bot}배로 돕니다.`
          + ' 상한을 지켰다고 적지 않습니다' };
  }
  if (bot == null) {
    return { declared, unreadable: false, exceeds: null, effective: null,
      note: ` · 봇 배율을 읽지 못해 전략 상한 ${declared}배와 맞는지 확인하지 못했습니다` };
  }
  if (bot > declared) {
    // **사용자가 적은 상한을 지킨다.** 봇 배율이 더 높아도 그 상한으로 묶는다.
    return { declared, unreadable: false, exceeds: true, effective: declared,
      note: ` · 전략에 적은 최대 ${declared}배로 증거금을 묶었습니다`
          + ` (봇 배율 ${bot}배보다 낮습니다)` };
  }
  // 전략 상한이 봇 배율과 같거나 더 높다 — 올리지 않고 봇 배율을 쓴다.
  return { declared, unreadable: false, exceeds: false, effective: bot, note: '' };
}

/** 배율로 쓸 수 있는 양수인가. `Number('')`·`Number([])` 가 0 이라 직접 본다 */
function posNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function planEntry(i: EntryInput): RunnerAction {
  const cfg: RunnerConfig = { ...DEFAULT_RUNNER, ...(i.cfg ?? {}) };

  if (i.openCount >= cfg.maxOpenPositions) {
    return { kind: 'NONE', reason: `이미 ${i.openCount}개 열려 있습니다 (최대 ${cfg.maxOpenPositions})` };
  }
  if (i.regimeStatus !== 'ok') {
    return { kind: 'NONE', reason: i.regimeReason || '국면 판정이 진입을 허용하지 않습니다' };
  }
  // 방향은 **전략이** 정한다. 수량·손절·익절은 아래에서 전략과 무관하게
  // 같은 식으로 정한다 — 그래야 전략들의 성적표를 비교할 수 있다.
  const signalId = i.signal ?? DEFAULT_ENTRY_SIGNAL;
  const sig = entrySignal(signalId, { trend: i.trend, view: i.view, markPrice: i.markPrice,
    bars: i.bars, nowMs: i.nowMs, userStrategy: i.userStrategy ?? null });
  if (!sig.side) {
    return { kind: 'NONE',
      reason: signalId === DEFAULT_ENTRY_SIGNAL
        ? sig.reason
        : `[${ENTRY_SIGNAL_LABEL[signalId] ?? signalId}] ${sig.reason}` };
  }
  const price = Number(i.markPrice);
  if (!Number.isFinite(price) || price <= 0) {
    return { kind: 'NONE', reason: '시세를 확인하지 못해 진입하지 않습니다' };
  }
  const avail = i.availableUsd;
  if (avail == null || !Number.isFinite(Number(avail)) || Number(avail) <= 0) {
    return { kind: 'NONE', reason: '가용 잔고를 확인하지 못했습니다 — 충전이 필요할 수 있습니다' };
  }

  const side: 'LONG' | 'SHORT' = sig.side;

  // 수량: 걸 위험 금액 ÷ 손절까지의 거리.
  //
  // 배율로 곱해 최대치를 잡지 않는다. "잔고 × 배율"로 크기를 정하면 손절이
  // 얼마나 먼지와 무관하게 같은 수량이 나오고, 그건 위험을 정한 것이 아니다.
  const riskUsd = Number(avail) * (cfg.riskPctPerTrade / 100);
  const stopDist = sig.stopPrice == null ? price * (cfg.stopPct / 100) : Math.abs(price - sig.stopPrice);
  if (stopDist <= 0) return { kind: 'NONE', reason: '손절 폭이 0입니다' };
  let qty = riskUsd / stopDist;

  // 증거금 상한도 지킨다. 위험 기준 수량이 잔고로 감당 못 할 만큼 크면 줄인다.
  //
  // 배율은 **사용자가 적은 상한과 봇 설정 중 더 엄격한 쪽**이다
  // (`ownLeverageCap`). 전에는 봇 설정만 써서, 「최대 2배」로 만든
  // 전략이 봇 배율 5배로 돌아도 사용자는 그 사실을 알 수 없었다.
  const cap = ownLeverageCap(i.userStrategy, cfg.leverage);
  const marginLeverage = cap.effective ?? cfg.leverage;
  const maxQtyByMargin = (Number(avail) * marginLeverage) / price;
  if (qty > maxQtyByMargin) qty = maxQtyByMargin;

  qty = Number(qty.toFixed(6));
  if (!(qty > 0)) {
    return { kind: 'NONE', reason: `잔고가 작아 주문 수량이 0입니다 (가용 ${Number(avail).toFixed(2)})` };
  }

  const stopPrice = sig.stopPrice ?? (side === 'LONG'
    ? price * (1 - cfg.stopPct / 100)
    : price * (1 + cfg.stopPct / 100));
  const takeProfit = sig.takeProfit ?? (cfg.takeProfitPct > 0
    ? (side === 'LONG'
        ? price * (1 + cfg.takeProfitPct / 100)
        : price * (1 - cfg.takeProfitPct / 100))
    : undefined);

  return {
    kind: 'OPEN', side, quantity: qty,
    stopPrice: Number(stopPrice.toFixed(6)),
    takeProfit: takeProfit != null ? Number(takeProfit.toFixed(6)) : undefined,
    ...(sig.signalDay != null ? { signalDay: sig.signalDay } : {}),
    reason: `${sig.reason} (위험 ${cfg.riskPctPerTrade}% · 손절 ${sig.stopPrice == null
      ? cfg.stopPct : +(stopDist / price * 100).toFixed(2)}%)`
      + cap.note,
  };
}

/** 적어 놨지만 쓰이지 못한 설정 한 건 */
export interface UnusableRunnerKey {
  /** 환경변수 이름. **값은 싣지 않는다** — 설정값은 로그에 남기지 않는다 */
  key: string;
  /** 대신 쓴 값 */
  used: number;
}

export interface RunnerConfigRead {
  cfg: RunnerConfig;
  /**
   * **비어 있지 않게 적었는데 쓰이지 못한** 키. 미설정은 여기 들어오지
   * 않는다 — 안 적은 것과 잘못 적은 것은 다르다.
   */
  unusable: UnusableRunnerKey[];
}

/**
 * 환경변수에서 데모 설정을 읽고, **쓰이지 못한 키를 함께 돌려준다.**
 *
 * 왜 따로 돌려주나
 * ────────────────
 * 규칙(`유한한 양수만`)은 그대로다. `PAPER_STOP_PCT=0`을 기본값으로
 * 되돌리는 것은 옳다 — 손절 0%짜리 설정이 들어가면 안 된다(그 시험이
 * 이미 있다). 문제는 **되돌린 사실이 아무 데도 남지 않는다**는 것이다.
 * 오타(`abc`)와 미설정(``)과 범위를 벗어난 값(`-5`)이 전부 "기본값으로
 * 돌았다"는 **같은 결과**가 되고, 적은 사람은 자기 값이 먹었다고 생각한다.
 *
 * `maxHoldHours`는 특히 그렇다. 시간청산을 끄는 값은 이 저장소에서
 * `NO_TIME_EXIT_HOURS`(= `Infinity`)이고 `exitRules`는 `0`도 끄기로 읽는다
 * (`cfg.maxHoldHours > 0`). 그런데 아래 규칙은 **둘 다 유한한 양수가
 * 아니므로** 기본값으로 되돌린다. 실측(이 회차):
 *
 *   PAPER_MAX_HOLD_HOURS="0"        → 72  (끄려 했는데 켜짐)
 *   PAPER_MAX_HOLD_HOURS="Infinity" → 72  (선언된 끄는 값인데 켜짐)
 *   PAPER_MAX_HOLD_HOURS="abc"      → 72  (오타와 구별 안 됨)
 *
 * **숫자를 바꾸지 않았다.** 끄는 값을 받아들이는 것은 청산 동작을 바꾸는
 * 일이라 따로 결정할 몫이고, 여기서는 되돌린 사실만 적는다.
 */
export function readRunnerConfigRead(env: (k: string) => string | undefined): RunnerConfigRead {
  const unusable: UnusableRunnerKey[] = [];
  const num = (k: string, fallback: number): number => {
    const raw = env(k);
    // 안 적은 것은 알릴 일이 아니다.
    if (raw == null || String(raw).trim() === '') return fallback;
    const v = Number(raw);
    if (Number.isFinite(v) && v > 0) return v;
    unusable.push({ key: k, used: fallback });
    return fallback;
  };
  const cfg: RunnerConfig = {
    riskPctPerTrade: num('PAPER_RISK_PCT', DEFAULT_RUNNER.riskPctPerTrade),
    stopPct: num('PAPER_STOP_PCT', DEFAULT_RUNNER.stopPct),
    takeProfitPct: num('PAPER_TP_PCT', DEFAULT_RUNNER.takeProfitPct),
    leverage: num('PAPER_LEVERAGE', DEFAULT_RUNNER.leverage),
    maxOpenPositions: num('PAPER_MAX_POSITIONS', DEFAULT_RUNNER.maxOpenPositions),
    maxHoldHours: num('PAPER_MAX_HOLD_HOURS', DEFAULT_RUNNER.maxHoldHours),
  };
  return { cfg, unusable };
}

/**
 * 환경변수에서 데모 설정을 읽는다.
 *
 * **판정은 `readRunnerConfigRead` 한 곳에만 있다.** 여기서 규칙을 다시
 * 적으면 두 벌이 되고, 언젠가 한쪽만 고쳐진다.
 */
export function readRunnerConfig(env: (k: string) => string | undefined): RunnerConfig {
  return readRunnerConfigRead(env).cfg;
}
