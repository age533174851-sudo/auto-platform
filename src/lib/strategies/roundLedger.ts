// src/lib/strategies/roundLedger.ts
//
// **한 회차와 전체 회차는 다른 숫자다.**
//
// 무엇이 문제였나
// ───────────────
// 화면에 `잔고`와 `누적손익`이 한 줄로 나란히 있었다. 그런데 목표가
// 있는 프로필은 목표에 닿으면 계좌가 시드로 되감긴다. 그래서 그 두
// 숫자는 **지금 돌고 있는 판의 것**이고, 지금까지 열 판을 어떻게 했는지는
// 어디에도 없었다.
//
// 그 상태에서 사용자가 볼 수 있는 것은 이런 것이다:
//
//   잔고 $1,000 · 누적손익 $0
//
// 방금 세 판을 내리 파산시켰어도 화면은 저렇게 적는다. 계좌가 되감겼기
// 때문이다. **되감긴 것은 계좌지 사실이 아니다.**
//
// 회차 모드를 왜 나누나
// ─────────────────────
// "10만불까지 가는 데 몇 판 걸리나"와 "$1,000으로 시작해서 계속 굴리면
// 어디까지 가나"는 완전히 다른 질문이다.
//
//   · 독립 회차(INDEPENDENT_ROUNDS) — 매 판 새로 $1,000을 넣는다.
//     열 판이면 총 $10,000을 넣은 것이다. 성공률이 뜻을 갖는다.
//   · 연속 복리(CONTINUOUS_COMPOUND) — 이전 판이 끝난 잔고에서 이어서
//     시작한다. 넣은 돈은 처음 $1,000뿐이다.
//
// **두 모드의 결과를 한 표에 더하면 안 된다.** 독립 회차에서 열 번 넣은
// $10,000과 연속 복리에서 한 번 넣은 $1,000을 같은 '총 투입'에 더하면,
// 그 합계는 아무 뜻도 없다. 그래서 장부를 모드별로 따로 둔다 — 섞이지
// 않게 하는 가장 확실한 방법은 애초에 같은 통에 안 담는 것이다.

import type { StrategyType } from './profiles';
import type { RiskPresetId } from './profilePreset';
import { presetOf } from './profilePreset';

export type RoundMode = 'INDEPENDENT_ROUNDS' | 'CONTINUOUS_COMPOUND';

export const DEFAULT_ROUND_MODE: RoundMode = 'INDEPENDENT_ROUNDS';

export const MODE_INFO: Record<RoundMode, { label: string; desc: string }> = {
  INDEPENDENT_ROUNDS: {
    label: '독립 회차',
    desc: '매 회차 시드를 새로 넣습니다 — 10회면 시드 10개를 넣은 것입니다',
  },
  CONTINUOUS_COMPOUND: {
    label: '연속 복리',
    desc: '이전 회차가 끝난 잔고에서 이어서 시작합니다 — 넣은 돈은 처음 한 번뿐입니다',
  },
};

export function roundModeOf(raw: any): RoundMode {
  const s = String(raw ?? '').trim().toUpperCase();
  return s === 'CONTINUOUS_COMPOUND' ? 'CONTINUOUS_COMPOUND' : DEFAULT_ROUND_MODE;
}

export interface RoundEntry {
  n: number;
  mode: RoundMode;
  /** 어느 설정에서 나온 결과인가. 섞이면 합계가 뜻을 잃는다 */
  preset: RiskPresetId;
  /**
   * 회차 시작 잔고. **읽지 못했으면 `null`이다.**
   *
   * `0`으로 적으면 안 된다 — 0은 "시작할 돈이 없었다"는 사실이고,
   * 그 값으로 `pnl`을 계산하면 **끝 잔고 전체가 이익으로** 기록된다
   * (2026-12-02 실측: 시작을 못 읽은 회차가 `pnl +1500` · 승률 100%).
   */
  startEquity: number | null;
  /**
   * 회차 끝 잔고. **읽지 못했으면 `null`이다.**
   *
   * `0`은 "다 날렸다"는 사실이므로 그대로 둔다. 못 읽은 것을 0으로
   * 적으면 **진행 중인 회차가 전액 손실로** 기록된다 (실측: `pnl −1000`).
   */
  endEquity: number | null;
  /**
   * 이 회차에 **새로 넣은 돈.**
   *
   * 독립 회차는 매번 시드만큼, 연속 복리는 첫 회차만 시드만큼이고
   * 그 뒤로는 0이다. 이 값을 안 나누면 '총 투입'이 두 모드에서
   * 전혀 다른 뜻이 된다.
   */
  capitalInjected: number | null;
  /** 끝 − 시작. **둘 중 하나라도 못 읽었으면 `null`이다** */
  pnl: number | null;
  trades: number;
  wins: number;
  reached: boolean;
  /** 파산으로 끝났나. 목표 미달과 파산은 다른 결과다 */
  ruined: boolean;
  reason: string;
  /**
   * 종료 사유 코드. **옛 회차에는 없다** — 그때는 endReasonOf가
   * 문장에서 되짚는다. 통째로 UNKNOWN으로 만들면 지금까지의 통계가
   * 전부 사라진다.
   */
  endReason?: RoundEndReason;
  simSeconds: number;
}

