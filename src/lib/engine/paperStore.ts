// src/lib/engine/paperStore.ts
// 가상 매매 DB 저장 계층. 포지션 오픈/청산 + 계좌 잔고 갱신.
import { simulateFill, computeClose, type PaperFill, type ExitReason } from './paperExecution';
import { paperEventTimeNow } from './paperEventTime';
import { readPaperCloseSnapshot } from './paperCloseSnapshot';
import { exitSide } from './exitRules';
import type { PositionPlan } from './riskManager';

const DEFAULT_BALANCE = 10000;

/**
 * 가상 계좌 조회 (없으면 생성).
 *
 * **기본 계좌만 본다.** 사용자당 계좌가 하나이던 때는 `user_id`만으로
 * 충분했지만, 이제 한 사용자가 여러 계좌를 가질 수 있다(`081`). 그때
 * `user_id`만으로 고르면 여러 줄이 나오고 `maybeSingle()`이 던진다 —
 * 기존 화면이 통째로 죽는다.
 *
 * 부분 유니크 인덱스가 막는 것은 **기본 계좌가 두 개가 되는 것뿐이다.**
 * 0개는 막지 못한다 — 다만 이 함수는 그때 임의 계좌를 고르지 않고
 * **기본 계좌를 새로 만든다.** 전용 계좌(챌린지 등)를 집어 오지 않는다.
 */
export async function getPaperAccount(sb: any, userId: string) {
  const { data } = await sb.from('paper_accounts')
    .select('*').eq('user_id', userId).eq('is_default', true).maybeSingle();
  if (data) return data;
  // 새로 만드는 계좌는 **기본 계좌**다. 이 함수는 기본 계좌를 다루는
  // 자리이고, 챌린지 같은 전용 계좌는 여기서 만들지 않는다.
  const row = { user_id: userId, balance: DEFAULT_BALANCE, initial_balance: DEFAULT_BALANCE, total_pnl: 0, total_fees: 0, trade_count: 0, win_count: 0, is_default: true };
  try { await sb.from('paper_accounts').insert(row); } catch {}
  return row;
}

