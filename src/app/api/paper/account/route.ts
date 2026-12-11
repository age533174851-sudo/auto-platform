// /api/paper/account — 가상 계좌 조회 + 충전/초기화
//
// GET  → 잔고·열린 포지션(현재가 기준 평가손익 포함)
// POST → { action: 'deposit', amount } | { action: 'reset' }
//
// 왜 충전이 있는가
// ────────────────
// 모의는 연습이다. 한 번 날려 먹으면 연습을 못 하게 되는 연습은 의미가
// 없다. 다만 **충전은 기록으로 남는다** — 얼마를 넣어가며 만든 수익률인지
// 모르면 그 성적표는 아무것도 말해주지 않는다. 그래서 초기자본을 같이
// 올리고, 수익률은 '넣은 돈 대비'로 계산되게 한다.
//
// 사용자 확인
// ───────────
// 예전 `/api/paper/positions`는 쿼리스트링의 userId를 그대로 믿었다.
// 남의 가상 계좌를 URL만 바꿔 들여다볼 수 있었다는 뜻이다. 여기서는
// 인증 헤더에서만 사용자를 얻는다.
import { NextRequest, NextResponse } from 'next/server';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** 한 번에 넣을 수 있는 금액 상한. 가상이라도 자릿수를 잘못 넣으면 장부가 무의미해진다 */
const MAX_DEPOSIT = 1_000_000;