/**
 * 회차가 **왜** 끝났는가.
 *
 * 지금은 `reason`이 사람이 읽는 문장 하나뿐이라("손으로 회차 종료",
 * "파산", "모의 90일 도달 — 목표 미달") 통계를 낼 수 없다. 목표를
 * 못 찍고 끝난 것과 손으로 멈춘 것과 낙폭에 걸려 선 것이 전부
 * '실패'로 뭉쳐 있으면, 그 실패율은 아무 뜻이 없다.
 */
export type RoundEndReason =
  /** 목표 잔고에 닿았다 */
  | 'TARGET_HIT'
  /** 파산선 아래로 떨어졌다 */
  | 'RUIN'
  /** 낙폭 한도에 걸려 멈췄다 — 파산과 다르다 */
  | 'MDD_STOP'
  /** 정해진 거래 수를 다 썼다 */
  | 'MAX_TRADES'
  /** 정해진 기간을 다 썼다 */
  | 'MAX_TIME'
  /** 사람이 멈췄다 */
  | 'MANUAL_STOP'
  /** 무엇 때문인지 모른다 */
  | 'UNKNOWN';

export const END_REASON_LABEL: Record<RoundEndReason, string> = {
  TARGET_HIT: '목표 달성',
  RUIN: '파산',
  MDD_STOP: '낙폭 한도 중단',
  MAX_TRADES: '거래 수 소진',
  MAX_TIME: '기간 소진',
  MANUAL_STOP: '수동 종료',
  UNKNOWN: '사유 미상',
};

/**
 * 회차의 종료 사유를 정한다.
 *
 * **저장된 코드가 있으면 그것이 우선이다.** 없으면(이 필드가 생기기
 * 전에 쌓인 회차) 문장에서 되짚는다 — 옛 기록을 통째로 UNKNOWN으로
 * 만들면 지금까지의 통계가 전부 사라진다.
 */
export function endReasonOf(r: Partial<RoundEntry> | null | undefined): RoundEndReason {
  if (!r) return 'UNKNOWN';
  const stored = String((r as any).endReason ?? '').trim().toUpperCase();
  if (stored in END_REASON_LABEL) return stored as RoundEndReason;

  // **파산을 목표보다 먼저 본다.** 파산선에서 목표를 찍을 수는 없고,
  // 둘 다 참으로 기록된 회차가 있으면 나쁜 쪽이 사실이다.
  if (r.ruined === true) return 'RUIN';
  if (r.reached === true) return 'TARGET_HIT';

  const t = String(r.reason ?? '');
  if (t.includes('낙폭') || t.includes('MDD')) return 'MDD_STOP';
  if (t.includes('손으로') || t.includes('수동')) return 'MANUAL_STOP';
  if (t.includes('거래') && t.includes('도달')) return 'MAX_TRADES';
  if (t.includes('일') || t.includes('기간')) return 'MAX_TIME';
  return 'UNKNOWN';
}

export interface LedgerBook {
  profileId: StrategyType;
  mode: RoundMode;
  rounds: RoundEntry[];
}