// 승인된 계획 → 가상 포지션 오픈
export async function openPaperPosition(
  sb: any,
  args: {
    userId: string; signalId: string; strategyId: string; bucket?: string;
    plan: PositionPlan; entryPrice: number; stopLoss?: number; takeProfit?: number;
    feeRatePct?: number; slippagePct?: number;
    /** 'SPOT' | 'USDM' | 'COINM'. 안 주면 지금까지의 동작대로 USDM */
    market?: string;
    /**
     * 어느 모의 계좌로 낼 것인가. **안 주면 그 사용자의 기본 계좌**다.
     *
     * 값이 있으면 기본 계좌를 다시 찾지 않고 **그 계좌만** 쓴다. 남의
     * 계좌 id를 넣으면 SQL이 소유자까지 함께 보므로 계좌를 못 찾고,
     * 그래도 새어 나가면 `(paper_account_id, user_id)` 복합 외래키가
     * DB에서 막는다.
     */
    paperAccountId?: string;
    /**
     * 격리인가 교차인가. 안 주면 **격리**다.
     *
     * 기본을 교차로 두지 않는 이유: 교차는 손실이 계좌 전체로 번진다.
     * 값을 안 보낸 옛 호출부가 조용히 교차가 되면 아무도 고르지 않은
     * 위험이 켜진다.
     */
    marginMode?: 'ISOLATED' | 'CROSSED';
  }
): Promise<{
  ok: boolean;
  /** OPENED | DUPLICATE | NO_ACCOUNT | INSUFFICIENT_MARGIN | CHALLENGE_NOT_RUNNING | ERROR */
  status: 'OPENED' | 'DUPLICATE' | 'NO_ACCOUNT' | 'INSUFFICIENT_MARGIN'
        | 'CHALLENGE_NOT_RUNNING' | 'ERROR';
  positionId?: string;
  fill?: PaperFill;
  error?: string;
  duplicate?: boolean;
}> {
  const fill = simulateFill(args.plan, args.entryPrice, {
    feeRatePct: args.feeRatePct, slippagePct: args.slippagePct,
    stopLoss: args.stopLoss, takeProfit: args.takeProfit,
  });

  // ── 진입과 수수료는 **한 트랜잭션**이다 ──
  //
  // 예전에는 `paper_positions` INSERT 뒤에 `paper_apply_entry_fee`를 따로
  // 불렀다. 서로 다른 트랜잭션이라 뒤쪽만 실패할 수 있었고, 그러면
  // **포지션은 있는데 수수료가 안 빠진** 계좌가 남는다. 되돌릴 방법도,
  // 알아챌 방법도 없었다 — 실패를 읽는 코드가 한 곳도 없었다.
  //
  // 수익률은 `(balance − initial) / initial`로 나오므로, 한 번 어긋나면
  // 그 뒤의 모든 수익률이 그 위에서 계산된다.
  //
  // 이제 `paper_open_position`(마이그레이션 074) 하나가 계좌 줄을 잠그고,
  // 중복을 보고, 포지션을 넣고, 수수료를 뺀다. 중간에 무엇이 실패하든
  // 통째로 되돌아간다. **부분 성공이라는 상태가 없다.**
  //
  // 금액은 여기서 계산해 넘긴다 — SQL은 원자성만 맡는다.
  try {
    const { data, error } = await sb.rpc('paper_open_position', {
      p_user_id: args.userId,
      p_signal_id: args.signalId ?? null,
      p_strategy_id: args.strategyId ?? null,
      p_bucket: args.bucket || null,
      p_symbol: args.plan.symbol,
      // 현물과 선물은 화면에 보여야 하는 것이 다르다(배율·청산가). 섞어 두면
      // 현물에도 '1배 · 청산가 —'가 뜨고, 사용자는 그걸 '못 읽었다'로 읽는다.
      p_market: args.market || 'USDM',
      p_side: fill.side,
      p_entry_price: fill.entryPrice,
      p_fill_price: fill.fillPrice,
      p_quantity: fill.quantity,
      p_notional: fill.notional,
      p_leverage: fill.leverage,
      p_margin: fill.margin,
      p_stop_loss: fill.stopLoss ?? null,
      p_take_profit: fill.takeProfit ?? null,
      p_liquidation_price: fill.liquidationPrice,
      p_entry_fee: fill.entryFee,
      // 격리인가 교차인가. **청산가가 이미 이 모드로 계산돼 들어온다** —
      // 여기서 모드를 안 적으면 나중에 그 숫자가 어느 공식으로 나온 값인지
      // 알 수 없다.
      p_margin_mode: args.marginMode === 'CROSSED' ? 'CROSSED' : 'ISOLATED',
      // **사건 시각은 반드시 넘긴다.** `085`의 함수는 이 값이 없으면 포지션도
      // 만들지 않고 거부한다 — 칸의 NOT NULL을 믿고 원장 INSERT까지 가면
      // 그 사이에 이미 잠금을 잡고 판단을 한 뒤다.
      //
      // 값은 서버가 만든다(`paperEventTimeNow`). 요청 본문에서 오는 길이
      // 없고, DB의 DEFAULT도 아니다.
      p_event_effective_at: paperEventTimeNow(),
      // 안 주면 NULL — SQL이 기본 계좌를 고른다(지금까지의 동작).
      p_paper_account_id: args.paperAccountId ?? null,
    });
    if (error) {
      // **옛 두 단계 경로로 되돌아가지 않는다.** 되돌아가면 이 변경이
      // 없애려던 부분 성공이 그대로 살아난다.
      return { ok: false, status: 'ERROR', error: String((error as any).message ?? error) };
    }
    const row = Array.isArray(data) ? data[0] : data;
    const status = String(row?.status ?? '');

    if (status === 'DUPLICATE') {
      return { ok: false, status: 'DUPLICATE', duplicate: true, error: '이미 체결된 신호' };
    }
    if (status === 'INSUFFICIENT_MARGIN') {
      // **정상 상태다.** 오류로 뭉개면 사용자는 왜 안 됐는지 알 수 없다.
      // 앱의 사전 검사는 안내이고, 판정은 계좌를 잠근 트랜잭션이 한다 —
      // 동시에 들어온 두 신호는 둘 다 통과한 것처럼 보일 수 있다.
      return { ok: false, status: 'INSUFFICIENT_MARGIN',
        error: '모의 계좌의 가용 증거금이 부족해 진입하지 않았습니다' };
    }
    if (status === 'CHALLENGE_NOT_RUNNING') {
      // **정상 상태다.** 챌린지 계좌는 RUNNING에서만 주문을 받는다(086).
      // READY는 아직 시작 전이고, CLOSING/CLOSED는 정리 중이거나 끝났다.
      // 오류로 뭉개면 사용자는 "왜 안 되지"에 답을 못 받고, 마감은
      // 새로 들어온 포지션 때문에 영영 끝나지 않는다.
      return { ok: false, status: 'CHALLENGE_NOT_RUNNING',
        error: '이 챌린지는 지금 주문을 받지 않습니다 (진행 중일 때만 가능합니다)' };
    }
    if (status === 'NO_ACCOUNT') {
      // 계좌를 여기서 만들지 않는다(071). 시작한 적 없는 계좌가 거래로
      // 생기면 initial_balance의 뜻이 사라진다.
      return { ok: false, status: 'NO_ACCOUNT',
        error: '모의 계좌가 없습니다 — 먼저 모의투자를 시작하세요' };
    }
    if (status !== 'OPENED') {
      return { ok: false, status: 'ERROR', error: `알 수 없는 진입 결과 (${status || '없음'})` };
    }
    // OPENED는 **포지션 생성과 수수료 차감이 둘 다 사실**이라는 뜻이다.
    return { ok: true, status: 'OPENED', positionId: row?.position_id ?? undefined, fill };
  } catch (e: any) {
    return { ok: false, status: 'ERROR', error: String(e?.message ?? e) };
  }
}

