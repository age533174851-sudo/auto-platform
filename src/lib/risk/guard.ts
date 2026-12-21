// src/lib/risk/guard.ts
// 자동매매 엔진의 안전 가드
//
// 시그널 발생 → paperBuy/Sell 직전에 호출
// 한도 도달 시 활성 전략 전체 disable + 로그

import { loadSettings } from './store';
import type { ExecutionLog } from '@/lib/autotrade/types';

const TODAY_PNL_KEY    = 'tg_today_pnl_v1';        // { date: 'YYYY-MM-DD', pnl: number }
const CONSEC_LOSSES_KEY = 'tg_consec_losses_v1';   // number
const COOLDOWN_UNTIL_KEY = 'tg_autotrade_cooldown_until_v1';  // timestamp

function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

// ─── 오늘의 PnL 추적 ─────────────────────────────────────────
interface TodayPnL { date: string; pnl: number; trades: number; }

export function getTodayPnL(): TodayPnL {
  if (typeof window === 'undefined') return { date: todayStr(), pnl: 0, trades: 0 };
  try {
    const raw = window.localStorage.getItem(TODAY_PNL_KEY);
    if (!raw) return { date: todayStr(), pnl: 0, trades: 0 };
    const parsed = JSON.parse(raw);
    if (parsed?.date === todayStr()) {
      return {
        date:   parsed.date,
        pnl:    typeof parsed.pnl    === 'number' ? parsed.pnl    : 0,
        trades: typeof parsed.trades === 'number' ? parsed.trades : 0,
      };
    }
    // 날짜 바뀌었으면 리셋
    return { date: todayStr(), pnl: 0, trades: 0 };
  } catch { return { date: todayStr(), pnl: 0, trades: 0 }; }
}

export function recordTradePnL(pnl: number): TodayPnL {
  if (typeof window === 'undefined') return { date: todayStr(), pnl: 0, trades: 0 };
  const cur = getTodayPnL();
  const next: TodayPnL = {
    date:   todayStr(),
    pnl:    cur.pnl + pnl,
    trades: cur.trades + 1,
  };
  try { window.localStorage.setItem(TODAY_PNL_KEY, JSON.stringify(next)); } catch {}
  return next;
}

export function resetTodayPnL(): void {
  if (typeof window === 'undefined') return;
  try { window.localStorage.setItem(TODAY_PNL_KEY, JSON.stringify({ date: todayStr(), pnl: 0, trades: 0 })); } catch {}
}

// ─── 연속 손실 카운터 ────────────────────────────────────────
export function getConsecutiveLosses(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(CONSEC_LOSSES_KEY);
    return raw ? Math.max(0, parseInt(raw, 10)) : 0;
  } catch { return 0; }
}

export function recordTradeResult(pnl: number): number {
  if (typeof window === 'undefined') return 0;
  const cur = getConsecutiveLosses();
  const next = pnl < 0 ? cur + 1 : 0;        // 손실이면 +1, 익절이면 리셋
  try { window.localStorage.setItem(CONSEC_LOSSES_KEY, String(next)); } catch {}
  return next;
}

// ─── 쿨다운 ──────────────────────────────────────────────────
export function getCooldownUntil(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(COOLDOWN_UNTIL_KEY);
    return raw ? parseInt(raw, 10) : 0;
  } catch { return 0; }
}

export function setCooldown(minutes: number): number {
  if (typeof window === 'undefined') return 0;
  const until = Date.now() + minutes * 60_000;
  try { window.localStorage.setItem(COOLDOWN_UNTIL_KEY, String(until)); } catch {}
  return until;
}

export function clearCooldown(): void {
  if (typeof window === 'undefined') return;
  try { window.localStorage.removeItem(COOLDOWN_UNTIL_KEY); } catch {}
}

// ─── 가드 체크 — 시그널 평가 전 호출 ─────────────────────
export interface GuardResult {
  pass:        boolean;
  reason?:     string;
  shouldDisable: boolean;
  // 추가 정보
  todayPnL:    number;
  todayLimit:  number | null;
  consecutive: number;
  consecutiveLimit: number;
  cooldownUntil: number;
}

export function checkRiskGuard(): GuardResult {
  const settings  = loadSettings();
  const today     = getTodayPnL();
  const consec    = getConsecutiveLosses();
  const cooldownU = getCooldownUntil();

  const base: Omit<GuardResult,'pass'|'shouldDisable'|'reason'> = {
    todayPnL:    today.pnl,
    todayLimit:  settings.dailyMaxLossKRW,
    consecutive: consec,
    consecutiveLimit: settings.consecutiveLossLimit,
    cooldownUntil: cooldownU,
  };

  // 안전장치 OFF면 가드 통과 (사용자 책임)
  if (!settings.safetyEnabled) {
    return { ...base, pass: true, shouldDisable: false };
  }

  // 쿨다운 중
  if (cooldownU > Date.now()) {
    const min = Math.ceil((cooldownU - Date.now()) / 60_000);
    return {
      ...base,
      pass: false,
      shouldDisable: false,    // 쿨다운은 자동매매 전체 disable이 아니라 일시정지
      reason: `쿨다운 중 (${min}분 남음)`,
    };
  }

  // 일일 손실 한도
  if (settings.dailyMaxLossKRW != null && today.pnl <= -settings.dailyMaxLossKRW) {
    return {
      ...base,
      pass: false,
      shouldDisable: true,
      reason: `일일 손실 한도 도달 (오늘 ${Math.floor(today.pnl).toLocaleString('ko-KR')}원 / 한도 -${settings.dailyMaxLossKRW.toLocaleString('ko-KR')}원)`,
    };
  }

  // 연속 손실 한도
  if (consec >= settings.consecutiveLossLimit) {
    // 연속 손실은 쿨다운 시작 (전체 disable 아님)
    setCooldown(settings.cooldownMinutes);
    return {
      ...base,
      pass: false,
      shouldDisable: false,
      reason: `연속 ${consec}회 손실 — ${settings.cooldownMinutes}분 쿨다운 시작`,
      cooldownUntil: Date.now() + settings.cooldownMinutes * 60_000,
    };
  }

  return { ...base, pass: true, shouldDisable: false };
}