export interface LedgerSummary {
  mode: RoundMode;
  totalRounds: number;
  /**
   * 총 투입 — 지금까지 새로 넣은 돈의 합.
   *
   * **투입금 하나라도 못 읽었으면 `null`이다.** 0 으로 더하면 "안 넣었다"
   * 는 사실이 되고, 총 회수를 아는 경우에 순손익이 전부 이익으로 확정된다.
   */
  totalCapitalInjected: number | null;
  /**
   * 총 회수 — 독립 회차는 각 판 끝 잔고의 합, 연속 복리는 마지막 잔고.
   *
   * **합에 들어갈 회차의 끝 잔고를 하나라도 못 읽었으면 `null`이다.**
   * 그것을 0으로 더하면 그 합계는 "그만큼 날렸다"는 거짓이 된다 —
   * 연속 복리는 마지막 잔고 하나가 손에 있는 전부라서, 그 하나를 못
   * 읽으면 **"지금 가진 돈이 0원"** 이라고 적는 셈이다(실측).
   */
  totalFinalEquity: number | null;
  /** 전체 순손익 = 총 회수 − 총 투입. 총 회수를 모르면 `null` */
  totalNetPnl: number | null;
  successfulRounds: number;
  failedRounds: number;
  ruinedRounds: number;
  /**
   * **돈을 번 회차 수.** 목표 달성과 다르다.
   *
   * 지금까지 '성공률 0%'가 무엇을 뜻하는지 애매했다 — 원금보다
   * 플러스로 끝나도 목표를 못 찍으면 실패로 세어졌기 때문이다.
   * 그 둘은 완전히 다른 사실이라 따로 센다.
   */
  profitableRounds: number;
  /**
   * **번 것도 잃은 것도 아니라 판정할 수 없는 회차 수.**
   *
   * 시작·끝 잔고 중 하나를 못 읽으면 그 회차는 수익도 손실도 아니다.
   * 손실로 세면 성적표가 부당하게 나빠지고, 수익으로 세면 거짓이 된다.
   * 그래서 분모에서 빼고 **몇 건을 뺐는지 적는다**(0으로 적지 않는다).
   */
  undecidableRounds: number;
  /**
   * **투입금을 못 읽은 회차 수.** 손익 판정(`undecidableRounds`)과 다르다 —
   * 투입을 몰라도 그 회차가 벌었는지 잃었는지는 알 수 있다. 다만 총 투입과
   * 총 순손익은 알 수 없고, 그것을 0 으로 적지 않기 위해 따로 센다.
   */
  unknownInjectedRounds: number;
  /** 목표 달성률 0~1. 회차가 없으면 null — 0%가 아니다 */
  targetHitRate: number | null;
  /**
   * 수익 회차율 0~1. **분모는 판정 가능한 회차뿐이다.**
   * 판정 가능한 회차가 없으면 null — 0%가 아니다.
   */
  profitableRate: number | null;
  /** 파산률 0~1. 회차가 없으면 null */
  ruinRate: number | null;
  /**
   * 종료 사유별 회차 수.
   *
   * '실패 12회'로는 아무것도 못 한다 — 낙폭에 걸려 선 것과 손으로
   * 멈춘 것과 목표를 못 찍은 것은 각각 다음에 할 일이 다르다.
   */
  byEndReason: Record<RoundEndReason, number>;
  /**
   * 회차 끝 잔고의 중앙값. **읽은 잔고만 쓴다** — 못 읽은 것을 0으로
   * 넣으면 중앙값이 그쪽으로 끌려간다. 읽은 것이 없으면 null.
   */
  medianRoundEquity: number | null;
  totalTrades: number;
  totalWins: number;
  totalSimSeconds: number;
  /**
   * 이 장부에 두 가지 이상의 설정에서 나온 회차가 섞여 있나.
   *
   * 섞였다고 지우지는 않는다 — 지우는 것은 사용자가 정한다. 다만
   * **합계가 그 사실 위에 서 있다는 것은 화면에 적혀야 한다.**
   */
  mixedPresets: boolean;
  presets: RiskPresetId[];
}

const KEY = (id: StrategyType, mode: RoundMode) => `tg_round_ledger_${id}_${mode}_v1`;

/** profileRisk와 같은 이유로 메모리 대체 저장소를 둔다 — 없으면 테스트가 아무것도 확인 못 한다. */
const mem = new Map<string, string>();
function store(): { get(k: string): string | null; set(k: string, v: string): void } {
  if (typeof window !== 'undefined' && window.localStorage) {
    return {
      get: k => { try { return window.localStorage.getItem(k); } catch { return mem.get(k) ?? null; } },
      set: (k, v) => { try { window.localStorage.setItem(k, v); } catch { mem.set(k, v); } },
    };
  }
  return { get: k => mem.get(k) ?? null, set: (k, v) => { mem.set(k, v); } };
}