/**
 * 이 청산 조각에 귀속될 진입 수수료.
 *
 * **`entry_fee`가 아니다.** 그 칸은 진입 때 잔고에서 빠진 **과거 금액**이라
 * 부분매도로 줄지 않는다(088의 불변 계약). 손익 계산에 필요한 것은 아직
 * 귀속되지 않고 남은 몫이고, 부분매도를 거친 줄에서 둘은 다르다 — 원래
 * 수수료를 그대로 쓰면 이미 귀속된 몫을 한 번 더 뺀다.
 *
 * **칸이 아예 없으면 `entry_fee`로 내려간다.**
 * ────────────────────────────────────────
 * 코드는 마이그레이션보다 먼저 배포될 수 있다. 088이 아직 안 돌았다면
 * 이 칸은 존재하지 않고, 그 세계에는 부분매도도 없으므로 **남은 귀속분은
 * 정확히 `entry_fee`다.** 그래서 이 대체는 추측이 아니라 그 시점의 사실이다.
 * 값이 `0`인 것은 다르다 — 그건 "전부 귀속됐다"는 확인된 값이므로 쓴다.
 */
function remainingEntryFeeBasis(pos: any): number {
  const basis = pos?.remaining_entry_fee_basis;
  if (basis == null) return Number(pos?.entry_fee);
  return Number(basis);
}

