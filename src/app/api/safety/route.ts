// /api/safety — Safety layer: audit, kill switch, pre-order, health
import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import {
  validatePreOrder, logAudit, getAuditLog,
  activateKillSwitch, deactivateKillSwitch, getKillSwitchState,
  recordLoss, recordTradeResult,
  getDailyLoss, getConsecutiveLoss, setCooldown,
  sendNotificationWithFallback,
} from '@/lib/safety';
import type { PreOrderInput } from '@/lib/safety/types';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

// ── Simple admin check (add proper auth in production) ────────
// 하드코딩 폴백을 두지 않는다. 예전에는 'traigo-admin-dev'가 기본값이었는데,
// 그 문자열은 소스에 공개돼 있으므로 ADMIN_SECRET을 설정하지 않은 배포에서는
// 누구나 관리자 동작을 호출할 수 있었다. 미설정이면 관리자 기능을 잠근다.
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';

function isAdmin(req: NextRequest): boolean {
  // 시크릿 미설정이면 무조건 거부한다. 단순 === 비교로 두면 빈 문자열끼리
  // 일치해, 헤더를 빈 값으로 보내는 것만으로 관리자가 되는 구멍이 생긴다.
  if (!ADMIN_SECRET) return false;
  const provided = req.headers.get('x-admin-secret');
  if (!provided) return false;

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(ADMIN_SECRET, 'utf8');
  if (a.length !== b.length) return false;
  try { return timingSafeEqual(a, b); } catch { return false; }
}
function userId(req: NextRequest): string {
  return req.headers.get('x-user-id') || 'anon';
}

// ─────────────────────────────────────────────────────────────
// GET — read-only queries
// ─────────────────────────────────────────────────────────────
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const action = searchParams.get('action') || 'status';
  const uid    = userId(req);

  // ── Kill switch status ────────────────────────────────────
  if (action === 'status') {
    const ks = getKillSwitchState();
    return NextResponse.json({
      killSwitch:       ks,
      dailyLossKRW:     getDailyLoss(uid),
      consecutiveLoss:  getConsecutiveLoss(uid),
      timestamp:        new Date().toISOString(),
    }, { headers: { 'Cache-Control': 'no-store' } });
  }

  // ── Audit log ─────────────────────────────────────────────
  if (action === 'audit') {
    // **개수를 못 읽으면 「0건」으로 적지 않는다.**
    //
    // `Math.min(100, parseInt('abc'))` 는 **NaN** 이고, `getAuditLog` 의
    // `filtered.slice(0, NaN)` 은 **빈 배열**이다. 기준 SHA `ee08802a` 코드에
    // 직접 돌려 본 값 (저장된 감사 사건 3건):
    //
    //     ?limit=20    -> limit 20   count 3
    //     ?limit=abc   -> limit NaN  count 0   ← 사건이 있는데 「0건」
    //     ?limit=true  -> 같다
    //     ?limit=      -> 같다 ('' 은 falsy 라 '50' 으로 가지만 trim 뒤 빈 값도 같은 자리)
    //     ?limit=-5    -> limit -5   count 0   ← 같다
    //     ?limit=0x10  -> limit 16   (16진수를 읽는다)
    //     ?limit=1e1   -> limit 1    ('e' 앞에서 끊는다)
    //
    // 감사 로그에 「0건」은 **「사건이 없었다」로 읽힌다.** 확인하지 못한 것은
    // 통과가 아니다 (`CLAUDE.md`). 읽기는 이 파일의 POST 가 쓰는 것과 같은
    // 정본(`positionAmountOrNull`)을 쓴다.
    const rawLimit = searchParams.get('limit');
    let limit = 50;
    if (rawLimit != null && rawLimit.trim() !== '') {
      const n = positionAmountOrNull(rawLimit);
      if (n == null || !Number.isInteger(n) || n < 1 || n > 100) {
        return NextResponse.json({
          error: n == null ? 'limit_unreadable' : 'limit_out_of_range',
          message: n == null
            ? `조회 개수를 수로 읽지 못했습니다 (limit=${rawLimit.slice(0, 20)}) `
              + '— 감사 로그를 읽지 않았습니다'
            : `조회 개수가 범위를 벗어났습니다 (limit=${n}, 가능 1~100) `
              + '— 감사 로그를 읽지 않았습니다',
        }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
      }
      limit = n;
    }
    const target = isAdmin(req) ? (searchParams.get('userId') || uid) : uid;
    const events = getAuditLog(target, limit);
    return NextResponse.json({ events, count: events.length });
  }

  // ── API key health — **지웠다** ─────────────────────────
  //
  // `?action=health&apiKey=...&secret=...` 이었다. API 시크릿을 URL 쿼리로
  // 받는다는 뜻이고, 쿼리 문자열은 액세스 로그·프록시 로그·브라우저 기록에
  // 평문으로 남는다. 키가 새는 경로 중 가장 조용한 종류다.
  //
  // POST로 고치는 대신 지운다: 부르는 화면이 하나도 없었다. 안 쓰는 기능을
  // 안전하게 만드는 것보다 없애는 쪽이 확실하다. 연결 상태는
  // `/api/exchange` action=test가 이미 한다 — 거기서는 시크릿이 서버에
  // 저장돼 있어 네트워크로 오가지 않는다.

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}