export function __clearRoundLedgerMemory() { mem.clear(); }

function emptyBook(id: StrategyType, mode: RoundMode): LedgerBook {
  return { profileId: id, mode, rounds: [] };
}

export function loadBook(id: StrategyType, mode: RoundMode): LedgerBook {
  const m = roundModeOf(mode);
  try {
    const raw = store().get(KEY(id, m));
    if (!raw) return emptyBook(id, m);
    const b = JSON.parse(raw) as LedgerBook;
    b.profileId = id;
    // **저장된 모드를 믿지 않는다.** 키가 모드를 담고 있으므로 키가
    // 진실이다. 안에 다른 모드가 적혀 있으면 그건 옛 저장분의 흔적이고,
    // 그대로 두면 화면이 다른 모드의 이름표를 단다.
    b.mode = m;
    if (!Array.isArray(b.rounds)) b.rounds = [];
    for (const r of b.rounds) { r.mode = m; r.preset = presetOf(r.preset); }
    return b;
  } catch { return emptyBook(id, m); }
}

function saveBook(b: LedgerBook) {
  try { store().set(KEY(b.profileId, b.mode), JSON.stringify(b)); } catch {}
}

/** 다음 회차 번호 (1부터) */
export function nextRoundNo(id: StrategyType, mode: RoundMode): number {
  return loadBook(id, mode).rounds.length + 1;
}

/**
 * 다음 회차를 **얼마에서 시작하는가.**
 *
 * 연속 복리는 이전 회차가 끝난 잔고다. 여기서 시드를 돌려주면 복리가
 * 아니라 독립 회차가 되고, 그런데도 화면에는 '연속 복리'라고 적힌다 —
 * 이름과 동작이 갈리는 쪽이 조용히 틀리는 쪽이다.
 *
 * 파산으로 끝났으면 이어 갈 잔고가 없다. 그때는 시드를 다시 넣는다.
 *
 * ⚠ 여기서 한 번 틀렸다. 예전 구현은 `endEquity <= 0`만 봤다.
 *
 * 그런데 이 저장소의 **파산은 잔고 0이 아니다** — 시드의 0.5% 아래로
 * 떨어지면 파산이고, 그건 여전히 양수다. 그래서 이런 일이 났다:
 *
 *   1회차  10,000,000 → 파산 판정 → 잔고 49,819
 *   2회차  49,819에서 시작(시드 재투입 안 함) → 249
 *
 * 죽은 잔고를 계속 복리로 굴린 것이다. 그 회차들의 수익률·낙폭·목표
 * 도달률이 전부 그 위에서 계산되므로, **전략을 판단하는 통계가 통째로
 * 오염된다.** 주석은 ruined를 말하는데 코드는 0만 봤다 — 설명과 동작이
 * 갈리면 아무도 안 읽는 쪽(코드)이 이긴다.
 */
export function nextStartEquity(
  id: StrategyType, mode: RoundMode, seed: number,
): { equity: number; injected: number } {
  const m = roundModeOf(mode);
  if (m === 'INDEPENDENT_ROUNDS') return { equity: seed, injected: seed };

  const rounds = loadBook(id, m).rounds;
  if (rounds.length === 0) return { equity: seed, injected: seed };
  const last = rounds[rounds.length - 1];
  const end = Number(last.endEquity);
  // 파산한 계좌에서 이어 갈 수는 없다. 새로 넣는다 — 그리고 그것은
  // '투입'이므로 총 투입에 더해져야 한다.
  //
  // **ruined를 먼저 본다.** 잔고가 양수여도 파산은 파산이다. 0만 보면
  // 시드의 0.5%인 죽은 잔고를 계속 굴리게 된다.
  if (last.ruined === true) return { equity: seed, injected: seed };
  if (!Number.isFinite(end) || end <= 0) return { equity: seed, injected: seed };
  return { equity: end, injected: 0 };
}

export interface AppendInput {
  preset: RiskPresetId;
  startEquity: number;
  endEquity: number;
  capitalInjected: number;
  trades: number;
  wins: number;
  reached: boolean;
  ruined: boolean;
  reason: string;
  /** 종료 사유. 안 주면 reached·ruined·문장에서 되짚는다 */
  endReason?: RoundEndReason;
  simSeconds: number;
}

