// /api/paper/positions
// 가상 매매 현황 조회 — 대시보드용. 계좌 요약 + 열린 포지션 + 최근 청산.
//
// **어느 장부를 보는가**
// ─────────────────────
// `?challengeId=`가 있으면 그 챌린지의 전용 계좌, 없으면 지금까지처럼 기본
// 계좌다. 챌린지를 지정했는데 못 찾으면 **기본 계좌를 대신 보여 주지
// 않는다** — 남의 챌린지를 물어본 사람에게 자기 기본 계좌를 보여 주면
// "조회됐다"로 읽히고, 그 화면의 숫자는 물어본 것과 다른 장부의 것이다.
//
// **청산은 여기에 없다.** `/api/paper/close` 하나뿐이다 (아래 POST 주석 참고).
import { NextRequest, NextResponse } from 'next/server';
import { paperReturnVerdict } from '@/lib/portfolio/paperAccount';
import { paperClosedRowView } from '@/lib/portfolio/stats';
import { paperClosedWindowStats, PAPER_CLOSED_WINDOW }
  from '@/lib/portfolio/paperClosedWindow';
// **장부 칸을 수로 읽는 판정은 한 곳이다.** `Number()`를 직접 쓰면
// `'0x10'`→16 · `true`→1 · `''`→0 처럼 **깨진 칸이 측정값이 된다**.
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  // 사용자는 **인증 헤더에서만** 얻는다.
  //
  // 예전에는 `?userId=`를 그대로 믿었다. 남의 가상 계좌를 URL만 바꿔
  // 들여다볼 수 있었다는 뜻이다. 가상 돈이라도 그 사람의 매매 기록이다.
  let sb: any = null;
  let userId: string | null = null;
  try {
    const { getSupabaseAdmin, resolveUserId } = await import('@/lib/supabase/admin');
    sb = getSupabaseAdmin();
    userId = await resolveUserId(
      req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  } catch {
    return NextResponse.json({ ok: false, error: 'DB 연결 없음' }, { status: 500 });
  }
  if (!userId) return NextResponse.json({ ok: false, error: 'auth_required' }, { status: 401 });

  try {
    const { resolvePaperScope, paperScopeFailed } = await import('@/lib/engine/paperScope');
    const { resolveChallengeScope, challengeScopeFailed } =
      await import('@/lib/engine/paperChallengeScope');

    const rawChallengeId = String(req.nextUrl.searchParams.get('challengeId') || '').trim();

    // **한 장부를 정하고 계좌 요약과 포지션이 같은 값을 쓴다.** 예전에는
    // 요약은 `getPaperAccount`(기본 계좌), 포지션은 `scope`였다 — 챌린지가
    // 생기는 순간 둘이 갈린다.
    //
    // 계좌를 못 정하면 **0건으로 읽지 않는다** — 0건은 "포지션이 없다"로
    // 보이고 그건 확인된 사실이 아니다.
    let accountId: string;
    if (rawChallengeId) {
      const cs = await resolveChallengeScope(sb, userId, rawChallengeId);
      if (challengeScopeFailed(cs)) {
        // **기본 계좌로 내려가지 않는다.** 못 찾은 것은 못 찾은 것이다.
        const unreadable = cs.code === 'UNREADABLE';
        return NextResponse.json({
          ok: false, error: unreadable ? 'challenge_unreadable' : 'challenge_not_found',
          message: cs.reason,
        }, { status: unreadable ? 503 : 404, headers: { 'Cache-Control': 'no-store' } });
      }
      accountId = cs.accountId;
      // 챌린지 계좌는 **찾기만 한다.** (아래 한 번의 조회)
    } else {
      const scope = await resolvePaperScope(sb, userId);
      if (paperScopeFailed(scope)) {
        return NextResponse.json({
          ok: false, error: 'scope_unresolved', message: scope.reason,
        }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
      accountId = scope.accountId;
    }

    // ── 잔고는 **방금 정한 그 계좌**에서, 오류를 받아 **찾기만** 한다 ──
    //
    // 예전 기본 장부 경로는 여기서 `getPaperAccount`를 다시 불렀다. 그
    // 함수는 조회 `error`를 받지 않고, 못 읽으면 **잔고 10,000짜리 새 계좌
    // 행을 지어내 돌려주며** INSERT까지 시도한다. 두 번째 조회만 잠깐
    // 실패하면 응답은 200 · `balance: 10000` · `available: 10000`이었고,
    // 사이징 슬라이더가 그 가짜 잔고를 나눠 수량을 정했다.
    //
    // 두 장부가 같은 한 줄을 쓴다 — 계좌 id는 위에서 이미 정해졌고,
    // 조회 라우트는 계좌를 만들지 않는다.
    const { data: account, error: acctErr } = await sb.from('paper_accounts')
      .select('*').eq('id', accountId).eq('user_id', userId).maybeSingle();
    if (acctErr || !account?.id) {
      return NextResponse.json({
        ok: false, error: 'account_unreadable',
        message: rawChallengeId
          ? '챌린지 계좌를 읽지 못했습니다 — 계좌가 없다는 뜻이 아닙니다'
          : '모의 계좌를 읽지 못했습니다 — 잔고가 0이나 기본값이라는 뜻이 아닙니다',
      }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }

    // ── **조회 실패를 "없음"으로 적지 않는다** ──
    //
    // 예전에는 `error`를 버리고 `data`만 썼다. SELECT가 실패하면 `open`이
    // `null`이 되고 화면에는 이렇게 나온다:
    //
    //   열린 포지션 없음 · 사용 증거금 0 · 거래 0건 · 승률 0%
    //
    // 전부 **정상으로 보이는 가짜 상태**다. 사용자는 포지션이 정리된 줄
    // 알고, 사이징 슬라이더는 있지도 않은 여유 증거금을 배정한다.
    // `paperScope`는 이미 조회 오류를 UNREADABLE로 분리하고 있었다 —
    // 이 라우트만 그 규칙 밖에 있었다.
    const { data: open, error: openErr } = await sb.from('paper_positions')
      .select('*').eq('user_id', userId).eq('paper_account_id', accountId)
      .eq('status', 'open').order('opened_at', { ascending: false });
    if (openErr || !Array.isArray(open)) {
      return NextResponse.json({
        ok: false, error: 'positions_unreadable',
        message: `열린 모의 포지션을 읽지 못했습니다 (${String(openErr?.message ?? '').slice(0, 120)})`
          + ' — 포지션이 없다는 뜻이 아닙니다',
      }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }

    const { data: closed, error: closedErr } = await sb.from('paper_positions')
      .select('*').eq('user_id', userId).eq('paper_account_id', accountId)
      .eq('status', 'closed').order('closed_at', { ascending: false })
      .limit(PAPER_CLOSED_WINDOW);
    if (closedErr || !Array.isArray(closed)) {
      return NextResponse.json({
        ok: false, error: 'positions_unreadable',
        message: `청산된 모의 포지션을 읽지 못했습니다 (${String(closedErr?.message ?? '').slice(0, 120)})`
          + ' — 거래가 없었다는 뜻이 아닙니다',
      }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }

    const closedList = closed;
    // **손익을 못 읽은 청산을 본전(0)이나 패배로 세지 않는다** — 판단은
    // `paperClosedSummary`/`paperClosedRowView` 한 곳이다.
    //
    // 그리고 **이 목록은 최근 20건 창이다.** 예전에는 창의 요약을 그대로
    // `stats`로 내보냈고, 필드 이름이 `closedCount`·`winRate`·`totalPnl`이라
    // 전체처럼 읽혔다. 실제 라우트를 돌려 보면 청산 50건(30승)인 장부에서
    // 같은 응답이 `account.totalPnl: +2000`과 `stats.totalPnl: −1000`을
    // 동시에 적었다 — 창이 전체로 둔갑하면 손익의 부호까지 뒤집힌다.
    // 창이 상한에 닿으면 전체는 이 조회로 모르는 것이고, 모르는 것은 null이다.
    const summary = paperClosedWindowStats(closedList, PAPER_CLOSED_WINDOW);

    // 새 주문에 배정할 수 있는 잔고. 판단은 `/api/paper/account`와 **같은
    // 함수**다 — 사이징 슬라이더가 어느 라우트를 읽든 같은 답을 봐야 한다.
    const { availableView } = await import('@/lib/engine/paperAvailable');
    const { ledgerLiquidationPrice } = await import('@/lib/trading/ledgerLiquidation');
    const av = availableView(account.balance, open);

    return NextResponse.json({
      ok: true,
      challengeId: rawChallengeId || null,
      account: {
        // **깨진 칸을 잔고로 적지 않는다.** 바로 아래 `available`은 이미
        // 정본(`availableView`)으로 "모르면 null + 사유"를 내보내는데, 이
        // 줄만 `Number()`였다. 같은 응답 안에서 한쪽은 "증거금을 읽지
        // 못했습니다"라고 말하면서 다른 쪽은 `balance: 16`(칸이 `'0x10'`)을
        // 측정값으로 적고 있었다 — 실행으로 확인한 모양이다.
        balance: positionAmountOrNull(account.balance),
        balanceUnknownReason: positionAmountOrNull(account.balance) == null
          ? '계좌 잔고 칸을 수로 읽지 못했습니다 — 잔고가 0이라는 뜻이 아닙니다'
          : null,
        // **못 읽었으면 null이다.** 0은 "돈이 없다"로 읽힌다.
        available: av.available,
        availableUnknownReason: av.unknownReason,
        usedMargin: av.usedMargin,
        initialBalance: positionAmountOrNull(account.initial_balance),
        totalPnl: positionAmountOrNull(account.total_pnl),
        totalFees: positionAmountOrNull(account.total_fees),
        tradeCount: positionAmountOrNull(account.trade_count),
        // **판정 한 곳을 쓴다.** 예전에는 이 줄이 직접 계산했고 두 가지가
        // 틀렸다: ① 충전액을 수익으로 셌고 ② 종잣돈이 0이면 **0%로
        // 적었다** — 모르는 것을 0으로 적는 자리였다(#592).
        //
        // 미실현손익은 이 라우트가 현재가를 읽어 넣지 않으므로 여기서는
        // 모른다 → 판정이 UNKNOWN을 주고 수익률은 null이 된다. 추정치로
        // 채우지 않는다.
        ...(() => {
          const r = paperReturnVerdict({
            initialBalance: account.initial_balance,
            totalEquity: account.balance,
            realizedPnl: account.total_pnl,
            // **이 라우트는 현재가를 읽지 않으므로 미실현을 모른다.**
            // null을 주면 판정이 UNKNOWN을 돌려주고 수익률은 null이 된다.
            // 0으로 주면 "미실현 0"이라는 거짓이 되고, 열린 포지션이 있을 때
            // 수익률이 틀린다. 총자산이 필요한 화면은 `/api/paper/account`가
            // 답한다.
            unrealizedPnl: null,
          });
          return { netPnl: r.netPnl, returnPct: r.returnPct, returnPctReason: r.reason };
        })(),
      },
      openPositions: (Array.isArray(open) ? open : []).map((p: any) => ({
        id: p.id, symbol: p.symbol, side: p.side, bucket: p.bucket,
        // 바로 아래 `liquidationPrice`만 "모르는 값은 null"을 지키고 있었다.
        // 이 줄들은 `Number()`라 `'0x64'`→100 · `true`→1 · `''`→0 이 그대로
        // 수량·진입가·증거금이 됐다. `!= null` 가드는 **깨진 글자를 막지
        // 못한다** — `'0x10'`은 null이 아니다.
        fillPrice: positionAmountOrNull(p.fill_price),
        quantity: positionAmountOrNull(p.quantity),
        notional: positionAmountOrNull(p.notional),
        leverage: positionAmountOrNull(p.leverage),
        margin: positionAmountOrNull(p.margin),
        stopLoss: positionAmountOrNull(p.stop_loss),
        takeProfit: positionAmountOrNull(p.take_profit),
        // **모르는 청산가는 null이다.** 현물은 장부에 0이 저장된다(`liq ?? 0`)
        // — `Number(...)`로 내보내면 포지션 줄이 "청산가 0.00"을 그린다.
        liquidationPrice: ledgerLiquidationPrice(p),
        openedAt: p.opened_at,
      })),
      recentClosed: closedList.map(paperClosedRowView),
      stats: summary,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || '조회 실패' }, { status: 500 });
  }
}

// ── 수동 청산은 **여기에 없다** ──
//
// 무엇이 있었나
// ─────────────
// 이 자리에 `POST`가 하나 더 있었고, **인증을 한 번도 하지 않았다.**
// `positionId`와 `exitPrice`를 본문에서 받아 그대로 정산했다. 즉 아무나
// 남의 포지션을 자기가 고른 가격에 닫을 수 있었고, 제품에서 이 경로를
// 부르는 곳은 **한 곳도 없었다**(화면은 GET만 쓴다).
//
// 왜 막지 않고 없애나
// ───────────────────
// 인증만 붙이면 청산 경로가 둘로 남는다. 그리고 이쪽은 **청산가를 본문에서
// 받는다** — 챌린지 전용 계좌가 생긴 지금, 그 값은 곧 자기 성적표를 직접
// 적는 길이다(유리한 가격으로 닫아 REALIZED_PNL을 만들고 목표를 달성한다).
// 체크리스트를 늘리는 대신 **실패 지점 자체를 없앤다.**
//
// 청산은 `/api/paper/close` 하나다. 거기는 소유자를 확인하고, 청산가를
// **서버가 받는 마크가**로만 정한다.
export async function POST() {
  return NextResponse.json({
    ok: false, error: 'gone',
    message: '이 경로는 없어졌습니다 — 모의 청산은 /api/paper/close 를 쓰세요',
  }, { status: 410, headers: { 'Cache-Control': 'no-store' } });
}
