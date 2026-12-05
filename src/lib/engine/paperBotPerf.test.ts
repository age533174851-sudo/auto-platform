// 손익은 **세는 것**이지 만드는 것이 아니다.
//
// 이 시험이 지키는 규칙은 하나다: 확인하지 못한 것을 0으로 적지 않는다.
// 0은 "손익이 0이었다"는 뜻이고, 그것은 조회 실패와 완전히 다른 사실이다.
import { test, assert, eq } from '../../test/harness';
import { summarizeBotPerf, perfView, PERF_ROW_CAP, isClosedStatus, isOpenStatus } from './paperBotPerf';

const BOT = 'btcusdt-1d-breakout';
const OTHER = 'ethusdt-1d-trend-follow';
const closed = (o: any = {}) => ({ strategy_id: BOT, status: 'CLOSED', realized_pnl: 10, margin: 100, ...o });

export function runPaperBotPerfTests() {
  // ── ① 못 읽은 것은 0이 아니다 ──
  test('★★ 조회가 실패하면 손익은 null이다 — 0으로 적지 않는다', () => {
    const p = summarizeBotPerf({ rows: null, botIds: [BOT], unreadable: true })[BOT];
    eq(p.unreadable, true);
    eq(p.realizedPnl, null);
    eq(p.roiPct, null);
    assert(p.realizedPnl !== 0, '못 읽은 손익을 0으로 적었습니다');
  });

  test('rows가 배열이 아니면 그것도 못 읽은 것이다', () => {
    eq(summarizeBotPerf({ rows: undefined, botIds: [BOT] })[BOT].unreadable, true);
  });

  // ── ② 거래가 없는 것과 손익 0은 다르다 ──
  test('★★ 청산이 하나도 없으면 손익은 null이다 — ±0이 아니다', () => {
    const p = summarizeBotPerf({ rows: [], botIds: [BOT] })[BOT];
    eq(p.unreadable, false);
    eq(p.closed, 0);
    eq(p.realizedPnl, null);
    assert(p.realizedPnl !== 0, '거래가 없는데 손익 0으로 적었습니다');
  });

  test('들고만 있고 닫은 적이 없어도 손익은 null이다', () => {
    const p = summarizeBotPerf({ rows: [{ strategy_id: BOT, status: 'OPEN' }], botIds: [BOT] })[BOT];
    eq(p.open, 1); eq(p.closed, 0); eq(p.realizedPnl, null);
  });

  // ── ③ 실제로 센다 ──
  test('닫힌 체결의 손익을 더한다', () => {
    const p = summarizeBotPerf({ rows: [closed({ realized_pnl: 12.5 }), closed({ realized_pnl: -4.5 })], botIds: [BOT] })[BOT];
    eq(p.closed, 2);
    eq(p.realizedPnl, 8);
  });

  test('Supabase NUMERIC이 문자열로 와도 센다', () => {
    const p = summarizeBotPerf({ rows: [closed({ realized_pnl: '12.5', margin: '100' })], botIds: [BOT] })[BOT];
    eq(p.realizedPnl, 12.5);
    eq(p.marginSum, 100);
  });

  test('수익률은 투입 증거금이 분모다', () => {
    const p = summarizeBotPerf({ rows: [closed({ realized_pnl: 25, margin: 100 })], botIds: [BOT] })[BOT];
    eq(p.roiPct, 25);
  });

  test('★★ 분모가 없으면 수익률을 만들어 내지 않는다', () => {
    for (const m of [null, 0, 'x']) {
      const p = summarizeBotPerf({ rows: [closed({ margin: m })], botIds: [BOT] })[BOT];
      eq(p.roiPct, null);
      assert(p.realizedPnl === 10, '손익까지 버리지는 않는다');
    }
  });

  // ── ④ 봇의 장부를 섞지 않는다 ──
  test('★★ 다른 봇의 체결을 더하지 않는다', () => {
    const t = summarizeBotPerf({
      rows: [closed({ realized_pnl: 10 }), closed({ strategy_id: OTHER, realized_pnl: 999 })],
      botIds: [BOT, OTHER] });
    eq(t[BOT].realizedPnl, 10);
    eq(t[OTHER].realizedPnl, 999);
  });

  test('모르는 봇의 행은 아무 봇에도 더하지 않는다', () => {
    const t = summarizeBotPerf({ rows: [closed({ strategy_id: 'ghost', realized_pnl: 999 })], botIds: [BOT] });
    eq(t[BOT].realizedPnl, null);
    eq(t.ghost, undefined);
  });

  test('strategy_id가 없는 행은 버린다 — 아무 봇의 것도 아니다', () => {
    eq(summarizeBotPerf({ rows: [closed({ strategy_id: null, realized_pnl: 999 })], botIds: [BOT] })[BOT].realizedPnl, null);
  });

  // ── ⑤ 불완전한 것을 완전한 것처럼 적지 않는다 ──
  test('★★ 손익이 안 적힌 청산 행은 0으로 더하지 않고 센다', () => {
    const p = summarizeBotPerf({ rows: [closed({ realized_pnl: 10 }), closed({ realized_pnl: null })], botIds: [BOT] })[BOT];
    eq(p.closed, 2);
    eq(p.pnlMissing, 1);
    eq(p.realizedPnl, 10);   // 아는 것만 더한다
  });

  test('★★ 행 상한에 걸리면 총계라고 적지 않는다', () => {
    const many = Array.from({ length: PERF_ROW_CAP }, () => closed({ realized_pnl: 1 }));
    eq(summarizeBotPerf({ rows: many, botIds: [BOT] })[BOT].partial, true);
    eq(summarizeBotPerf({ rows: many.slice(0, PERF_ROW_CAP - 1), botIds: [BOT] })[BOT].partial, false);
  });

  // ── ⑥ 칸은 언제나 생긴다 ──
  test('체결이 없는 봇도 칸은 생긴다 — 칸이 없는 것과 거래가 없는 것은 다르다', () => {
    const t = summarizeBotPerf({ rows: [], botIds: [BOT, OTHER] });
    assert(t[BOT] != null && t[OTHER] != null, '칸이 빠졌습니다');
  });

  test('청산 상태 이름 흔들림을 한 곳에서 흡수한다', () => {
    for (const s of ['CLOSED', 'closed', 'LIQUIDATED', 'STOPPED_OUT', 'TAKE_PROFIT']) assert(isClosedStatus(s), s);
    for (const s of ['OPEN', 'filled']) assert(isOpenStatus(s), s);
    for (const s of [null, '', 'PENDING']) { assert(!isClosedStatus(s), String(s)); assert(!isOpenStatus(s), String(s)); }
  });

  test('PENDING은 닫힌 것도 든 것도 아니다 — 어느 쪽으로도 세지 않는다', () => {
    const p = summarizeBotPerf({ rows: [{ strategy_id: BOT, status: 'PENDING' }], botIds: [BOT] })[BOT];
    eq(p.closed, 0); eq(p.open, 0);
  });
}