// 가상 포지션 청산
export async function closePaperPosition(
  sb: any,
  positionId: string,
  exitPrice: number,
  exitReason: ExitReason,
  feeRatePct = 0.05
): Promise<{ ok: boolean; realizedPnl?: number; pnlPct?: number; error?: string }> {
  let { data: pos, error } = await sb.from('paper_positions').select('*').eq('id', positionId).maybeSingle();
  if (error || !pos) return { ok: false, error: '포지션을 찾을 수 없습니다' };
  if (pos.status === 'closed') return { ok: false, error: '이미 청산된 포지션' };

  let expectedSnapshot: Record<string, unknown> | undefined;
  if (pos.market === 'SPOT') {
    const current = await readPaperCloseSnapshot(sb, pos);
    if (!current.ok) return current;
    pos = current.position;
    expectedSnapshot = current.snapshot;
  }

  // The persisted row (including a refreshed SPOT snapshot) must identify a side
  // before calculating money. Unknown is neither LONG nor SHORT.
  const side = exitSide(pos.side);
  if (side == null) {
    return { ok: false,
      error: '방향(LONG/SHORT)을 읽지 못해 청산하지 않았습니다 — 손익을 추측하지 않습니다' };
  }

  const fill: PaperFill = {
    side, entryPrice: Number(pos.entry_price), fillPrice: Number(pos.fill_price),
    quantity: Number(pos.quantity), notional: Number(pos.notional), leverage: Number(pos.leverage),
    margin: Number(pos.margin),
    // ★ **남은 귀속분이다. 실제로 낸 진입 수수료(`entry_fee`)가 아니다.**
    //
    //   `entry_fee`는 진입 때 잔고에서 빠진 **과거 금액**이라 부분매도로
    //   줄지 않는다. 그런데 손익 계산에 필요한 것은 **이 조각에 귀속될 몫**
    //   이다. 부분매도를 거친 줄에서 둘은 다르다 — 원래 수수료를 그대로
    //   쓰면 이미 귀속된 몫을 한 번 더 뺀다(실측 0.13125 차이).
    //
    //   부분매도된 적 없는 줄은 088의 backfill로 두 값이 같으므로
    //   **기존 결과와 완전히 동일하다.**
    //
    //   못 읽으면 0으로 읽지 않고 멈춘다 — 0이면 수수료가 귀속되지 않은 채
    //   손익이 부풀어 장부에 남는다.
    entryFee: remainingEntryFeeBasis(pos),
    stopLoss: pos.stop_loss != null ? Number(pos.stop_loss) : undefined,
    takeProfit: pos.take_profit != null ? Number(pos.take_profit) : undefined,
    liquidationPrice: Number(pos.liquidation_price),
  };

  // **모르는 값으로 돈을 계산하지 않는다.** 둘 다 못 읽으면 닫지 않는다 —
  // 0으로 계산하면 수수료가 사라진 손익이 장부에 남고, 그 위에 모든 수치가
  // 쌓인다.
  if (!Number.isFinite(fill.entryFee)) {
    return { ok: false,
      error: '진입 수수료 귀속분을 읽지 못해 청산하지 않았습니다 — 0으로 계산하지 않습니다' };
  }

  const closed = computeClose(fill, exitPrice, exitReason, {
    feeRatePct,
    openedAt: new Date(pos.opened_at).getTime(),
    closedAt: Date.now(),
  });

  // ── 청산과 정산은 **하나의 트랜잭션**이다 ──
  //
  // 예전에는 조건부 UPDATE로 선점한 다음 계좌를 따로 고쳤다. 선점은 **같은
  // 포지션**을 두 번 닫는 것만 막았고, 두 가지가 남아 있었다.
  //
  //   · 포지션은 CLOSED가 됐는데 계좌 갱신이 실패하면 되돌릴 수 없다.
  //     그 포지션은 다시 닫을 수도 없다 — 장부가 조용히 어긋난다.
  //   · **서로 다른** 두 포지션이 같은 계좌에서 동시에 닫히면, 둘 다 옛
  //     balance를 읽고 각자 덮어써서 한쪽 손익이 사라진다. 선점은 여기서
  //     아무 일도 하지 않는다.
  //
  // 그래서 둘을 `paper_settle_close`(마이그레이션 072) 안으로 옮겼다.
  // 함수 안에서 계좌 정산이 실패하면 **포지션 UPDATE까지 되돌아간다.**
  // 계좌는 읽지 않고 `balance = balance + delta`로 증가시키므로 동시에
  // 닫혀도 두 손익이 모두 남는다.
  //
  // 금액은 위 `computeClose`가 계산한 값을 그대로 넘긴다 — 공식을 SQL에
  // 다시 적지 않는다. 현물은 같은 잠금 아래 snapshot도 비교한다. 부분매도로
  // 원가·잔여량이 바뀌면 정산을 거부하고 다음 평가가 새 수량으로 계산한다.
  let settled: any = null;
  try {
    const settlementArgs = {
      p_position_id: positionId,
      p_exit_price: closed.exitPrice,
      p_exit_reason: closed.exitReason,
      p_exit_fee: closed.exitFee,
      p_gross_pnl: closed.grossPnl,
      p_realized_pnl: closed.realizedPnl,
      p_pnl_pct: closed.pnlPct,
      // 진입과 같은 자리에서 만든다. 없으면 포지션을 닫지도 않는다.
      p_event_effective_at: paperEventTimeNow(),
    };
    // Both named RPCs settle atomically. SPOT never falls back after a failed check.
    const { data, error: rpcErr } = expectedSnapshot
      ? await sb.rpc('paper_settle_close_checked', { ...settlementArgs, p_expected_snapshot: expectedSnapshot })
      : await sb.rpc('paper_settle_close', settlementArgs);
    if (rpcErr) throw new Error(String((rpcErr as any).message ?? rpcErr));
    settled = Array.isArray(data) ? data[0] : data;
  } catch (e: any) {
    // **실패를 성공으로 적지 않는다.** 트랜잭션이 통째로 되돌아갔으므로
    // 포지션은 열린 채로 남고, 다음 회차가 다시 집는다.
    return { ok: false, error: `청산을 기록하지 못했습니다: ${String(e?.message ?? e).slice(0, 160)}` };
  }

  if (!settled) {
    // 함수가 아무 줄도 돌려주지 않았다. **닫혔다고 말하지 않는다.**
    return { ok: false, error: '청산을 기록하지 못했습니다: 정산 결과를 받지 못했습니다' };
  }
  if (settled.settled !== true) {
    // 다른 실행기가 먼저 닫았다. 계좌는 그쪽에서 한 번만 움직였다.
    return { ok: false, error: '이미 청산된 포지션' };
  }

  return { ok: true, realizedPnl: closed.realizedPnl, pnlPct: closed.pnlPct };
}