/**
 * 돈으로 읽을 수 있는 값인가. **변환하지 않는다.**
 *
 * 받는 것은 둘뿐이다:
 *   · `number` — 유한하고 음수가 아닌 것
 *   · **정규 십진 문자열** — 공백을 떼고 `-1000` · `1000` · `1000.5` 모양
 *
 * 2026-12-02 검수에서 실측된 것(첫 수정이 `Number(v)`를 써서 통과시킨 값):
 *
 *     ' \t' → Number(' \t') === 0    → 시작 0 · pnl +1500 · 승률 100%
 *     []    → Number([])    === 0    → 같다
 *     '0x0' → 0 · '0x10' → 16        → 16 원에 끝난 회차로 기록
 *     [100] → 100                    → 배열이 잔고가 된다
 *
 * `''`만 막아서는 부족했다 — 공백만 있는 문자열, 배열, 16진수가 전부
 * 숫자로 **바뀌어** 저장되고, 저장된 뒤에는 원래 입력이 무엇이었는지
 * 알 수 없다. #936 에서 같은 지적을 받고 봉 값에 `barPrice`(숫자 타입만)
 * 를 둔 것과 같은 이유다.
 *
 * `0`은 **그대로 둔다** — "다 날렸다"는 사실이고, 그것을 `null`로 바꾸면
 * 실제 파산이 기록에서 사라진다.
 */
const DECIMAL = /^[+-]?\d+(?:\.\d+)?$/;
const moneyOf = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!DECIMAL.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
};
/** 잔고. `moneyOf`와 같은 계약 — 이름만 쓰는 쪽에 맞춘다 */
const equityOf = moneyOf;

export function appendRound(id: StrategyType, mode: RoundMode, r: AppendInput): LedgerBook {
  const b = loadBook(id, mode);
  const startEquity = equityOf(r.startEquity);
  const endEquity = equityOf(r.endEquity);
  b.rounds.push({
    n: b.rounds.length + 1,
    mode: b.mode,
    preset: presetOf(r.preset),
    startEquity,
    endEquity,
    // 투입금도 같은 계약이다. 못 읽은 것을 `0`으로 적으면 "이번 판에
    // 새로 넣은 돈이 없다"는 **사실**이 되고, 그 0 이 총 순손익을 만든다
    // (실측: inj=null → 총투입 0 · 순손익 +1500).
    capitalInjected: moneyOf(r.capitalInjected),
    // 둘 중 하나라도 모르면 손익도 모른다. 모르는 쪽을 0으로 놓고 빼면
    // 없던 이익이나 없던 전액 손실이 생긴다.
    pnl: startEquity == null || endEquity == null ? null : endEquity - startEquity,
    trades: Math.max(0, Math.floor(Number(r.trades) || 0)),
    wins: Math.max(0, Math.floor(Number(r.wins) || 0)),
    reached: !!r.reached,
    ruined: !!r.ruined,
    reason: String(r.reason ?? ''),
    // 넘어온 코드가 있으면 그것을, 없으면 지금 사실에서 정한다.
    endReason: endReasonOf({ ...r, endReason: (r as any).endReason } as any),
    simSeconds: Math.max(0, Number(r.simSeconds) || 0),
  });
  saveBook(b);
  return b;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) / 2;
  return s.length % 2 ? s[i] : (s[Math.floor(i)] + s[Math.ceil(i)]) / 2;
}

/**
 * 전체 회차 장부를 요약한다.
 *
 * **'총 회수'가 모드마다 다르다.** 독립 회차는 판마다 따로 넣고 따로
 * 뺐으니 끝 잔고를 더하는 것이 맞다. 연속 복리는 같은 돈이 이어져
 * 흐르므로 더하면 같은 돈을 여러 번 세게 된다 — 마지막 잔고 하나가
 * 지금 손에 있는 전부다.
 */
