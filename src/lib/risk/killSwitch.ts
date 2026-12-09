// src/lib/risk/killSwitch.ts
// Daily/Weekly/Monthly MDD 킬스위치 — 계좌 손실 제한 + 신규진입 차단
// 서버 영속(Supabase table: kill_switch_state) → webhook도 동일 상태 참조

export type KillAction = 'A' | 'B' | 'C' | 'D';  // A:신규차단 B:봇정지 C:오픈주문취소 D:전포지션종료

export interface KillSwitchConfig {
  enabled: boolean;
  dailyLimitPct: number;
  weeklyLimitPct: number;
  monthlyLimitPct: number;
  absLimitUsdt: number;     // 0 = 미사용
  actionMode: string;       // 예: 'BC' (B+C 기본) — **설정값**
  /**
   * 이번 발동을 **실제로 만든** 조합. 설정값과 다를 수 있다.
   *
   * 화면에서 단계를 골라 누르면(`body.level`) 그 조합이 여기 남는다.
   * 리셋되면 비운다. **비어 있으면 읽는 쪽이 가장 강한 쪽으로 판단한다**
   * (`effectiveModeOf`) — 무엇으로 켜졌는지 모른 채 느슨하게 풀지 않는다.
   */
  effectiveActionMode?: string | null;
  /**
   * 이번 발동의 포지션 축소·종료가 **아직 끝나지 않았는가.**
   *
   * `effectiveActionMode`만으로는 부족하다 — AB·ABC에는 D가 없어
   * 잔여 판정이 포지션을 세지 않는다. 기록이 없으면(undefined) 읽는
   * 쪽이 '모름'으로 보고 잠금을 풀지 않는다.
   */
  targetedPending?: boolean | null;
}

export interface KillSwitchState extends KillSwitchConfig {
  active: boolean;
  triggeredAt: number | null;
  triggerReason: string | null;
  dailyStartEquity: number | null;   dailyStartAt: number | null;
  weeklyStartEquity: number | null;  weeklyStartAt: number | null;
  monthlyStartEquity: number | null; monthlyStartAt: number | null;
  noTable?: boolean;
}

export const DEFAULT_KILL: KillSwitchConfig = {
  enabled: true,
  dailyLimitPct: 5,
  weeklyLimitPct: 10,
  monthlyLimitPct: 20,
  absLimitUsdt: 0,
  actionMode: 'BC',
};

export interface KillSwitchStatus {
  config: KillSwitchConfig;
  active: boolean;
  level: 'ok' | 'warning' | 'active';
  triggeredAt: number | null;
  triggerReason: string | null;
  equity: number;
  daily:   { startEquity: number; drawdownPct: number; remainingPct: number };
  weekly:  { startEquity: number; drawdownPct: number; remainingPct: number };
  monthly: { startEquity: number; drawdownPct: number; remainingPct: number };
  absLoss: number;
  noTable?: boolean;
}

// USDT 기준 equity = wallet balance + unrealized PnL
export function computeUsdtEquity(balances: Array<{ asset: string; balance: number; unrealizedPnl: number }>): number {
  const u = balances.find(b => b.asset === 'USDT');
  if (u) return (u.balance || 0) + (u.unrealizedPnl || 0);
  // USDT 없으면 전체 합산 (근사)
  return balances.reduce((s, b) => s + (b.balance || 0) + (b.unrealizedPnl || 0), 0);
}

const DAY = 86400000;
function utcDayIdx(ts: number) { return Math.floor(ts / DAY); }
function utcMonthKey(ts: number) { const d = new Date(ts); return d.getUTCFullYear() * 12 + d.getUTCMonth(); }

// 기간 경계 넘었으면 스냅샷 롤오버 (새 baseline = 현재 equity)
export function rolloverSnapshots(state: KillSwitchState, equity: number, now: number): KillSwitchState {
  const s = { ...state };
  if (s.dailyStartAt == null || utcDayIdx(s.dailyStartAt) !== utcDayIdx(now)) { s.dailyStartEquity = equity; s.dailyStartAt = now; }
  if (s.weeklyStartAt == null || (now - s.weeklyStartAt) >= 7 * DAY) { s.weeklyStartEquity = equity; s.weeklyStartAt = now; }
  if (s.monthlyStartAt == null || utcMonthKey(s.monthlyStartAt) !== utcMonthKey(now)) { s.monthlyStartEquity = equity; s.monthlyStartAt = now; }
  return s;
}

function dd(start: number | null, equity: number): number {
  if (!start || start <= 0) return 0;
  return ((equity - start) / start) * 100;
}