// ── 화면 문장 — 여기가 "가짜 수익률 금지"를 막는 자리다 ──
export function runPaperBotPerfViewTests() {
  const base = { closed: 0, open: 0, realizedPnl: null, marginSum: null, roiPct: null,
    pnlMissing: 0, partial: false, unreadable: false } as any;

  test('★★ 못 읽은 성과에 숫자를 적지 않는다', () => {
    for (const p of [null, undefined, { ...base, unreadable: true }]) {
      const v = perfView(p as any);
      eq(v.amount, '확인 불가');
      eq(v.measured, false);
      eq(v.rate, null);
      assert(!/\d/.test(v.amount), `숫자를 적었습니다: ${v.amount}`);
    }
  });

  test('★★ 청산이 없으면 "성과 데이터 없음"이다 — +0.00이 아니다', () => {
    const v = perfView({ ...base, closed: 0 });
    eq(v.amount, '성과 데이터 없음');
    eq(v.measured, false);
    assert(!v.amount.includes('0'), v.amount);
  });

  test('★★ 분모가 없으면 수익률 칸이 비어 있다 — 만들어 내지 않는다', () => {
    const v = perfView({ ...base, closed: 1, realizedPnl: 12.3, roiPct: null });
    eq(v.rate, null);
    eq(v.amount, '+12.30 USDT');
  });

  test('수익금과 수익률은 서로 다른 칸이다', () => {
    const v = perfView({ ...base, closed: 2, realizedPnl: 12.3, marginSum: 100, roiPct: 12.3 });
    eq(v.amount, '+12.30 USDT');
    eq(v.rate, '+12.3%');
    assert(!v.amount.includes('%'), '금액 칸에 %를 섞었습니다');
    assert(v.rate!.includes('%') && !v.rate!.includes('USDT'), '수익률 칸에 통화를 섞었습니다');
  });

  test('손실은 부호로 구분한다', () => {
    const v = perfView({ ...base, closed: 1, realizedPnl: -4.5, marginSum: 100, roiPct: -4.5 });
    eq(v.sign, 'down');
    assert(v.amount.startsWith('−'), v.amount);
  });

  test('정확히 0인 실현 손익은 측정된 값이다 — 없음과 다르다', () => {
    const v = perfView({ ...base, closed: 1, realizedPnl: 0 });
    eq(v.measured, true);
    eq(v.sign, 'flat');
    eq(v.amount, '+0.00 USDT');
  });

  test('미결제·미기록·부분집계는 단서로 적는다 — 합에 섞지 않는다', () => {
    const v = perfView({ ...base, closed: 3, open: 2, pnlMissing: 1, partial: true, realizedPnl: 5 });
    assert(v.note!.includes('미결제 2건'), v.note!);
    assert(v.note!.includes('손익 미기록 1건'), v.note!);
    assert(v.note!.includes('최근 분만 집계'), v.note!);
    eq(v.amount, '+5.00 USDT');
  });

  test('거래가 없는 봇에는 "청산된 거래 없음"을 덧붙인다', () => {
    eq(perfView({ ...base, closed: 0 }).note, '청산된 거래 없음');
  });

  // ── 불완전한 합계는 접힌 카드에서도 구별돼야 한다 ──
  //
  // 이 시험이 막는 것: **1000행 상한에 잘린 합계가 완전한 합계와 똑같이
  // 보이는 것.** 단서가 `note`와 `title`에만 있던 동안, 320px 화면에서
  // 두 카드는 글자 하나 다르지 않았다 (hover는 터치에 없다).

  test('완전한 합계에는 표식이 없다', () => {
    const v = perfView({ closed: 10, open: 0, realizedPnl: 142.5, marginSum: 1000,
      roiPct: 14.25, pnlMissing: 0, partial: false, unreadable: false });
    eq(v.incomplete, false);
    eq(v.mark, null);
    eq(v.measured, true);
  });

  test('★ 상한에 걸린 합계는 incomplete이고 표식이 있다', () => {
    const v = perfView({ closed: PERF_ROW_CAP, open: 0, realizedPnl: 5120.75,
      marginSum: 40000, roiPct: 12.8, pnlMissing: 0, partial: true, unreadable: false });
    eq(v.incomplete, true);
    assert(v.mark != null && v.mark.length <= 4, '표식이 없거나 너무 길다');
    assert((v.note ?? '').includes('최근 분만 집계'), '전체 문구가 사라졌다');
  });

  test('★ 손익이 안 적힌 행이 있으면 incomplete이다', () => {
    const v = perfView({ closed: 5, open: 0, realizedPnl: 10, marginSum: 100,
      roiPct: 10, pnlMissing: 2, partial: false, unreadable: false });
    eq(v.incomplete, true);
    assert(v.mark != null);
  });

  test('★ 미결제는 incomplete로 세지 않는다 — 실현 손익의 일부가 아니다', () => {
    const v = perfView({ closed: 5, open: 3, realizedPnl: 10, marginSum: 100,
      roiPct: 10, pnlMissing: 0, partial: false, unreadable: false });
    eq(v.incomplete, false);
    eq(v.mark, null);
    assert((v.note ?? '').includes('미결제 3건'), '미결제 안내는 그대로 남아야 한다');
  });

  test('★ 못 읽은 것은 불완전한 합계가 아니다 — 금액 자리가 이미 말한다', () => {
    const v = perfView(null);
    eq(v.amount, '확인 불가');
    eq(v.incomplete, false);
    eq(v.mark, null);
  });

  test('청산이 없으면 표식을 붙이지 않는다 — 합계 자체가 없다', () => {
    const v = perfView({ closed: 0, open: 0, realizedPnl: null, marginSum: null,
      roiPct: null, pnlMissing: 0, partial: false, unreadable: false });
    eq(v.amount, '성과 데이터 없음');
    eq(v.incomplete, false);
    eq(v.mark, null);
  });

  // ── ⑤ 읽은 뒤 뺀 행과 못 읽은 행은 다르다 ──
  //
  // 위의 ①~④는 **조회 전체**가 실패한 경우를 막는다. 조회는 성공하고
  // **일부 행만** 못 읽히는 경우가 남아 있었다.

  test('★★ 증거금을 못 읽은 청산이 있으면 수익률을 적지 않는다', () => {
    // 실측(2026-12-05) — 이 관문이 없을 때:
    //   손익 5건 전부(+100) / 증거금 3건만(300) → "+33.3%"
    //   전부 읽혔다면 분모 500 → "+20.0%"
    // 분자와 분모의 범위가 다른 비율은 **어떤 범위의 수익률도 아니다.**
    const p = summarizeBotPerf({ rows: [
      closed({ realized_pnl: 20, margin: 100 }),
      closed({ realized_pnl: 20, margin: 100 }),
      closed({ realized_pnl: 20, margin: 100 }),
      closed({ realized_pnl: 20, margin: null }),
      closed({ realized_pnl: 20, margin: 'abc' }),
    ], botIds: [BOT] })[BOT];
    eq(p.closed, 5);
    eq(p.realizedPnl, 100, '더한 것이 전부 사실인 합은 그대로 적는다');
    eq(p.marginMissing, 2);
    eq(p.roiPct, null, '부분 분모로 수익률을 적으면 부풀려진다');
    const v = perfView(p);
    eq(v.rate, null, '수익률 칸은 비운다');
    assert(v.note!.includes('증거금 미기록 2건'), v.note!);
    eq(v.incomplete, true);
    eq(v.mark, '일부');
    assert(v.detailTitle.includes('증거금을 못 읽어 수익률을 적지 않습니다'), v.detailTitle);
  });

  test('증거금이 전부 읽히면 수익률은 그대로 적는다', () => {
    const p = summarizeBotPerf({ rows: [
      closed({ realized_pnl: 20, margin: 100 }),
      closed({ realized_pnl: 20, margin: 100 }),
    ], botIds: [BOT] })[BOT];
    eq(p.marginMissing, 0);
    eq(p.marginSum, 200);
    eq(p.roiPct, 20);
    eq(perfView(p).rate, '+20.0%');
  });

  test('★★ 상태를 못 읽은 행을 청산도 보유도 아닌 것으로 버리지 않는다', () => {
    // isClosedStatus·isOpenStatus 가 문자열만 상태로 보므로, null·''·숫자인
    // 행은 둘 다에 안 걸려 조용히 사라졌다 — "청산 4건"이 "청산 1건"이 됐다.
    const p = summarizeBotPerf({ rows: [
      closed(),
      closed({ status: null }),
      closed({ status: '' }),
      closed({ status: 12345 }),
    ], botIds: [BOT] })[BOT];
    eq(p.closed, 1);
    eq(p.statusMissing, 3);
    const v = perfView(p);
    assert(v.note!.includes('상태 미기록 3건'), v.note!);
    eq(v.incomplete, true);
  });

  test('읽을 수 있는 다른 상태는 "못 읽음"이 아니다', () => {
    // PENDING·CANCELED 는 읽고 나서 세지 않기로 한 것이다. 이것까지
    // "못 읽었다"로 세면 정상 운영이 전부 불완전으로 표시된다.
    const p = summarizeBotPerf({ rows: [
      closed(),
      closed({ status: 'PENDING' }),
      closed({ status: 'CANCELED' }),
    ], botIds: [BOT] })[BOT];
    eq(p.closed, 1);
    eq(p.statusMissing, 0);
    eq(perfView(p).incomplete, false);
  });

  test('★★ 소유 봇을 못 읽은 행과 남의 봇의 행을 구분한다', () => {
    // 남의 행을 빼는 것은 옳다 — 남의 장부다. 그러나 소유자를 **못 읽은**
    // 행은 이 봇의 것일 수도 있어서, 빼면 그만큼 적게 센다.
    const out = summarizeBotPerf({ rows: [
      closed(),
      closed({ strategy_id: null }),
      closed({ strategy_id: 99 }),
      closed({ strategy_id: '' }),
      closed({ strategy_id: OTHER }),
    ], botIds: [BOT, OTHER] });
    eq(out[BOT].closed, 1);
    eq(out[OTHER].closed, 1);
    // 어느 봇인지 모르므로 **두 봇에 같이** 적는다
    eq(out[BOT].ownerMissing, 3);
    eq(out[OTHER].ownerMissing, 3);
    assert(perfView(out[BOT]).note!.includes('소유 봇 미기록 3건'), perfView(out[BOT]).note!);
  });

  test('행 자체가 객체가 아니어도 소유 미기록으로 센다', () => {
    const out = summarizeBotPerf({ rows: [null, 'x', 7, closed()] as any, botIds: [BOT] });
    eq(out[BOT].closed, 1);
    eq(out[BOT].ownerMissing, 3);
  });

  test('남의 봇의 행만 있으면 미기록이 아니다 — 내 장부가 비어 있는 것이다', () => {
    const p = summarizeBotPerf({ rows: [closed({ strategy_id: OTHER })], botIds: [BOT] })[BOT];
    eq(p.closed, 0);
    eq(p.ownerMissing, 0);
    eq(p.realizedPnl, null);
    eq(perfView(p).incomplete, false);
  });

  test('새 칸을 안 넘긴 예전 BotPerf 리터럴도 그대로 동작한다', () => {
    // 하위 호환. undefined 는 "세어 보지 않았다"이고 0 은 "세어 봤고 없다"다.
    const v = perfView({ closed: 2, open: 0, realizedPnl: 10, marginSum: 100,
      roiPct: 10, pnlMissing: 0, partial: false, unreadable: false });
    eq(v.rate, '+10.0%');
    eq(v.incomplete, false);
    eq(v.mark, null);
  });

  test('유효하지 않은 증거금이 정상 분모와 섞여도 완전한 수익률을 적지 않는다', () => {
    for (const margin of [0, '0', -1, '-1', false, true, '  ', [], [100], {},
      null, undefined, NaN, Infinity, 'abc']) {
      const p = summarizeBotPerf({ rows: [closed({ realized_pnl: 20 }),
        closed({ realized_pnl: 20, margin })], botIds: [BOT] })[BOT];
      eq(p.realizedPnl, 40, '확인된 손익 합은 보존한다');
      eq(p.marginSum, 100);
      eq(p.marginMissing, 1, `유효하지 않은 증거금: ${String(margin)}`);
      eq(p.roiPct, null);
      eq(perfView(p).rate, null);
      eq(perfView(p).incomplete, true);
    }
  });

  test('손익을 못 읽은 행의 증거금을 읽어도 부분 분자로 수익률을 적지 않는다', () => {
    for (const realized_pnl of [null, undefined, 'abc', false, true, '  ', [], [20], {},
      NaN, Infinity]) {
      const p = summarizeBotPerf({ rows: [closed({ realized_pnl: 20 }),
        closed({ realized_pnl })], botIds: [BOT] })[BOT];
      eq(p.realizedPnl, 20);
      eq(p.pnlMissing, 1, `확인되지 않은 손익: ${String(realized_pnl)}`);
      eq(p.marginSum, 200);
      eq(p.roiPct, null);
      const v = perfView(p);
      eq(v.rate, null);
      eq(v.incomplete, true);
      assert(v.detailTitle.includes('손익을 못 읽어'), v.detailTitle);
    }
  });

  test('실제 손익 0과 숫자 문자열 및 다른 봇 제외는 그대로 집계한다', () => {
    const p = summarizeBotPerf({ rows: [
      closed({ realized_pnl: 0 }), closed({ realized_pnl: '0', margin: '100' }),
      closed({ realized_pnl: ' 20.5 ', margin: ' 100 ' }),
      closed({ realized_pnl: -5.5, margin: '1e2' }),
      closed({ strategy_id: OTHER, realized_pnl: true, margin: false }),
    ], botIds: [BOT] })[BOT];
    eq(p.closed, 4);
    eq(p.realizedPnl, 15);
    eq(p.marginSum, 400);
    eq(p.pnlMissing, 0);
    eq(p.marginMissing, 0);
    eq(p.roiPct, 3.75);
    eq(perfView(p).incomplete, false);
    const zero = summarizeBotPerf({ rows: [closed({ realized_pnl: 20 }),
      closed({ realized_pnl: 0 })], botIds: [BOT] })[BOT];
    eq(zero.roiPct, 10);
    eq(perfView(zero).rate, '+10.0%');
  });

  test('조회 실패는 여전히 "확인 불가"이고 불완전 표식을 안 붙인다', () => {
    const p = summarizeBotPerf({ rows: null, botIds: [BOT], unreadable: true })[BOT];
    const v = perfView(p);
    eq(v.amount, '확인 불가');
    eq(v.incomplete, false, '읽지 못한 것은 불완전한 합계가 아니라 합계가 없는 것이다');
  });
}