export function summarize(book: LedgerBook): LedgerSummary {
  const rounds = Array.isArray(book?.rounds) ? book.rounds : [];
  const mode = roundModeOf(book?.mode);
  const n = rounds.length;

  // 투입금 하나를 못 읽으면 총 투입도 모르는 값이다 — 0 으로 더하면
  // 총 회수를 아는 경우에 **순손익이 전부 이익으로** 확정된다.
  const injected = rounds.map(r => moneyOf(r.capitalInjected));
  const unknownInjectedRounds = injected.filter(v => v == null).length;
  const totalCapitalInjected = unknownInjectedRounds > 0
    ? null
    : injected.reduce((a, v) => a + (v as number), 0);
  // 합에 들어갈 잔고를 **하나라도** 못 읽었으면 그 합은 모르는 값이다.
  const contributing = mode === 'CONTINUOUS_COMPOUND'
    ? (n > 0 ? [equityOf(rounds[n - 1].endEquity)] : [])
    : rounds.map(r => equityOf(r.endEquity));
  const totalFinalEquity = contributing.some(v => v == null)
    ? null
    : contributing.reduce((a, v) => a + (v as number), 0);

  const successfulRounds = rounds.filter(r => r.reached).length;
  const ruinedRounds = rounds.filter(r => r.ruined).length;
  // **원금과 비교한다.** 시작 잔고보다 많이 끝났으면 번 회차다.
  // 목표를 못 찍었어도 번 것은 번 것이다.
  //
  // 한쪽을 못 읽은 회차는 **번 것도 잃은 것도 아니다.** 예전에는 둘 다
  // 0으로 바꿔 비교해서, 시작을 못 읽으면 전부 '번 회차'가 되고 끝을 못
  // 읽으면 전부 '잃은 회차'가 됐다.
  const decidable = rounds.filter(
    r => equityOf(r.startEquity) != null && equityOf(r.endEquity) != null);
  const undecidableRounds = n - decidable.length;
  const profitableRounds = decidable.filter(
    r => (equityOf(r.endEquity) as number) > (equityOf(r.startEquity) as number)).length;

  const byEndReason = Object.keys(END_REASON_LABEL).reduce((acc, k) => {
    acc[k as RoundEndReason] = 0; return acc;
  }, {} as Record<RoundEndReason, number>);
  for (const r of rounds) byEndReason[endReasonOf(r)]++;
  const presets = Array.from(new Set(rounds.map(r => presetOf(r.preset))));

  return {
    mode,
    totalRounds: n,
    totalCapitalInjected,
    totalFinalEquity,
    totalNetPnl: totalFinalEquity == null || totalCapitalInjected == null
      ? null : totalFinalEquity - totalCapitalInjected,
    successfulRounds,
    failedRounds: n - successfulRounds,
    ruinedRounds,
    // **회차가 없으면 0%가 아니라 '아직 없음'이다.** 0%로 적으면
    // 한 판도 안 돌린 전략이 '성공률 0%'로 보인다.
    profitableRounds,
    undecidableRounds,
    unknownInjectedRounds,
    targetHitRate: n > 0 ? successfulRounds / n : null,
    // 분모는 판정 가능한 회차뿐이다 — 판정 못 한 회차를 분모에 넣으면
    // 읽기 실패가 성적을 깎는다.
    profitableRate: decidable.length > 0 ? profitableRounds / decidable.length : null,
    ruinRate: n > 0 ? ruinedRounds / n : null,
    byEndReason,
    // 읽은 잔고만 중앙값에 넣는다.
    medianRoundEquity: median(
      rounds.map(r => equityOf(r.endEquity)).filter((v): v is number => v != null)),
    totalTrades: rounds.reduce((a, r) => a + (Number(r.trades) || 0), 0),
    totalWins: rounds.reduce((a, r) => a + (Number(r.wins) || 0), 0),
    totalSimSeconds: rounds.reduce((a, r) => a + (Number(r.simSeconds) || 0), 0),
    mixedPresets: presets.length > 1,
    presets,
  };
}

/** 이 모드의 장부만 지운다. 다른 모드는 그대로다 */
export function clearBook(id: StrategyType, mode: RoundMode): LedgerBook {
  const b = emptyBook(id, roundModeOf(mode));
  saveBook(b);
  return b;
}

/** 두 모드의 장부를 모두 지운다 */
export function clearAllBooks(id: StrategyType): void {
  clearBook(id, 'INDEPENDENT_ROUNDS');
  clearBook(id, 'CONTINUOUS_COMPOUND');
}

export const ALL_ROUND_MODES: RoundMode[] = ['INDEPENDENT_ROUNDS', 'CONTINUOUS_COMPOUND'];