// ─────────────────────────────────────────────────────────────
// POST — write actions
// ─────────────────────────────────────────────────────────────
export async function POST(req: NextRequest) {
  let body: any = {};
  try { body = await req.json(); } catch {}
  const { action } = body;
  const uid = userId(req);

  // ── Pre-order validation ──────────────────────────────────
  if (action === 'validate-order') {
    // 보낸 값이 수로 읽히지 않으면 **관문에 넘기지 않고 거절한다.**
    //
    // 예전에는 `parseFloat(body.leverage || '1')` 이었다. 그 한 줄이 세
    // 관문을 동시에 껐다. `parseFloat(true)` 는 NaN 이고 `validatePreOrder`
    // 의 검사는 모두 `if (값 > 한도)` 모양이라, NaN 이면 비교가 전부
    // false 가 되어 통과(`else`) 쪽으로 간다. 실제로 이 라우트를 돌려 잰
    // 값이다 (maxLeverage 10 · maxPositionSizeKRW 500만):
    //
    //   leverage: true  → allowed=true
    //                     "레버리지 NaNx"   pass
    //                     "포지션 크기 OK"  pass
    //                     "손절 조건 OK"    pass   ← 가장 비싼 줄
    //
    // 마지막 줄이 가장 비싸다. 손절가를 요구하는 관문이 `leverage >= 5`
    // 로 판단하므로, **배율을 못 읽으면 손절 없는 고배율 주문이
    // "손절 조건 OK"로 통과한다.** 감사 로그에도 NaN 은 `null` 로 적혀
    // 「안 보냈다」와 구분되지 않았다.
    //
    // 배열도 막는다. `parseFloat([50])` 은 `parseFloat("50")` 이라 **50**
    // 이고 `parseFloat("50abc")` 도 50 이다 — 보낸 적 없는 배율이 실제
    // 배율이 됐다. `stopLoss: [9000000]` 은 실제 손절가가 되어 배율 7x
    // 에서 「손절가 필수」 관문을 그냥 지났다.
    //
    // 읽히는 값은 **지금과 똑같이** 관문에 넘긴다. 보내지 않은 칸(falsy)
    // 의 기존 기본값도 그대로다 — 이 자리에서 유효한 주문을 더 막지
    // 않는다. 한도·정책은 `validatePreOrder` 한 곳에 그대로 둔다.
    const LABELS: Record<string, string> = {
      quantity: '수량', price: '가격', leverage: '배율',
      stopLoss: '손절가', takeProfit: '익절가',
    };
    const read = (key: string): number | null | undefined => {
      const raw = body[key];
      if (!raw) return undefined;            // falsy → 아래 기존 기본값
      return positionAmountOrNull(raw);      // 수가 아니면 null
    };
    const nums: Record<string, number | undefined> = {};
    for (const key of ['quantity', 'price', 'leverage', 'stopLoss', 'takeProfit']) {
      const n = read(key);
      if (n === null) {
        return NextResponse.json({
          error: `${key}_unreadable`,
          message: `${LABELS[key]}을(를) 수로 읽지 못해 안전 검사를 할 수 없습니다`,
        }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
      }
      nums[key] = n;
    }

    const input: PreOrderInput = {
      userId:      uid,
      connectionId:body.connectionId || '',
      exchange:    body.exchange || '',
      symbol:      body.symbol || '',
      side:        body.side || 'buy',
      quantity:    nums.quantity ?? 0,
      price:       nums.price ?? 0,
      leverage:    nums.leverage ?? 1,
      stopLoss:    nums.stopLoss,
      takeProfit:  nums.takeProfit,
      mode:        body.mode || 'paper',
      webhookId:   body.webhookId,
      strategyId:  body.strategyId,
    };

    const limits = body.limits || undefined;
    const result = await validatePreOrder(input, limits);

    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  // ── Record trade result (for consecutive loss tracking) ───
  if (action === 'record-result') {
    const { isWin, lossAmount } = body;
    // 승패를 모르면 기록하지 않는다. 문자열 "false"도 truthy라 연패를 지웠다.
    if (typeof isWin !== 'boolean') {
      return NextResponse.json({
        error: 'is_win_unreadable',
        message: '승패를 확인하지 못해 연속 손실과 손실 금액을 바꾸지 않았습니다',
      }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }

    // 손실 금액도 같은 정본으로 읽는다. 예전에는 `lossAmount > 0` 뒤에
    // `parseFloat(lossAmount)` 였다. `true > 0` 은 `1 > 0` 이라 **통과하고**
    // `parseFloat(true)` 는 NaN 이므로, 일일 손실 합계가 **NaN** 이 됐다.
    // 한 번 NaN 이 되면 `todayLoss >= maxDailyLoss` 가 영원히 false 라서
    // 한도 관문이 통과한다. 실행으로 잰 값:
    //
    //   정상 60만원 손실 → 한도 BLOCK "일일 손실 한도 초과: ₩600,000"
    //   lossAmount: true → 한도 pass  "일일 손실 한도 내 (NaN%)" · 경고 0
    //
    // `[50000]` 같은 배열도 `parseFloat("50000")` 이라 실제 손실로 적혔다.
    //
    // **쓰지 않는 칸으로 막지 않는다.** 이긴 회차(`isWin`)는 손실 금액을
    // 쓰지 않으므로, 그때 온 읽을 수 없는 값으로 승패 기록을 막지 않는다.
    const usesLoss = !isWin;
    const lossSent = usesLoss && lossAmount != null && lossAmount !== '';
    const loss = lossSent ? positionAmountOrNull(lossAmount) : null;
    if (lossSent && loss == null) {
      // 아무것도 적지 않고 거절한다 — 반만 적힌 장부를 만들지 않는다.
      return NextResponse.json({
        error: 'loss_amount_unreadable',
        message: '손실 금액을 수로 읽지 못해 일일 손실에 더하지 않았습니다',
      }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }

    recordTradeResult(uid, isWin);
    if (loss != null && loss > 0) recordLoss(uid, loss);
    logAudit({ userId: uid, action: 'TRADE_RESULT', resource: body.symbol || '?', detail: { isWin, lossAmount }, result: 'success' });
    return NextResponse.json({ ok: true });
  }

  // ── Kill switch (admin only) ──────────────────────────────
  //
  // **긴급 정지 기록은 살아남아야 한다.**
  //
  // `activateKillSwitch`/`deactivateKillSwitch`는 `logAudit`만 부른다. 그
  // 장부는 `src/lib/safety/index.ts`의 **모듈 수준 배열**이라 Vercel
  // 서버리스에서는 인스턴스마다 따로고 콜드 스타트마다 사라진다 —
  // `auditStore.ts`가 머리말에 적어 둔 그대로다:
  //
  //   "사고가 나서 원인을 찾을 때쯤이면 그 기록은 이미 없다."
  //
  // 그래서 `audit_events`를 읽는 **관리자 감사 화면은 긴급 정지를 한 번도
  // 보여 주지 못한다.** 형제 경로인 `/api/risk/kill-switch/trigger`는 같은
  // 일을 하면서 `recordAudit`으로 DB에도 남긴다 — 같은 판단이 두 곳에
  // 있는데 한쪽만 영구 기록을 했다 (`CLAUDE.md`의 고장 ②).
  //
  // `recordAudit`은 던지지 않고 기다리지도 않는다(fire-and-forget). 그리고
  // 메모리 장부에도 같이 남기므로, 화면이 방금 한 일을 바로 보여 주는
  // 경로는 그대로다 — 둘 중 하나를 고르는 것이 아니라 **둘 다 남긴다.**
  const persistAudit = async (auditAction: string, detail: Record<string, unknown>) => {
    try {
      const [{ getSupabaseAdmin }, { recordAudit }] = await Promise.all([
        import('@/lib/supabase/admin'),
        import('@/lib/safety/auditStore'),
      ]);
      recordAudit(getSupabaseAdmin(), {
        userId: uid, action: auditAction, resource: 'system', detail, result: 'success',
      });
    } catch {
      // 기록이 안 됐다고 긴급 정지 자체가 실패하면 안 된다. 삼킨다.
    }
  };

  if (action === 'kill-switch-on') {
    if (!isAdmin(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    const { reason } = body;
    if (!reason) return NextResponse.json({ error: 'reason required' }, { status: 400 });
    activateKillSwitch(reason, uid);
    await persistAudit('GLOBAL_KILL_SWITCH_ON', { reason: String(reason).slice(0, 300) });
    return NextResponse.json({ ok: true, state: getKillSwitchState() });
  }

  if (action === 'kill-switch-off') {
    if (!isAdmin(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    const prev = getKillSwitchState();
    deactivateKillSwitch(uid);
    await persistAudit('GLOBAL_KILL_SWITCH_OFF', { prevReason: prev?.reason ?? null });
    return NextResponse.json({ ok: true, state: getKillSwitchState() });
  }

  // ── Manual cooldown (user or admin) ──────────────────────
  if (action === 'set-cooldown') {
    // **쿨다운을 걸지 못했는데 「걸었다」고 적지 않는다.**
    //
    // 바로 위 `validate-order` 는 이미 정본으로 읽는데, 같은 파일의 이
    // 자리만 `parseInt(body.minutes || '60')` 로 남아 있었다 — 같은 판단이
    // 두 곳에 있으면 언젠가 한쪽만 고쳐진다 (`CLAUDE.md` 의 고장 ②).
    //
    // `setCooldown` 은 `Date.now() + minutes * 60_000` 을 넣고
    // `isInCooldown` 은 `until ? Date.now() < until : false` 로 읽는다.
    // **NaN 은 falsy 라 「쿨다운 없음」이 된다** — 즉 못 읽은 값은 관문을
    // 거는 게 아니라 **여는** 쪽으로 떨어진다. 음수도 과거 시각이라 같다.
    //
    // 기준 SHA `9ba32c72` 코드에 이 라우트를 직접 돌려 잰 값
    // (`scripts/test-cooldown-minutes-canon.mjs` 가 같은 표를 지킨다):
    //
    //     minutes        응답       HTTP  실제 쿨다운   남은 분
    //     30             30         200   걸림          30
    //     'abc'          null       200   **안 걸림**   NaN   ← ok:true 로 답했다
    //     true           null       200   **안 걸림**   NaN
    //     {}             null       200   **안 걸림**   NaN
    //     -5             -5         200   **안 걸림**   0
    //     '1e3'          1          200   걸림          1     ← 1000분 요청이 1분
    //     '0x10'         16         200   걸림          16    ← 16진수를 읽는다
    //     '30abc'        30         200   걸림          30
    //
    // NaN 은 JSON 에서 `null` 로 나간다. 즉 화면은 `{ok:true, minutes:null}`
    // 을 받고, 감사 로그에도 `result=success` 로 적혔다 — 쿨다운이 하나도
    // 걸리지 않은 회차가 전부 「성공」으로 남는다.
    //
    // falsy(0 · '' · null · 없음)는 **기존대로** 기본 60분이다. 지금 동작하는
    // 입력을 이 자리에서 더 막지 않는다.
    let minutes = 60;
    if (body.minutes) {
      const n = positionAmountOrNull(body.minutes);
      if (n == null || !Number.isInteger(n) || n < 1) {
        return NextResponse.json({
          error: n == null ? 'minutes_unreadable' : 'minutes_out_of_range',
          message: n == null
            ? '쿨다운 분을 수로 읽지 못했습니다 '
              + `(minutes=${String(body.minutes).slice(0, 20)}) — 쿨다운을 걸지 않았습니다`
            : `쿨다운 분이 범위를 벗어났습니다 (minutes=${n}, 1 이상의 정수) `
              + '— 쿨다운을 걸지 않았습니다',
        }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
      }
      // 상한은 그대로 24시간이다. **다만 깎은 값을 응답·감사 로그에 적는다**
      // — 예전에는 1440 을 걸어 놓고 보낸 값(예: 5000)을 그대로 돌려줬다.
      minutes = Math.min(n, 1440);
    }
    const target  = isAdmin(req) ? (body.userId || uid) : uid;
    setCooldown(target, minutes);
    logAudit({ userId: uid, action: 'MANUAL_COOLDOWN', resource: target, detail: { minutes }, result: 'success' });
    return NextResponse.json({ ok: true, minutes });
  }

  // ── Log audit event (client-side events) ─────────────────
  if (action === 'audit-log') {
    const event = logAudit({
      userId:   uid,
      action:   body.eventAction || 'CLIENT_EVENT',
      resource: body.resource || '',
      detail:   body.detail   || {},
      result:   body.result   || 'success',
    });
    return NextResponse.json({ ok: true, id: event.id });
  }

  // ── Notification with fallback ────────────────────────────
  if (action === 'notify') {
    const { title, message, severity, channels } = body;
    if (!title || !message) return NextResponse.json({ error: 'title, message required' }, { status: 400 });

    await sendNotificationWithFallback({
      userId: uid, title, message,
      severity: severity || 'info',
      channels: channels || ['app'],
    });

    // Telegram fallback
    const tgToken = process.env.TELEGRAM_BOT_TOKEN || '';
    const tgChat  = process.env.TELEGRAM_CHAT_ID || '';
    if (tgToken && tgChat && (channels?.includes('telegram') || severity === 'critical')) {
      try {
        await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: tgChat,
            text: `🔔 [TRAIGO ${severity?.toUpperCase()}]\n${title}\n\n${message}`,
            parse_mode: 'HTML',
          }),
          signal: AbortSignal.timeout(5000),
        });
      } catch (e) {
        console.error('[TRAIGO] Telegram notification failed:', e);
      }
    }

    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