/** 정지가 **실제로 걸렸는가.** */
export interface AutoDisableResult {
  /** 끄려고 시도한 활성 전략 수 */
  attempted: number;
  /** 저장까지 확인된 수 */
  disabled: number;
  /** **꺼지지 않은 전략 id** — 비어 있지 않으면 그 봇은 계속 돈다 */
  failed: string[];
  /** 목록 자체를 읽지 못했는가 */
  listReadFailed: boolean;
  /** 사람이 읽을 한 줄 */
  note: string;
}

// ─── 일일 한도 도달 시: 활성 전략 모두 비활성화 ────────────
/**
 * ★ **예전에는 꺼졌는지 확인하지 않았다.**
 *
 *     active.forEach(s => toggleEnabled(s.id, false));   // 반환값을 안 본다
 *
 * 전부 `try { … } catch { /* best-effort *\/ }` 안에 있었다. 그래서 둘 중
 * 어느 쪽이 나도 **조용했다** (2026-12-09 실측, `store.ts` 를 가짜
 * `localStorage` 로 직접 돌림):
 *
 *   · `localStorage` 쓰기 실패 → `toggleEnabled` 가 `{enabled:false}` 를
 *     돌려주지만 저장소에는 `enabled: true` 가 그대로다
 *   · 저장소에 `null` 줄이 하나 → `listStrategies()` 가 `TypeError` 로
 *     던지고, 그 예외가 바로 이 `catch` 에 먹혀 **한 건도 끄지 않고 끝난다**
 *
 * 즉 **일일 손실 한도에 도달해 "자동매매 정지"를 실행했는데 전략이 켜진
 * 채로 남을 수 있었고, 화면에는 정지 알림만 떴다.** 못 끈 것을 "껐다"로
 * 적지 않는다 (`CLAUDE.md`: 확인하지 못한 것은 통과가 아니다).
 */
export async function autoDisableAllStrategies(reason: string): Promise<AutoDisableResult> {
  const none: AutoDisableResult = {
    attempted: 0, disabled: 0, failed: [], listReadFailed: false, note: '',
  };
  if (typeof window === 'undefined') return none;

  // ★ **`listStrategies()` 가 던지기만 기다리면 못 잡는다.**
  //
  //   앞 커밋에서 이 catch 를 넣었지만, 같은 커밋의 `store.readAllCounted`
  //   가 읽기 실패를 **빈 목록**으로 바꿔서 이 블록은 영원히 돌지 않았다.
  //   2026-12-10 실측 (활성 전략 2개가 저장된 상태에서 `getItem` 이 던짐):
  //
  //     attempted 0 · disabled 0 · listReadFailed **false** · note 빈값
  //     두 전략은 `enabled: true` 로 남고 정지 알림에도 적히지 않았다
  //
  //   그래서 예외만 보지 않고 **저장소가 읽혔는지(`readOk`)를 직접 본다.**
  let active: { id: string }[] = [];
  try {
    const { listStrategiesVerdict } = await import('@/lib/strategies/store');
    const v = listStrategiesVerdict();
    if (!v.readOk) {
      const out: AutoDisableResult = {
        ...none, listReadFailed: true,
        note: `전략 목록을 읽지 못해 한 건도 끄지 못했습니다 (${v.why})`
          + ' — 켜져 있던 봇은 그대로 돕니다',
      };
      notifyStop(reason, out);
      return out;
    }
    active = v.strategies.filter(s => s.enabled);
  } catch {
    // 모듈 자체를 못 불렀다. **"활성 전략 0개"가 아니다.**
    const out: AutoDisableResult = {
      ...none, listReadFailed: true,
      note: '전략 목록을 읽지 못해 한 건도 끄지 못했습니다 — 켜져 있던 봇은 그대로 돕니다',
    };
    notifyStop(reason, out);
    return out;
  }

  const failed: string[] = [];
  for (const s of active) {
    try {
      const { toggleEnabled } = await import('@/lib/strategies/store');
      if (toggleEnabled(s.id, false) == null) failed.push(s.id);
    } catch { failed.push(s.id); }
  }

  const out: AutoDisableResult = {
    attempted: active.length,
    disabled: active.length - failed.length,
    failed,
    listReadFailed: false,
    note: failed.length === 0
      ? ''
      : `전략 ${failed.length}/${active.length}개가 꺼지지 않았습니다 — 저장이 되지 않았습니다.`
        + ' 그 봇은 계속 돕니다',
  };
  notifyStop(reason, out);
  return out;
}

/** 정지 알림. **못 끈 것이 있으면 그것도 같이 적는다.** */
function notifyStop(reason: string, r: AutoDisableResult): void {
  if (typeof window === 'undefined') return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification('TRAIGO — 자동매매 정지', {
      body: r.note ? `${reason}\n⚠ ${r.note}` : reason,
      icon: '/icon-192.png',
    });
  } catch {}
}