// 평가: 롤오버 + drawdown 계산 + active 판정
export function evaluate(state: KillSwitchState, equity: number, now: number): { state: KillSwitchState; status: KillSwitchStatus } {
  const rolled = rolloverSnapshots(state, equity, now);
  const dailyDD = dd(rolled.dailyStartEquity, equity);
  const weeklyDD = dd(rolled.weeklyStartEquity, equity);
  const monthlyDD = dd(rolled.monthlyStartEquity, equity);
  const absLoss = (rolled.dailyStartEquity || equity) - equity;  // 일일 시작 대비 손실액

  const reasons: string[] = [];
  if (rolled.enabled) {
    if (dailyDD <= -rolled.dailyLimitPct)     reasons.push(`일일 손실 ${dailyDD.toFixed(2)}% (한도 -${rolled.dailyLimitPct}%)`);
    if (weeklyDD <= -rolled.weeklyLimitPct)   reasons.push(`주간 손실 ${weeklyDD.toFixed(2)}% (한도 -${rolled.weeklyLimitPct}%)`);
    if (monthlyDD <= -rolled.monthlyLimitPct) reasons.push(`월간 손실 ${monthlyDD.toFixed(2)}% (한도 -${rolled.monthlyLimitPct}%)`);
    if (rolled.absLimitUsdt > 0 && absLoss >= rolled.absLimitUsdt) reasons.push(`절대 손실 ${absLoss.toFixed(2)} USDT (한도 ${rolled.absLimitUsdt})`);
  }
  // 한 번 active면 reset 전까지 유지 (래칭)
  const active = rolled.active || reasons.length > 0;
  const out = { ...rolled, active } as KillSwitchState;
  if (reasons.length > 0 && !rolled.triggeredAt) { out.triggeredAt = now; out.triggerReason = reasons.join(' · '); }
  if (rolled.active && rolled.triggerReason) { out.triggerReason = rolled.triggerReason; out.triggeredAt = rolled.triggeredAt; }

  // 경고 레벨: 한도의 80% 도달
  const warn = rolled.enabled && !active && (
    dailyDD <= -rolled.dailyLimitPct * 0.8 ||
    weeklyDD <= -rolled.weeklyLimitPct * 0.8 ||
    monthlyDD <= -rolled.monthlyLimitPct * 0.8
  );

  const status: KillSwitchStatus = {
    config: { enabled: rolled.enabled, dailyLimitPct: rolled.dailyLimitPct, weeklyLimitPct: rolled.weeklyLimitPct, monthlyLimitPct: rolled.monthlyLimitPct, absLimitUsdt: rolled.absLimitUsdt, actionMode: rolled.actionMode },
    active,
    level: active ? 'active' : warn ? 'warning' : 'ok',
    triggeredAt: out.triggeredAt ?? null,
    triggerReason: out.triggerReason ?? null,
    equity,
    daily:   { startEquity: rolled.dailyStartEquity || equity,   drawdownPct: dailyDD,   remainingPct: Math.max(0, rolled.dailyLimitPct + dailyDD) },
    weekly:  { startEquity: rolled.weeklyStartEquity || equity,  drawdownPct: weeklyDD,  remainingPct: Math.max(0, rolled.weeklyLimitPct + weeklyDD) },
    monthly: { startEquity: rolled.monthlyStartEquity || equity, drawdownPct: monthlyDD, remainingPct: Math.max(0, rolled.monthlyLimitPct + monthlyDD) },
    absLoss,
    noTable: state.noTable,
  };
  return { state: out, status };
}

// ── Supabase 영속 ──────────────────────────────────────────────
function rowToState(row: any): KillSwitchState {
  return {
    enabled: row.enabled !== false,
    dailyLimitPct: Number(row.daily_limit_pct ?? DEFAULT_KILL.dailyLimitPct),
    weeklyLimitPct: Number(row.weekly_limit_pct ?? DEFAULT_KILL.weeklyLimitPct),
    monthlyLimitPct: Number(row.monthly_limit_pct ?? DEFAULT_KILL.monthlyLimitPct),
    absLimitUsdt: Number(row.abs_limit_usdt ?? 0),
    actionMode: row.action_mode ?? DEFAULT_KILL.actionMode,
    effectiveActionMode: row.effective_action_mode ?? null,
    targetedPending: row.targeted_pending ?? null,
    active: !!row.active,
    triggeredAt: row.triggered_at ? new Date(row.triggered_at).getTime() : null,
    triggerReason: row.trigger_reason ?? null,
    dailyStartEquity: row.daily_start_equity != null ? Number(row.daily_start_equity) : null,
    dailyStartAt: row.daily_start_at ? new Date(row.daily_start_at).getTime() : null,
    weeklyStartEquity: row.weekly_start_equity != null ? Number(row.weekly_start_equity) : null,
    weeklyStartAt: row.weekly_start_at ? new Date(row.weekly_start_at).getTime() : null,
    monthlyStartEquity: row.monthly_start_equity != null ? Number(row.monthly_start_equity) : null,
    monthlyStartAt: row.monthly_start_at ? new Date(row.monthly_start_at).getTime() : null,
  };
}