/**
 * 반대 신호 시 기존 포지션 청산 (REVERSE).
 *
 * **어느 계좌인지 반드시 받는다.**
 * ────────────────────────────────
 * 예전에는 `user_id`와 `symbol`만 보고 닫았다. 계좌가 하나인 동안은 그것이
 * 곧 "내 포지션"이었지만, 전용 계좌가 생기면 **기본 계좌로 온 신호가 전용
 * 계좌의 포지션을 닫는다.** 사용자는 그 주문을 낸 적이 없다.
 *
 * 이 저장소의 절대 규칙 그대로다 — **symbol만 보고 주문 소유권을 판단하지
 * 않는다.** 그래서 `paperAccountId`를 선택 인자로 두지 않고 **필수**로 받는다.
 * 기본값을 주면 부르는 쪽이 안 넘겨도 컴파일이 통과하고, 그 순간 예전 동작으로
 * 조용히 돌아간다.
 */
export async function closeOpposingPositions(
  sb: any, userId: string, paperAccountId: string,
  symbol: string, newSide: 'LONG' | 'SHORT', currentPrice: number, feeRatePct = 0.05
): Promise<number> {
  // 계좌를 모르면 아무것도 닫지 않는다. **확인하지 못한 것은 통과가 아니다** —
  // 여기서 기본 계좌로 넘어가면 위에 적은 고장이 그대로 살아난다.
  if (!paperAccountId) return 0;
  const opposing = newSide === 'LONG' ? 'SHORT' : 'LONG';
  const { data, error } = await sb.from('paper_positions')
    .select('id').eq('user_id', userId)
    .eq('paper_account_id', paperAccountId)
    .eq('symbol', symbol).eq('side', opposing).eq('status', 'open');
  // ★ **못 읽은 것을 "반대 포지션 없음"으로 적지 않는다.**
  //
  //   예전에는 `error`를 버렸다. 조회가 실패하면 0건을 돌려주고, 부르는
  //   쪽은 그 0을 "닫을 것이 없었다"로 읽어 **새 포지션을 그대로 연다.**
  //   그러면 모의 장부에 같은 종목의 LONG과 SHORT가 함께 남는다 —
  //   REVERSE라는 말이 지켜지지 않고, 그 장부로 낸 연습 성과도 거짓이 된다.
  //
  //   던진다. 부르는 쪽이 "확인하지 못했으므로 열지 않는다"를 고를 수
  //   있어야 하고, 0을 돌려주면 그 선택지가 사라진다.
  if (error) {
    throw new Error(`반대 방향 모의 포지션을 읽지 못했습니다`
      + ` (${String((error as any)?.message || error).slice(0, 120)})`
      + ' — 없다는 뜻이 아닙니다');
  }
  if (!Array.isArray(data)) {
    throw new Error('반대 방향 모의 포지션 응답이 목록이 아닙니다 — 없다는 뜻이 아닙니다');
  }
  if (!data.length) return 0;
  let n = 0;
  for (const p of data) {
    const r = await closePaperPosition(sb, p.id, currentPrice, 'REVERSE', feeRatePct);
    if (r.ok) n++;
  }
  return n;
}