async function uidOf(req: NextRequest) {
  return resolveUserId(
    req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
}

export async function GET(req: NextRequest) {
  const uid = await uidOf(req);
  if (!uid) return NextResponse.json({ ok: false, error: 'auth_required' }, { status: 401 });
  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ ok: false, error: 'supabase_not_configured' }, { status: 503 });

  // **읽기는 계좌를 만들지 않는다.**
  //
  // 예전에는 `getPaperAccount()`였다. 그 함수는 줄이 없으면 10,000
  // USDT짜리 계좌를 **만든다** — 화면을 여는 것만으로 시작된 계좌가
  // 생겼고, 그래서 "모의투자 시작하기"는 영영 뜰 수 없었다.
  //
  // 읽고 계산하는 일은 `readPaperEquity` 한 곳에 있다 — 이 라우트와
  // `/api/wallets/overview`, `/api/wallets/snapshot`이 같은 답을 낸다.
  const { readPaperEquity } = await import('@/lib/portfolio/paperRead');
  const pr = await readPaperEquity(sb, uid);

  // **못 읽은 것을 '계좌 없음'으로 적지 않는다.** 화면이 시작하기를
  // 그리고 사용자가 누르면 있던 장부가 초기화된다.
  if (!pr.ok) {
    return NextResponse.json({
      ok: false, error: 'paper_unreadable',
      message: `모의 계좌를 읽지 못했습니다 (${String(pr.error ?? '').slice(0, 160)}) — `
        + '계좌가 없다는 뜻이 아닙니다',
    }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }

  const positions = pr.positions;
  const eq = pr.equity;
  const acct: any = pr.account ?? {};
  const started = pr.code === 'READY';

  // **시작하지 않았으면 숫자를 만들지 않는다.** 0을 적으면 "다 잃었다"로
  // 읽히고, 자동 생성된 10,000을 적으면 고른 적 없는 종잣돈이 된다.
  //
  // **그리고 못 읽은 것도 숫자가 아니다.** 예전 두 줄은 바로 위에서 부른
  // 정본(`readPaperEquity`)의 답을 버리고 같은 원본 줄을
  // `Number(x) || 0`으로 **다시** 셌다. READY는 잔고만 읽히면 성립하므로
  // `initial_balance`가 null인 줄도 여기까지 온다 — 그러면 한 응답 본문이
  // 두 답을 싣는다(`equity.initialBalance: null` · `account.initialBalance: 0`).
  // 화면이 읽는 쪽은 `account`다. 이 저장소의 단골 고장 "경로가 둘인데
  // 한쪽만 고침"이 **한 파일 안에서** 일어난 자리다.
  const balance = eq.cash;
  const initial = eq.initialBalance;
  // 증거금은 열린 포지션이 물고 있다. 가용은 그만큼 뺀 값이다 —
  // 이걸 빼먹으면 같은 돈으로 몇 번이고 진입할 수 있게 된다.
  //
  // 계산은 `paperAvailable` 한 곳에 있다. 사이징 슬라이더가 쓰는 값이
  // 이것이고, `/api/paper/positions`도 같은 함수를 쓴다 — 두 라우트가
  // 다른 답을 주면 화면마다 다른 수량이 나온다.
  //
  // 예전 한 줄은 `Number(p.margin) || 0`이었다. 증거금을 못 읽으면 0으로
  // 세어 **가용 잔고가 실제보다 커졌다.**
  const { availableView } = await import('@/lib/engine/paperAvailable');
  const av = availableView(started ? acct.balance : null, positions);
  const usedMargin = av.usedMargin ?? 0;

  // ── 오늘 손익 ──
  //
  // 오늘의 기준점. **없으면 오늘 손익을 계산하지 않는다** — 시작 잔고로
  // 대신 재면 그건 '오늘'이 아니라 '누적'이다.
  const { paperTodayPnl } = await import('@/lib/portfolio/paperAccount');
  let dayStartEquity: number | null = null;
  let dayStartUnreadable = false;
  try {
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const { data: snap, error: snapErr } = await (sb as any).from('account_equity_snapshots')
      .select('total_equity, taken_at')
      .eq('user_id', uid).eq('env', 'MOCK')
      .gte('taken_at', dayStart.toISOString())
      .order('taken_at', { ascending: true }).limit(1);
    // **오류를 받아 본다.** Supabase는 실패를 던지지 않고 `error`로 돌려준다
    // — 버리면 빈 결과가 되어 "기준점이 아직 없다"로 적혔다.
    if (snapErr) throw new Error(snapErr.message);
    const first = Array.isArray(snap) && snap.length ? snap[0] : null;
    const v = first == null ? null : Number((first as any).total_equity);
    dayStartEquity = v != null && Number.isFinite(v) ? v : null;
  } catch {
    // **못 읽은 것을 0으로 두지 않는다.** null이면 아래에서 "기준점 없음"이 된다.
    dayStartEquity = null;
    dayStartUnreadable = true;
  }
  const today = paperTodayPnl({ totalEquity: eq.totalEquity, dayStartEquity, dayStartUnreadable });

  return NextResponse.json({
    ok: true,
    // **시작 전에는 전부 null이다.** 0은 '없다'이고 시작 전은 '아직'이다.
    started,
    account: {
      balance,
      available: started ? av.available : null,
      /** 가용을 못 읽었으면 왜인지 적는다 — 0으로 오해되지 않게 */
      availableUnknownReason: started ? av.unknownReason : null,
      usedMargin: started ? av.usedMargin : null,
      initialBalance: initial,
      // **정본이 낸 답을 그대로 싣는다.** `Number(x) || 0`은 못 읽은 칸을
      // 0으로 적었고, `total_fees: true` 같은 값은 수수료 1 USDT를
      // 지어냈다. 거래 0회·손익 0은 "봇이 아무것도 안 했다"로 읽힌다 —
      // 장부를 못 읽은 것과 같은 문장이 아니다.
      totalPnl: eq.realizedPnl,
      totalFees: eq.totalFees,
      tradeCount: eq.tradeCount,
      winCount: eq.winCount,
      // **같은 판정을 쓴다.** 예전에는 이 줄이 `balance`(현금)로 수익률을
      // 냈다 — 두 가지가 틀렸다: ① 충전액을 수익으로 셌고 ② 현금으로
      // 나눠서 미실현손익·증거금을 무시했다. 바로 아래 주석이 "`balance`는
      // 현금이지 총자산이 아니다"라고 경고하는데, 그 경고 위에서 그
      // 현금으로 나누고 있었다(#592).
      netPnl: started ? eq.netPnl : null,
      returnPct: started ? eq.returnPct : null,
      /** 수익률을 적지 못한 이유 — 화면이 '—'만 보여 주지 않도록 */
      returnPctReason: started ? eq.returnPctReason : '',
    },
    // ── 화면이 읽을 canonical 값 ──
    //
    // `account.balance`는 **현금**이지 총자산이 아니다. 지갑이 예전에
    // 선물 지갑잔고 하나를 '내 총자산'이라 적었던 것과 같은 함정이다.
    equity: {
      state: eq.state,
      cash: eq.cash, usedMargin: eq.usedMargin,
      unrealizedPnl: eq.unrealizedPnl,
      // **못 구했으면 null이다.** 화면이 0으로 그리면 안 된다.
      totalEquity: eq.totalEquity,
      knownCash: eq.knownCash,
      initialBalance: eq.initialBalance,
      realizedPnl: eq.realizedPnl,
      totalFees: eq.totalFees,
      // **`/api/wallets/overview`가 싣는 칸을 여기서 빠뜨리지 않는다.**
      // 그쪽 `equity`에는 있고 이쪽에는 없었다 — 그래서 `paperView`의
      // `eq.tradeCount ?? p.account.tradeCount`가 이 라우트에서만
      // `account` 쪽(= 0으로 접힌 값)으로 떨어졌다.
      tradeCount: eq.tradeCount,
      winCount: eq.winCount,
      /** 거래로 번 돈 — 충전·출금에 면역 */
      netPnl: eq.netPnl,
      returnPct: eq.returnPct,
      returnPctReason: eq.returnPctReason,
      currency: 'USDT',
      note: eq.note,
    },
    today: { pnl: today.pnl, pct: today.pct, note: today.note, dayStartEquity },
    positions,
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(req: NextRequest) {
  const uid = await uidOf(req);
  if (!uid) return NextResponse.json({ ok: false, error: 'auth_required' }, { status: 401 });
  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ ok: false, error: 'supabase_not_configured' }, { status: 503 });

  let body: any;
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 }); }

  const action = String(body?.action || 'deposit');

  if (action === 'reset') {
    // 열린 포지션이 있으면 초기화하지 않는다. 잔고만 되돌리면 포지션의
    // 증거금이 공중에 뜨고, 그 뒤의 손익은 아무 의미가 없다.
    //
    // **초기화는 기본 계좌만 건드린다**(아래 저장이 `is_default`로 좁힌다).
    // 그러니 세는 것도 기본 계좌의 포지션이어야 한다 — 전용 계좌(챌린지 등)
    // 포지션 때문에 기본 계좌 초기화가 막히면 안 되고, 반대로 전용 계좌를
    // 초기화해 주지도 않는다.
    //
    // 계좌를 못 정하면 **초기화하지 않는다.** 세지 못한 것을 0건으로 읽으면
    // 열린 포지션을 둔 채 잔고만 되돌리게 된다.
    const { resolvePaperScope, paperScopeFailed } = await import('@/lib/engine/paperScope');
    const scope = await resolvePaperScope(sb, uid);
    if (paperScopeFailed(scope)) {
      return NextResponse.json({
        ok: false, error: 'scope_unresolved',
        message: `모의 계좌를 정하지 못해 초기화하지 않았습니다 — ${scope.reason}`,
      }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    // ── 세지 못했으면 **초기화하지 않는다** ──
    //
    // 예전에는 `error`를 버리고 `(count ?? 0) > 0`으로 판단했다. count
    // 조회 자체가 실패하면 `count`가 `null`이고 그 식은 **0으로 읽어
    // 통과**시킨다. 즉 열린 포지션이 있는지 모르는 상태에서 장부를
    // 초기화할 수 있었다. 이 안전장치는 파괴적 동작 앞에 서 있으므로
    // 다른 조회보다 더 엄하게 닫는다.
    const { count, error: countErr } = await sb.from('paper_positions')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', uid).eq('paper_account_id', scope.accountId).eq('status', 'open');
    if (countErr || typeof count !== 'number') {
      return NextResponse.json({
        ok: false, error: 'open_positions_unreadable',
        message: '열린 모의 포지션 수를 확인하지 못해 초기화하지 않았습니다'
          + ` (${String(countErr?.message ?? '').slice(0, 120)}) — 0건이라는 뜻이 아닙니다`,
      }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    if (count > 0) {
      return NextResponse.json({
        ok: false, error: 'has_open_positions',
        message: `열린 모의 포지션이 ${count}건 있습니다. 먼저 정리한 뒤 초기화하세요.`,
      }, { status: 409 });
    }

    // ── 시작 금액을 고를 수 있다 ──
    //
    // 예전에는 10,000 USDT 고정이었다. 그러면 "모의투자 시작하기"가
    // 사실상 없는 것과 같다 — 얼마로 시작할지가 곧 전략 비교의 기준이다.
    //
    // **장부 통화는 USDT다.** `paper_positions`의 체결가·수수료가 전부
    // USDT이고 모의로 돌릴 전략도 USDT 선물이라, 장부 통화가 갈리면
    // 손익이 두 벌이 된다. 원화는 화면에서 환율로 환산해 **표시만** 한다.
    const { validateSeed } = await import('@/lib/portfolio/paperAccount');
    const { missingColumnOf } = await import('@/lib/portfolio/paperRead');
    const seed = body?.seed == null ? { code: 'OK' as const, value: 10_000, reason: '' }
      : validateSeed(body.seed);
    if (seed.code !== 'OK' || seed.value == null) {
      return NextResponse.json({
        ok: false, error: 'invalid_seed', code: seed.code, message: seed.reason,
      }, { status: 400 });
    }
    const start = seed.value;

    // ── 시작을 기록으로 남긴다 ──
    //
    // `started_at`(071)이 있어야 **사용자가 고른 계좌**와 읽기 경로가
    // 자동으로 만들어 둔 빈 계좌를 가를 수 있다.
    //
    // upsert인 이유: 예전 코드는 `update ... eq(user_id)`였고, 그 앞에
    // `getPaperAccount()`가 줄을 만들어 줬기 때문에만 동작했다. 읽기
    // 경로에서 생성을 걷어낸 지금은 **줄이 없는 것이 정상**이다.
    // 그리고 update는 줄이 없어도 오류가 아니다 — 0줄을 고치고 성공을
    // 돌려준다(RLS에 막혀도 같다). 그러면 화면은 시작됐다고 믿는다.
    //
    // `.select()`로 **실제로 돌아온 줄을 본다.** 0줄이면 실패다.
    const base = {
      user_id: uid,
      balance: start, initial_balance: start,
      total_pnl: 0, total_fees: 0, trade_count: 0, win_count: 0,
      updated_at: new Date().toISOString(),
    };
    // **기본 계좌 한 줄을 확실히 만든다.**
    //
    // 예전에는 `upsert(..., { onConflict: 'user_id' })`였다. 그때는
    // `user_id`가 기본키라 그 충돌 대상이 존재했다. 계좌가 여럿이 될 수
    // 있게 되면서(081) `user_id` 유니크 제약은 사라졌고, 남은 것은
    // **부분** 유니크 인덱스(기본 계좌에만 걸린다)다. PostgREST는 부분
    // 인덱스가 요구하는 술어를 보낼 수 없어 `onConflict`로 지목할 수 없다.
    //
    // 그래서 갱신을 먼저 하고, 바뀐 줄이 없을 때만 넣는다. **돌아온 줄을
    // 보는 성질은 그대로다** — 0줄이면 실패고, 그것이 이 자리의 요점이다.
    const updateDefault = (row: any, cols: string) => (sb as any).from('paper_accounts')
      .update(row).eq('user_id', uid).eq('is_default', true).select(cols);

    const save = async (row: any, cols: string) => {
      const upd = await updateDefault(row, cols);
      if (upd.error) return upd;
      if (Array.isArray(upd.data) && upd.data.length > 0) return upd;

      const ins = await (sb as any).from('paper_accounts')
        .insert({ ...row, is_default: true }).select(cols);
      if (!ins.error) return ins;

      // 경합. 다른 요청이 먼저 넣었으면 부분 유니크 인덱스가 이쪽을
      // 막는다 — 그건 실패가 아니라 "이미 있다"이므로 한 번 더 갱신한다.
      const again = await updateDefault(row, cols);
      if (!again.error && Array.isArray(again.data) && again.data.length > 0) return again;
      return ins;
    };

    let { data: upRows, error: upErr } = await save(
      { ...base, started_at: new Date().toISOString() }, 'user_id, balance, started_at');

    // ── 마이그레이션이 아직 안 돌았을 수 있다 ──
    //
    // 배포와 마이그레이션의 순서는 보장되지 않는다. 071이 아직 안 돈
    // DB에서는 `started_at`을 쓰는 순간 PGRST204로 끝나고, **사용자는
    // 모의투자를 시작할 수 없다.** 그 칸은 시작 여부를 더 정확히 알기
    // 위한 것이지, 시작을 막으라고 만든 것이 아니다.
    //
    // 칸이 없으면 그 칸 없이 저장한다. 이때도 계좌는 제대로 만들어지고,
    // `paperStartedOf`가 잔고 변화로 시작을 알아본다.
    let startedAtRecorded = true;
    if (upErr && missingColumnOf(upErr, 'started_at')) {
      startedAtRecorded = false;
      ({ data: upRows, error: upErr } = await save(base, 'user_id, balance'));
    }

    // **실패를 성공으로 적지 않는다.** 화면이 시작됐다고 믿으면
    // 그 뒤의 모든 숫자가 남의 계좌 값이다.
    if (upErr) {
      return NextResponse.json({
        ok: false, error: 'reset_failed',
        message: `모의 계좌를 시작하지 못했습니다 — ${String(upErr.message).slice(0, 160)}`,
      }, { status: 500 });
    }
    if (!Array.isArray(upRows) || upRows.length === 0) {
      return NextResponse.json({
        ok: false, error: 'reset_no_row',
        message: '모의 계좌를 시작하지 못했습니다 — 저장된 줄이 없습니다 (권한 문제일 수 있습니다)',
      }, { status: 500 });
    }

    return NextResponse.json({
      ok: true, action: 'reset', balance: start, currency: 'USDT',
      // 진단용. **화면에 띄우는 문장이 아니다.**
      startedAtRecorded,
      message: `모의 계좌를 ${start.toLocaleString()} USDT로 시작했습니다`,
    }, { headers: { 'Cache-Control': 'no-store' } });
  }

  // 충전 금액은 **수 읽기 정본**으로 읽는다.
  //
  // 예전에는 `Number(body?.amount)` 였다. 바로 아래 관문이
  // `!Number.isFinite(amount) || amount <= 0` 이므로 **수가 아니었는데
  // 수로 접힌 값은 그 관문을 지나간다.** 이 라우트를 돌려 잰 값:
  //
  //   amount: true      → 1 USDT 충전      · 초기자본 10,000 → 10,001
  //   amount: [50000]   → 50,000 USDT 충전 · 초기자본 10,000 → 60,000
  //   amount: [[250]]   → 250 USDT 충전
  //   amount: ['1000']  → 1,000 USDT 충전
  //
  // 잔고만 틀리는 것이 아니다. 충전은 **초기자본도 같이 올린다**(아래
  // 주석 참고) — 수익률의 분모가 바뀌고, 그건 되돌릴 수 없다.
  //
  // 읽히는 값은 그대로 넘긴다: `500` · `'500'` · `'5e2'` 는 500 이고,
  // `false` · `'abc'` · `{}` · `null` · `0` · `-5` · `''` 는 **예전과 똑같이**
  // 아래 관문에서 걸린다. 한도(MAX_DEPOSIT)도 그대로다.
  const amount = positionAmountOrNull(body?.amount) ?? NaN;
  if (!Number.isFinite(amount) || amount <= 0) {
    return NextResponse.json({
      ok: false, error: 'invalid_amount', message: `충전 금액이 유효하지 않습니다 (${body?.amount})`,
    }, { status: 400 });
  }
  if (amount > MAX_DEPOSIT) {
    return NextResponse.json({
      ok: false, error: 'amount_too_large',
      message: `한 번에 ${MAX_DEPOSIT.toLocaleString()} USDT까지 넣을 수 있습니다. `
             + '자릿수를 잘못 넣으면 이후 수익률이 아무 의미가 없어집니다.',
    }, { status: 400 });
  }

  // ── 충전은 시작한 계좌에만 ──
  //
  // 여기서도 계좌를 만들지 않는다. 시작하지 않았는데 충전이 계좌를
  // 만들면, 사용자가 고른 적 없는 종잣돈이 다시 생긴다.
  const { readPaperEquity } = await import('@/lib/portfolio/paperRead');
  const pr = await readPaperEquity(sb, uid);
  if (!pr.ok) {
    return NextResponse.json({
      ok: false, error: 'paper_unreadable',
      message: `모의 계좌를 읽지 못했습니다 (${String(pr.error ?? '').slice(0, 160)}) — `
        + '계좌가 없다는 뜻이 아닙니다',
    }, { status: 503 });
  }
  if (pr.code !== 'READY') {
    return NextResponse.json({
      ok: false, error: 'not_started',
      message: '모의투자를 아직 시작하지 않았습니다 — 시작 금액을 고른 뒤에 충전할 수 있습니다',
    }, { status: 409 });
  }
  // **읽은 잔고에 더해서 덮어쓰지 않는다.**
  //
  // 워커는 60초마다 모의 청산을 돈다. 충전과 청산이 겹치면 둘 다 옛
  // balance를 읽고 각자 쓴다 — 한쪽이 조용히 사라진다. 그래서 증가
  // 연산으로 민다(마이그레이션 072/082). 초기자본도 같이 올린다: 안 올리면
  // 넣은 돈이 수익으로 잡혀 수익률이 부풀려진다.
  //
  // **판단은 여기 두지 않는다.**
  //
  // 예전에는 이 자리에서 `row.applied !== true`를 봤다. `082`가 반환을
  // `TABLE(applied, …)`에서 `NUMERIC` 하나로 바꾼 뒤에도 그대로였고, 스칼라에는
  // `applied`가 없으니 **성공한 충전이 매번 409로 나갔다.** 그때 돈은 이미
  // 들어가 있었으므로, 사용자가 다시 누르면 두 번 들어갔다.
  //
  // 반환 모양을 읽는 규칙은 `applyPaperDeposit` 한 곳에 있고 시험이 붙어
  // 있다. 라우트는 결과를 HTTP로 옮기기만 한다.
  const { applyPaperDeposit } = await import('@/lib/engine/paperDeposit');
  const dep = await applyPaperDeposit(sb, uid, amount);

  if (dep.code === 'NO_ACCOUNT') {
    return NextResponse.json({
      ok: false, error: 'not_started',
      message: '모의투자를 아직 시작하지 않았습니다 — 시작 금액을 고른 뒤에 충전할 수 있습니다',
    }, { status: 409 });
  }
  if (dep.code === 'REJECTED') {
    return NextResponse.json({
      ok: false, error: 'invalid_amount',
      message: `충전 금액이 유효하지 않습니다 (${dep.reason ?? ''})`,
    }, { status: 400 });
  }
  if (dep.code !== 'APPLIED') {
    return NextResponse.json({
      ok: false, error: 'update_failed',
      message: `충전을 기록하지 못했습니다 (${String(dep.reason ?? '').slice(0, 160)})`,
    }, { status: 500 });
  }

  const balance = dep.balance as number;
  // 다시 읽지 못했으면 **모름**이다. 0으로 적지 않는다.
  const initial = typeof dep.initialBalance === 'number' ? dep.initialBalance : null;

  return NextResponse.json({
    ok: true, action: 'deposit', amount, balance, initialBalance: initial,
    message: `${amount.toLocaleString()} USDT를 넣었습니다 (가상) · 잔고 ${balance.toLocaleString()}`,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