function stateToRow(userId: string, connectionId: string, s: KillSwitchState) {
  return {
    user_id: userId, connection_id: connectionId,
    enabled: s.enabled,
    daily_limit_pct: s.dailyLimitPct, weekly_limit_pct: s.weeklyLimitPct, monthly_limit_pct: s.monthlyLimitPct,
    abs_limit_usdt: s.absLimitUsdt, action_mode: s.actionMode,
    effective_action_mode: s.effectiveActionMode ?? null,
    targeted_pending: s.targetedPending ?? null,
    active: s.active,
    triggered_at: s.triggeredAt ? new Date(s.triggeredAt).toISOString() : null,
    trigger_reason: s.triggerReason,
    daily_start_equity: s.dailyStartEquity, daily_start_at: s.dailyStartAt ? new Date(s.dailyStartAt).toISOString() : null,
    weekly_start_equity: s.weeklyStartEquity, weekly_start_at: s.weeklyStartAt ? new Date(s.weeklyStartAt).toISOString() : null,
    monthly_start_equity: s.monthlyStartEquity, monthly_start_at: s.monthlyStartAt ? new Date(s.monthlyStartAt).toISOString() : null,
    updated_at: new Date().toISOString(),
  };
}

export async function loadKillSwitch(sb: any, userId: string, connectionId: string): Promise<KillSwitchState> {
  try {
    const { data, error } = await sb.from('kill_switch_state').select('*').eq('user_id', userId).eq('connection_id', connectionId).maybeSingle();
    if (error) return { ...DEFAULT_KILL, active: false, triggeredAt: null, triggerReason: null, dailyStartEquity: null, dailyStartAt: null, weeklyStartEquity: null, weeklyStartAt: null, monthlyStartEquity: null, monthlyStartAt: null, noTable: true } as KillSwitchState;
    if (!data) return { ...DEFAULT_KILL, active: false, triggeredAt: null, triggerReason: null, dailyStartEquity: null, dailyStartAt: null, weeklyStartEquity: null, weeklyStartAt: null, monthlyStartEquity: null, monthlyStartAt: null } as KillSwitchState;
    return rowToState(data);
  } catch {
    return { ...DEFAULT_KILL, active: false, triggeredAt: null, triggerReason: null, dailyStartEquity: null, dailyStartAt: null, weeklyStartEquity: null, weeklyStartAt: null, monthlyStartEquity: null, monthlyStartAt: null, noTable: true } as KillSwitchState;
  }
}

export async function saveKillSwitch(sb: any, userId: string, connectionId: string, s: KillSwitchState): Promise<boolean> {
  const row: any = stateToRow(userId, connectionId, s);
  try {
    const { error } = await sb.from('kill_switch_state').upsert(row, { onConflict: 'user_id,connection_id' });
    if (!error) return true;
    // ── 067이 아직인 배포 ──
    //
    // 칸이 없다고 통째로 실패하면 **발동 사실 자체가 저장되지 않는다.**
    // 그건 이 칸이 없는 것보다 훨씬 나쁘다. 그래서 그 값만 빼고 다시 쓴다.
    //
    // 빠진 상태로 저장되면 읽는 쪽은 `effectiveModeOf`에서
    // ASSUMED_STRICT가 되어 **가장 강한 쪽으로** 판단한다 — 모르는 것을
    // 느슨하게 읽지 않는다.
    if (/column|schema cache/i.test(String(error.message))) {
      const { effective_action_mode, targeted_pending, ...rest } = row;
      const retry = await sb.from('kill_switch_state').upsert(rest, { onConflict: 'user_id,connection_id' });
      return !retry.error;
    }
    return false;
  } catch { return false; }
}

/**
 * 감사 기록에 쓸 숫자. **모르는 것은 `null` 이다.**
 *
 * `kill_switch_log.equity` · `drawdown_pct` 는 `001_kill_switch_bootstrap.sql`
 * 에서 `numeric`(**nullable**)이다 — DB 는 처음부터 "모름"을 담을 수 있었고,
 * 거부하고 있던 것은 코드뿐이다.
 *
 * 2026-12-04 실측(기준 main `e75974e0`, 가짜 `sb` 로 insert 본문을 받음):
 *
 *     모름(수동 발동이 넘기는 값)  → equity=0  drawdown_pct=0
 *     진짜 0 (계좌가 비었다)       → equity=0  drawdown_pct=0   ← 구별 불가
 *     '12345' (문자열)            → "12345" 를 numeric 칸에 적는다
 *     NaN · ±Infinity             → null (JSON 직렬화가 우연히 맞춘 것)
 *
 * 즉 **"자산을 못 읽었다"와 "자산이 0이다"가 같은 행으로 남았다.**
 * 급할 때 누른 킬이 남기는 유일한 기록이 그것이다.
 */
const auditNum = (v: unknown): number | null =>
  (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * 킬 사건을 장부에 남긴다.
 *
 * **기록은 절대 거르지 않는다.** 모르는 칸이 있어도 사건은 남겨야 한다 —
 * 발동 판단(fail-closed)과 감사 기록(반드시 남김)은 다른 층위다. 모르는
 * 칸만 `null` 로 적고, 사건 자체는 그대로 쓴다.
 */
export async function logKillEvent(sb: any, userId: string, connectionId: string, ev: { reason: string; equity: number | null; drawdownPct: number | null; action: string; mode: string }) {
  try {
    await sb.from('kill_switch_log').insert({
      user_id: userId, connection_id: connectionId,
      at: new Date().toISOString(),
      reason: ev.reason,
      equity: auditNum(ev.equity), drawdown_pct: auditNum(ev.drawdownPct),
      action: ev.action, mode: ev.mode,
    });
  } catch { /* 로그 테이블 없어도 무시 */ }
}

// webhook용 빠른 확인 (connectionId만으로, active 여부) — 테이블 없거나 미설정이면 fail-open(false)
/**
 * 킬 스위치가 켜져 있는가.
 *
 * **읽기 실패를 '꺼져 있음'으로 치지 않는다.**
 *
 * 예전에는 `catch { return { active: false } }`였다. DB가 한 번 흔들리면
 * 킬 스위치가 조용히 없어지고, 화면에는 여전히 '발동 중'이라고 떠 있는
 * 채로 주문이 나간다. **막으라고 만든 장치가 못 읽는 순간 사라지는 것이
 * 가장 나쁘다** — 계좌를 지키라고 켠 것인데 정작 지켜야 할 때 없다.
 *
 * 그래서 세 번째 사실을 돌려준다:
 *
 *   active === true    켜져 있다. 막아라
 *   active === false + readOk === true    꺼져 있다. 통과
 *   readOk === false   **확인하지 못했다.** 이때 통과시킬지는 부르는
 *                      쪽이 정하되, 주문 경로에서는 막아야 한다 —
 *                      못 여는 것은 불편이고 못 닫는 것은 사고다
 *
 * 행이 없는 것(`!data`)은 실패가 아니다 — 킬 스위치를 한 번도 안 켠
 * 계좌다. 그건 정상적으로 꺼진 상태다.
 */
export async function isKillSwitchActive(
  sb: any, connectionId: string,
): Promise<{ active: boolean; reason: string | null; readOk: boolean }> {
  try {
    const { data, error } = await sb.from('kill_switch_state').select('active,trigger_reason').eq('connection_id', connectionId).limit(1).maybeSingle();
    if (error) return { active: false, reason: String(error.message || error), readOk: false };
    if (!data) return { active: false, reason: null, readOk: true };
    return { active: !!data.active, reason: data.trigger_reason ?? null, readOk: true };
  } catch (e: any) {
    return { active: false, reason: String(e?.message || e), readOk: false };
  }
}

/**
 * 주문을 내도 되는가 — 킬 스위치 관점에서.
 *
 * **`isKillSwitchActive`를 직접 부르지 말고 이걸 부른다.** 직접 부르면
 * `if (ks.active)` 한 줄로 끝내게 되고, 그러면 `readOk === false`가
 * 통과로 새어 나간다. 그 실수를 한 곳에서만 막는다.
 */
export async function killSwitchGate(
  sb: any, connectionId: string,
): Promise<{ allowed: boolean; status: number; error: string; message: string }> {
  const ks = await isKillSwitchActive(sb, connectionId);

  if (!ks.readOk) {
    return { allowed: false, status: 503, error: 'kill_switch_unknown',
      message: '킬스위치 상태를 확인하지 못해 주문을 막았습니다 —'
        + ' 확인하지 못한 것은 꺼진 것이 아닙니다'
        + (ks.reason ? ` (${ks.reason})` : '') };
  }
  if (ks.active) {
    return { allowed: false, status: 423, error: 'kill_switch_active',
      message: `🛑 킬스위치 발동 중 (${ks.reason || '계좌 보호'})` };
  }
  return { allowed: true, status: 200, error: '', message: '' };
}

// ── 분산 lock (Vercel ↔ Worker 동시 Close All 방지) ─────────────
// lease 방식: expires_at 지나면 탈취 가능. .select()로 실제 갱신 행 수 확인해 race 차단.
export async function acquireLock(sb: any, name: string, holder: string, ttlSec = 60): Promise<boolean> {
  const now = Date.now();
  const expires = new Date(now + ttlSec * 1000).toISOString();
  try {
    const { data: cur } = await sb.from('worker_lock').select('*').eq('name', name).maybeSingle();
    if (!cur) {
      const { error } = await sb.from('worker_lock').insert({ name, holder, expires_at: expires, acquired_at: new Date(now).toISOString() });
      return !error;   // 동시 insert면 PK 충돌로 한쪽만 성공
    }
    const expired = new Date(cur.expires_at).getTime() < now;
    if (cur.holder === holder || expired) {
      // 직전 expires_at과 일치할 때만 갱신(낙관적 락) → 동시 탈취 차단
      const { data: upd } = await sb.from('worker_lock')
        .update({ holder, expires_at: expires, acquired_at: new Date(now).toISOString() })
        .eq('name', name).eq('expires_at', cur.expires_at).select();
      return Array.isArray(upd) && upd.length > 0;
    }
    return false;  // 타인이 유효하게 보유 중
  } catch { return false; }
}

export async function releaseLock(sb: any, name: string, holder: string): Promise<void> {
  try { await sb.from('worker_lock').update({ holder: null, expires_at: new Date(0).toISOString() }).eq('name', name).eq('holder', holder); } catch {}
}

// ══════════════════════════════════════════════════════════════
// ★ 발동 시 C/D 자동 실행 — **순서가 뒤집혔다**
// ══════════════════════════════════════════════════════════════
//
// 예전 순서: Cancel All (계좌 전체) → Close All (계좌 전체)
//
// 두 가지가 틀려 있었다.
//
//   ① **포지션 모드를 묻지 않았다.** 종료 주문은 단방향 전용 조합으로
//      나가고, 양방향 계좌에 그걸 보내면 **반대 방향 신규 진입**이 될 수
//      있다. 판정 정본(`closeModeVerdict`)은 이미 있었는데 이 경로만
//      그 관문 밖이었다.
//
//   ② **보호주문을 먼저 지웠다.** 그래서 ①을 고치면 더 나쁜 상태가
//      만들어진다 — 보호주문은 지워졌는데 포지션은 열린 채 남는다.
//
// 그래서 순서를 바꾼다:
//
//     모드 확인 → 대상·주문 식별 → (닫을 수 있을 때만) 대상 주문 취소
//     → 축소 전용 종료 → 잔여 확인 → **보호 상태 판정**
//
// 판정은 `killClosePlan`, 순서는 `killCloseRun`에 있다. 이 파일은 거래소
// 호출을 그 둘에 **주입**한다 — 판정을 여기 다시 적지 않는다.
//
// ★ 계좌 전체 Cancel All은 **이 경로에서 제거했다.** 같은 계좌의 다른
//   전략이 걸어 둔 손절까지 지우기 때문이다. 취소 범위는 "닫을 대상
//   심볼의, 번호를 읽은 주문"이고, 닫지 않는 단계(`C`만)에서는 "열린
//   포지션이 없는 심볼의 대기 주문"뿐이다.
export interface KillExecResult {
  cancel: { ran: boolean; success: boolean; count?: number; results?: any[] } | null;
  close:  { ran: boolean; success: boolean; remaining?: number; retries?: number } | null;
  /** 모드 관문·취소 범위·보호 상태. **없으면 예전 경로다** */
  safety?: {
    planCode: string;
    modeCode: string;
    mode: 'ONE_WAY' | 'HEDGE' | null;
    mayClose: boolean;
    mayCancel: boolean;
    cancelScope: number;
    retainedProtective: number;
    unidentifiedOrders: number;
    unusableTargets: number;
    ordersSent: number;
    protectionCode: string;
    unprotected: boolean;
    manualInterventionRequired: boolean;
    reason: string;
  } | null;
}
export async function executeKillActions(
  sb: any, userId: string, connectionId: string,
  opts: { key: string; secret: string; testnet: boolean; actionMode: string;
          /** 어느 거래소인가. 안 주면 바이낸스 — 예전 호출부와 동작이 같다 */
          exchange?: 'binance' | 'gate';
          /**
           * 쓰기 직전 울타리 재검증. **안 주면 확인하지 않는다**(예전 동작).
           *
           * 긴급 종료와 청산 감시가 같은 포지션을 동시에 닫지 못하게 하는
           * 장치다. 못 읽으면 호출부가 거짓으로 떨어뜨려 넘긴다.
           */
          stillMine?: () => Promise<boolean> },
): Promise<KillExecResult> {
  // **거래소를 가리지 않는다.** 킬스위치는 "문을 잠그고 안에 있는 것을 꺼내는"
  // 동작이다. Gate에서 꺼내는 쪽이 안 돌면 잠그기만 하고 끝나는데, 급할 때
  // 누른 사람은 정리됐다고 믿고 손을 뗀다 — 이 앱에서 가장 위험한 실패다.
  // **거래소를 가리지 않는다.** 킬스위치는 "문을 잠그고 안에 있는 것을 꺼내는"
  // 동작이다. Gate에서 꺼내는 쪽이 안 돌면 잠그기만 하고 끝나는데, 급할 때
  // 누른 사람은 정리됐다고 믿고 손을 뗀다 — 이 앱에서 가장 위험한 실패다.
  const fa = await import('@/lib/exchanges/futuresAdapter');
  const ops = await import('@/lib/engine/venuePositionOps');
  const { planKillCancelOnly, countKillLeftover } = await import('./killClosePlan');
  const { runKillClose } = await import('./killCloseRun');
  const ex = opts.exchange ?? 'binance';
  const creds = { exchange: ex, apiKey: opts.key, apiSecret: opts.secret, testnet: opts.testnet };
  const mode = (opts.actionMode || '').toUpperCase();
  const doClose = mode.includes('D');
  const doCancel = mode.includes('C') || doClose;
  const modeLbl = opts.testnet ? 'TESTNET' : 'LIVE';
  const out: KillExecResult = { cancel: null, close: null, safety: null };

  const readPositions = async () => {
    try {
      const fx = await import('@/lib/exchanges/futuresExec');
      const r = await fx.futuresListPositions({
        exchange: ex as any, key: opts.key, secret: opts.secret, testnet: opts.testnet,
      } as any);
      if (r?.ok !== true || !Array.isArray(r.positions)) return { ok: false, rows: null };
      // ★ `amount`는 **절댓값**이고 방향은 `side` 칸이다. 둘을 함께
      //   넘긴다 — 부호만 보면 SHORT가 전부 LONG으로 읽힌다.
      return { ok: true, rows: r.positions.map((p: any) => ({
        symbol: p?.symbol ?? null, amount: p?.amount ?? null,
        side: (p?.side === 'SHORT' ? 'SHORT'
          : p?.side === 'LONG' ? 'LONG' : null) as 'LONG' | 'SHORT' | null })) };
    } catch { return { ok: false, rows: null }; }
  };
  const readOpenOrders = async () => {
    const r = await fa.futuresOpenOrdersAll(ex as any, opts.key, opts.secret, opts.testnet);
    return r.ok === true && r.orders != null
      ? { ok: true, rows: r.orders }
      : { ok: false, rows: null };
  };

  /**
   * 취소 id를 **심볼별로** 묶는다. `cancelExact`가 심볼을 요구한다.
   *
   * 스냅숏에 없는 번호는 **버린다** — 어느 심볼의 것인지 모르는 번호를
   * 아무 심볼로 보내면 다른 자리를 건드린다.
   */
  const targetSymbolsOf = (
    ids: string[], snapshot: Array<{ id: string | null; symbol: string | null }>,
  ): Array<{ symbol: string; ids: string[] }> => {
    const bySymbol = new Map<string, string[]>();
    for (const id of ids) {
      const hit = snapshot.find(o => String(o?.id ?? '') === id);
      const sym = String(hit?.symbol ?? '').trim().toUpperCase();
      if (!sym) continue;
      bySymbol.set(sym, [...(bySymbol.get(sym) ?? []), id]);
    }
    return [...bySymbol].map(([symbol, list]) => ({ symbol, ids: list }));
  };
  let ordersSnapshot: Array<{ id: string | null; symbol: string | null }> = [];

  /**
   * **이 번호들만** 심볼별로 취소하고, 재조회로 **사라진 것만** 센다.
   *
   * 예전에는 `cancelExact`의 `leftover == null`(못 읽음)만 실패로 봤다.
   * 재조회는 됐는데 **번호가 아직 남아 있는** 경우가 성공으로 세어져
   * `cancel.success: true` → "미체결 취소 완료"로 보고됐다. 판정은 정본
   * `cancelLedger`에 맡긴다 — `CANCEL_CONFIRMED`만 완료다.
   *
   * C 단계와 D 단계가 **같은 함수**를 쓴다. 같은 판단이 두 곳에 있으면
   * 언젠가 한쪽만 고쳐진다.
   */
  const cancelVerified = async (ids: string[]): Promise<{ ok: boolean; cancelled: number }> => {
    const { cancelLedger, orderIdOf } = await import('@/lib/engine/protectionLedger');
    let okAll = true;
    let done = 0;
    for (const t of targetSymbolsOf(ids, ordersSnapshot)) {
      // This snapshot comes from futuresOpenOrdersAll: Gate regular orders,
      // not price_orders. Cancel and re-read that same namespace and symbol.
      const cancelNormalGate = async () => {
        const attempts = t.ids.map(id => ({ id, requested: false, httpOk: false,
          response: null as string | null, tries: 0 }));
        let leftover: any[] | null = null;
        let pending = [...t.ids];
        for (let round = 0; round < 3 && pending.length > 0; round++) {
          for (const id of pending) {
            const a = attempts.find(v => v.id === id)!;
            a.requested = true; a.tries++;
            try {
              const reply = await fa.futuresCancelOrder(ex as any, opts.key, opts.secret, opts.testnet,
                { symbol: t.symbol, orderId: id, bucket: 'normal', strictBucket: true });
              a.httpOk = reply.success === true;
              a.response = a.httpOk ? '일반 주문 취소 접수' : '일반 주문 취소 요청 미확인';
            } catch { a.httpOk = false; a.response = '일반 주문 취소 요청 미확인'; }
          }
          leftover = null;
          const fresh = await readOpenOrders().catch(() => null);
          if (fresh?.ok !== true || !Array.isArray(fresh.rows)
            || fresh.rows.some(o => !orderIdOf(o) || !String(o?.symbol ?? '').trim())) break;
          leftover = fresh.rows.filter(o => String(o.symbol).trim().toUpperCase() === t.symbol);
          pending = cancelLedger({ ids: t.ids, attempts, leftover }).stillPresent;
        }
        return { attempts, leftover };
      };
      const r = await (ex === 'gate' ? cancelNormalGate()
        : ops.cancelExact(creds as any, t.symbol, t.ids)).catch(() => null);
      if (r == null || r.leftover == null) { okAll = false; continue; }
      const led = cancelLedger({ ids: t.ids, attempts: r.attempts, leftover: r.leftover });
      const confirmed = led.entries.filter(e => e.state === 'CANCEL_CONFIRMED').length;
      // 정밀도를 잃은 번호 등으로 장부가 번호를 덜 셌다면 그것도 확인이 아니다.
      if (!led.ok || confirmed !== t.ids.length) okAll = false;
      done += confirmed;
    }
    return { ok: okAll && done === ids.length, cancelled: done };
  };

  // ── ③ 닫는 단계(`D`) — 모드 관문을 지나는 하나의 순서 ──
  if (doClose) {
    const run = await runKillClose(
      { connectionId, exchange: ex as any, actionMode: mode },
      {
        readMode: () => ops.accountCloseModeGate(creds as any),
        readPositions,
        readOpenOrders: async () => {
          const r = await readOpenOrders();
          ordersSnapshot = r.ok === true ? (r.rows ?? []) : [];
          return r;
        },
        cancelOrders: async (ids) => {
          // **이 번호들만.** 계좌 전체 취소를 쓰지 않는다.
          return cancelVerified(ids);
        },
        closeOne: async (t, clientOrderId) => {
          // ★ **정본 경로를 쓴다.** `prepareSymbolClose`가 모드 관문·방향
          //   검증·현재 노출 기준 수량·멱등 키를 전부 들고 있다.
          const prep = await ops.prepareSymbolClose(
            creds as any, t.symbol, t.side, () => clientOrderId);
          if (prep.code === 'ALREADY_FLAT') {
            return { ok: true, ambiguous: false, error: null };
          }
          if (prep.code !== 'READY' || prep.prepared == null) {
            return { ok: false, ambiguous: false, error: prep.message };
          }
          const r = await ops.sendSymbolClose(creds as any, prep.prepared);
          return { ok: r.ok === true, ambiguous: r.ambiguous === true,
            error: r.error ?? null };
        },
        findByClientId: async (symbol, clientOrderId) => {
          const r = await fa.futuresFindByClientId(
            ex as any, opts.key, opts.secret, opts.testnet, symbol, clientOrderId);
          return { ok: r.ok === true, found: r.found === true };
        },
        readLeftover: async () => {
          const p = await readPositions();
          if (p.ok !== true) return { ok: false, positions: null };
          // 수량을 못 읽은 줄도 잔여다 — 계획과 같은 판정을 쓴다.
          return { ok: true, positions: countKillLeftover(p.rows) };
        },
        stillMine: opts.stillMine,
      },
    );

    out.cancel = run.cancelAttempted
      ? { ran: true, success: run.cancelOk === true,
          count: run.cancelledCount ?? undefined, results: [] }
      : { ran: false, success: false, count: 0, results: [] };
    out.close = { ran: run.ordersSent > 0, success: run.code === 'CLOSED_VERIFIED',
      remaining: run.leftoverPositions ?? undefined, retries: undefined };
    out.safety = {
      planCode: run.plan.code,
      modeCode: run.plan.code.startsWith('BLOCKED_') ? run.plan.code : 'ONE_WAY',
      mode: null,
      mayClose: run.plan.mayClose,
      mayCancel: run.plan.mayCancel,
      cancelScope: run.plan.cancelIds.length,
      retainedProtective: 0,
      unidentifiedOrders: run.plan.unidentifiedOrders,
      unusableTargets: run.plan.unusableTargets,
      ordersSent: run.ordersSent,
      protectionCode: run.protection.code,
      unprotected: run.protection.unprotected,
      manualInterventionRequired: run.protection.manualInterventionRequired
        || run.plan.manualInterventionRequired,
      reason: run.reason,
    };
    await logKillEvent(sb, userId, connectionId, {
      reason: run.code === 'CLOSED_VERIFIED'
        ? '전체 포지션 종료 성공 (모드 확인 · 대상 주문만 취소)'
        : `${run.code} — ${run.reason}`,
      // **이 함수는 자산을 읽지 않는다.** 닫고 취소하는 일만 한다 —
      // 그래서 `0`이 아니라 `null`(모름)이 사실이다. `0`을 적으면
      // "계좌가 비었다"로 읽힌다.
      equity: null, drawdownPct: null, action: 'CLOSE_ALL', mode: modeLbl });
    return out;
  }

  // ── ④ 닫지 않는 단계(`C`만) — **보호주문을 벗기지 않는다** ──
  //
  //   포지션을 닫지 않으면서 그 포지션의 손절을 지우면, 닫지도 않고
  //   보호만 벗긴 상태가 된다(P1이 금지). 그래서 취소 범위는 **열린
  //   포지션이 없는 심볼의 대기 주문**뿐이다 — 새 노출을 막는 일만 한다.
  if (doCancel) {
    const [pos, ord] = await Promise.all([readPositions(), readOpenOrders()]);
    const plan = planKillCancelOnly({ positions: pos, openOrders: ord });
    ordersSnapshot = ord.ok === true ? (ord.rows ?? []) : [];
    let ok = plan.cancelIds.length === 0;
    let confirmed = 0;
    if (plan.cancelIds.length > 0) {
      const r = await cancelVerified(plan.cancelIds);
      ok = r.ok;
      confirmed = r.cancelled;
    }
    // `count`는 **재조회로 사라진 것이 확인된** 건수다. 요청한 건수가 아니다.
    out.cancel = { ran: plan.cancelIds.length > 0, success: ok,
      count: confirmed, results: [] };
    out.safety = {
      planCode: plan.code, modeCode: 'NOT_REQUIRED', mode: null,
      mayClose: false, mayCancel: plan.cancelIds.length > 0,
      cancelScope: plan.cancelIds.length,
      retainedProtective: plan.retainedProtective,
      unidentifiedOrders: plan.unidentifiedOrders,
      unusableTargets: 0, ordersSent: 0,
      protectionCode: 'PROTECTION_INTACT', unprotected: false,
      manualInterventionRequired: plan.code.startsWith('BLOCKED_'),
      reason: plan.reason,
    };
    await logKillEvent(sb, userId, connectionId, {
      reason: `${plan.code} — ${plan.reason}`,
      // `D` 분기와 같다 — 이 단계도 자산을 읽지 않는다. `0`은 "계좌가
      // 비었다"이고, 사실은 `null`(모름)이다.
      equity: null, drawdownPct: null, action: 'CANCEL_ALL', mode: modeLbl });
  }

  return out;
}

// ── Reconciliation: 발동 후 실제 거래소에 잔여가 있는지 재확인 ─────────
export async function reconcile(
  sb: any, userId: string, connectionId: string,
  opts: {
    key: string; secret: string; testnet: boolean; expectClosed: boolean;
    /**
     * 어느 거래소인가. **안 주면 바이낸스** — 예전 호출부와 동작이 같다.
     *
     * 예전에는 이 칸이 아예 없었고 바이낸스 `countOpen`을 직접 불렀다.
     * 실행(`executeKillActions`)은 Gate를 받는데 **마지막 확인만 바이낸스**라,
     * Gate 연결에서는 잔여 확인이 인증 오류로 끝나고 그 실패가 조용히
     * 넘어갔다. 문을 잠그고 안을 안 들여다본 것이다.
     */
    exchange?: 'binance' | 'gate';
  },
): Promise<{ positions: number | null; orders: number | null; clean: boolean; error: string | null }> {
  const { futuresCountOpen } = await import('@/lib/exchanges/futuresExec');
  const c = await futuresCountOpen({
    exchange: opts.exchange ?? 'binance',
    key: opts.key, secret: opts.secret, testnet: opts.testnet,
  } as any);

  // 판정은 killSwitchTruth가 한다 — **null을 0으로 읽지 않는 규칙**이
  // 여기와 라우트 두 곳에 있으면 언젠가 한쪽만 고쳐진다.
  const { leftoverVerdict } = await import('./killSwitchTruth');
  const v = leftoverVerdict({
    leftover: { positions: c.positions, orders: c.orders, error: c.error },
    expectedClosed: opts.expectClosed,
  });
  const clean = v.code === 'CLEAR';

  if (!clean) {
    await logKillEvent(sb, userId, connectionId, {
      reason: `재확인: ${v.reason}`,
      equity: 0, drawdownPct: 0, action: 'RECONCILE_WARN',
      mode: opts.testnet ? 'TESTNET' : 'LIVE',
    });
  }
  return { positions: c.positions, orders: c.orders, clean, error: c.error };
}
