import { test, eq, assert } from '../../test/harness';
import { exitOnBar, exitOnMark, exitSide, type ExitPos, type Bar } from './exitRules';
import { checkExitTrigger, applySlippage, computeClose, unrealizedPnl, type PaperFill } from './paperExecution';
import { planExits, DEFAULT_RUNNER, type OpenPaperPos } from './paperRunner';

export function runExitRulesTests() {
  console.log('[청산 규칙 — 데모와 백테스트가 같은 기계를 돌린다]');

  const CFG = { maxHoldHours: 72 };
  const H = 3_600_000;
  const long = (o: Partial<ExitPos> = {}): ExitPos => ({
    side: 'LONG', entry: 100, stop: 98, takeProfit: 104, liquidation: 90, openedAt: H, ...o,
  });
  const short = (o: Partial<ExitPos> = {}): ExitPos => ({
    side: 'SHORT', entry: 100, stop: 102, takeProfit: 96, liquidation: 110, openedAt: H, ...o,
  });
  const bar = (o: number, h: number, l: number, c: number, t = H): Bar => ({ t, o, h, l, c });

  // ── 순서 ────────────────────────────────────────────────
  test('한 봉에서 손절과 익절이 둘 다 닿으면 손절이다', () => {
    // OHLC로는 고가와 저가 중 무엇이 먼저였는지 알 수 없다. 모르는 것을
    // 유리하게 읽으면 그 성적표는 검증이 아니라 희망이다.
    const r = exitOnBar(long(), bar(100, 105, 97, 103), CFG);
    eq(r?.reason, 'SL');
  });

  test('청산가까지 갔으면 손절이 아니라 청산이다', () => {
    const r = exitOnBar(long(), bar(100, 101, 89, 95), CFG);
    eq(r?.reason, 'LIQUIDATION');
  });

  test('아무것도 안 닿으면 안 나간다', () => {
    eq(exitOnBar(long(), bar(100, 103, 99, 101), CFG), null);
  });

  // ── 갭 ──────────────────────────────────────────────────
  test('손절을 뛰어넘어 열리면 손절가가 아니라 시가에 체결된다', () => {
    // 밤사이 -8%로 열리면 -2% 손절은 -2%가 아니라 -8%다. 손절가에 받았다고
    // 계산하는 백테스트는 실제로 계좌를 없애는 그 차이를 통째로 지운다.
    const r = exitOnBar(long({ stop: 98 }), bar(92, 93, 91, 92), CFG);
    eq(r?.reason, 'SL');
    eq(r?.price, 92);
    eq(r?.gapped, true);
  });

  test('갭 없이 손절을 스치면 손절가 그대로', () => {
    const r = exitOnBar(long({ stop: 98 }), bar(100, 100.5, 97.5, 99), CFG);
    eq(r?.price, 98);
    eq(r?.gapped, false);
  });

  test('익절은 갭이 유리해도 걸어 둔 가격으로만 친다', () => {
    // 실제로는 더 좋게 받지만, 그 이득을 넣으면 백테스트가 실전보다
    // 좋아지는 방향으로만 어긋난다.
    const r = exitOnBar(long({ stop: null, takeProfit: 104 }), bar(108, 110, 107, 109), CFG);
    eq(r?.reason, 'TP');
    eq(r?.price, 104);
  });

  test('숏도 같은 규칙 — 위로 갭이 나면 시가에 체결', () => {
    const r = exitOnBar(short({ stop: 102, liquidation: null }), bar(107, 108, 106, 107), CFG);
    eq(r?.reason, 'SL');
    eq(r?.price, 107);
    eq(r?.gapped, true);
  });

  test('숏 익절도 걸어 둔 가격까지만', () => {
    const r = exitOnBar(short({ stop: null, takeProfit: 96 }), bar(92, 93, 90, 91), CFG);
    eq(r?.reason, 'TP');
    eq(r?.price, 96);
  });

  // ── 없는 값 ─────────────────────────────────────────────
  test('손절이 없으면 손절로 안 나간다 — 0을 손절가로 치지 않는다', () => {
    eq(exitOnBar(long({ stop: null, liquidation: null, takeProfit: null }), bar(100, 101, 1, 2), CFG), null);
    eq(exitOnBar(long({ stop: 0, liquidation: null, takeProfit: null }), bar(100, 101, 1, 2), CFG), null);
  });

  // ── 보유 시간 ───────────────────────────────────────────
  test('보유 시간이 지나면 종가로 나간다', () => {
    const r = exitOnBar(long({ stop: null, takeProfit: null, liquidation: null }),
      bar(100, 101, 99, 100.5, 73 * H), CFG);
    eq(r?.reason, 'MAX_HOLD');
    eq(r?.price, 100.5);
  });

  test('시간 청산보다 손절이 먼저다', () => {
    const r = exitOnBar(long(), bar(100, 101, 97, 100, 99 * H), CFG);
    eq(r?.reason, 'SL');
  });

  test('maxHoldHours 0이면 시간으로 안 닫는다', () => {
    const r = exitOnBar(long({ stop: null, takeProfit: null, liquidation: null }),
      bar(100, 101, 99, 100, 9999 * H), { maxHoldHours: 0 });
    eq(r, null);
  });

  // ── 시세 하나만 아는 경우 ───────────────────────────────
  test('시세를 모르면 아무것도 닫지 않는다', () => {
    // 추측한 가격으로 닫으면 그 손익이 장부에 남고 그 뒤가 전부 그 위에 쌓인다.
    eq(exitOnMark(long(), null, H, CFG), null);
    eq(exitOnMark(long(), 0, H, CFG), null);
    eq(exitOnMark(long(), NaN as any, H, CFG), null);
  });

  test('시세 하나로도 같은 규칙이 돈다', () => {
    eq(exitOnMark(long(), 97, H, CFG)?.reason, 'SL');
    eq(exitOnMark(long(), 105, H, CFG)?.reason, 'TP');
    eq(exitOnMark(long(), 89, H, CFG)?.reason, 'LIQUIDATION');
    eq(exitOnMark(long(), 100, H, CFG), null);
  });

  test('시세가 이미 손절을 지났으면 체결가는 손절가가 아니라 그 시세다', () => {
    // 97에서 알아챘는데 98에 받았다고 적으면, 실제로는 못 받는 1원을
    // 매번 벌어들이는 장부가 된다.
    const r = exitOnMark(long(), 97, H, CFG);
    assert(r?.gapped === true, '시세가 손절 너머면 걸어 둔 가격에 못 받은 것이다');
    eq(r?.price, 97);
  });

  // ── 읽지 못한 봉 값은 가격이 아니다 ──────────────────────
  //
  // 2026-12-02 실측(main 5c29f5d2, `exitOnBar` 직접 실행). 이 파일이 머리말에
  // 적은 원칙("모르는 것을 유리하게 읽으면 그 성적표는 검증이 아니라 희망이다")
  // 과 정반대로 돌고 있던 세 자리다.

  test('★ 종가를 못 읽으면 시간 청산을 하지 않는다 — null·"x"·0·음수가 체결가로 나갔다', () => {
    const past = (c: any) => exitOnBar(
      long({ stop: null, takeProfit: null, liquidation: null, openedAt: H }),
      { t: 100 * H, o: 100, h: 101, l: 99, c } as Bar, CFG);
    for (const c of [NaN, null, undefined, 'x', 0, -5]) {
      eq(past(c), null, `종가 ${String(c)}`);
    }
    // 읽을 수 있으면 그대로 닫는다 — 관문을 더한 것이 기능을 없앤 것이 아니다.
    const ok = past(100);
    eq(ok?.reason, 'MAX_HOLD');
    eq(ok?.price, 100);
  });

  test('★ 저가 0·음수가 모든 롱의 손절·청산을 발동시키지 않는다', () => {
    // `Number.isFinite(0)`은 참이고 `0 <= 손절가`도 참이다. 검증이 없으면
    // 저가를 못 읽은 봉 하나가 계좌의 모든 롱을 끊는다 (실측: `SL 95 도달`).
    for (const l of [0, -1, NaN, null]) {
      eq(exitOnBar(long({ stop: 95 }), { t: H, o: 100, h: 101, l, c: 100 } as Bar, CFG), null, `저가 ${String(l)}`);
    }
    for (const h of [0, -1, NaN, null]) {
      eq(exitOnBar(short({ stop: 105 }), { t: H, o: 100, h, l: 99, c: 100 } as Bar, CFG), null, `고가 ${String(h)}`);
    }
    // 읽을 수 있으면 손절은 그대로 걸린다.
    eq(exitOnBar(long({ stop: 95 }), bar(100, 101, 94, 96), CFG)?.reason, 'SL');
  });

  test('★ 시가를 못 읽으면 "갭 없음"으로 적지 않는다 — 확인 못 한 것을 깨끗한 체결로 세지 않는다', () => {
    const r = exitOnBar(long({ stop: 95, liquidation: null }), { t: H, o: NaN, h: 101, l: 90, c: 92 } as Bar, CFG);
    eq(r?.reason, 'SL');
    eq(r?.price, 95);          // 아는 값은 걸어 둔 가격뿐이다
    eq(r?.gapped, false);      // 갭이었다고 단정하지 않는다
    eq(r?.openUnknown, true);  // **모른다는 사실을 값으로 남긴다**
    assert(!!r && r.note.includes('시가를 읽지 못해'), r?.note ?? '');
  });

  test('★ 시가가 null 이면 0원 체결이 되지 않는다 — Number(null) === 0', () => {
    // 실측: `{"price":0,"gapped":true,"note":"… 시가 0로 갭 …"}`.
    // 롱 손절이 0원에 체결되면 그 거래의 손실이 -100%로 장부에 남는다.
    const r = exitOnBar(long({ stop: 95, liquidation: null }), { t: H, o: null, h: 101, l: 90, c: 92 } as Bar, CFG);
    eq(r?.price, 95);
    eq(r?.openUnknown, true);
  });

  test('시가를 읽을 수 있으면 갭 판정은 그대로다 — 확인된 갭은 여전히 갭이다', () => {
    const gap = exitOnBar(long({ stop: 95, liquidation: null }), bar(90, 101, 88, 92), CFG);
    eq(gap?.price, 90);
    eq(gap?.gapped, true);
    eq(gap?.openUnknown, undefined);
    const clean = exitOnBar(long({ stop: 95, liquidation: null }), bar(99, 101, 94, 96), CFG);
    eq(clean?.price, 95);
    eq(clean?.gapped, false);
    eq(clean?.openUnknown, undefined);
  });

  test('익절은 시가를 몰라도 걸어 둔 가격이다 — 유리한 쪽을 더 주지 않는다', () => {
    // 익절은 `adverse: false`로 들어간다. 갭이 유리하게 벌어져도 그 이득을
    // 계산에 넣지 않는 것이 이 파일의 규칙이고, 그것은 바뀌지 않았다.
    const r = exitOnBar(long({ stop: null, liquidation: null, takeProfit: 104 }), { t: H, o: NaN, h: 110, l: 99, c: 108 } as Bar, CFG);
    eq(r?.reason, 'TP');
    eq(r?.price, 104);
    eq(r?.openUnknown, undefined);
  });

  test('실시간 데모 경로는 그대로다 — 시세 하나는 시가·고가·저가·종가가 같다', () => {
    eq(exitOnMark(long(), 0, H, CFG), null);
    eq(exitOnMark(long(), -1, H, CFG), null);
    eq(exitOnMark(long(), NaN, H, CFG), null);
    const r = exitOnMark(long({ stop: 95, liquidation: null }), 94, H, CFG);
    eq(r?.reason, 'SL');
    eq(r?.gapped, true);       // 시세가 손절 너머면 걸어 둔 가격에 못 받은 것이다
    eq(r?.openUnknown, undefined);
  });

  // ── 봉 값은 변환하지 않는다 ──────────────────────────────
  //
  // 2026-12-02 소유자 검수에서 실측된 회귀. 첫 수정이 설정용 `pos()`를
  // 봉에도 썼고, `pos()`는 `Number()`로 **변환한다**:
  //
  //     l: true → 1 · l: [1] → 1 · l: '0x1' → 1 · h: [110] → 110
  //
  // 기준 main 의 `Number.isFinite(bar.h)`는 변환하지 않아 이 넷을 거부했다.
  // 즉 그 수정은 **기준보다 느슨했다.** 봉에는 `barPrice`(숫자 타입만)를 쓴다.

  test('★ 불리언·배열·16진수 문자열을 봉 가격으로 변환하지 않는다', () => {
    for (const l of [true, false, [1], ['1'], '0x1', '1e1', {}, () => 1]) {
      eq(exitOnBar(long({ stop: 95, takeProfit: null, liquidation: null }),
        { t: H, o: 100, h: 101, l, c: 100 } as any, CFG), null, `저가 ${String(l)}`);
    }
    for (const h of [true, [110], '0x6E', {}]) {
      eq(exitOnBar(long({ stop: null, takeProfit: 104, liquidation: null }),
        { t: H, o: 100, h, l: 99, c: 100 } as any, CFG), null, `고가 ${String(h)}`);
    }
    // 숫자는 그대로 — 기준에서 통과하던 것이 계속 통과한다.
    eq(exitOnBar(long({ stop: 95, takeProfit: null, liquidation: null }),
      bar(100, 101, 94, 100), CFG)?.reason, 'SL');
  });

  test('★ 종가가 숫자가 아니면 시간 청산 가격을 만들지 않는다', () => {
    const past = (c: any) => exitOnBar(
      long({ stop: null, takeProfit: null, liquidation: null, openedAt: H }),
      { t: 100 * H, o: 100, h: 101, l: 99, c } as any, CFG);
    // 기준 main 은 `price: true` · `price: [5]` · `price: "0x64"` 를 내보냈고,
    // 첫 수정은 그것을 `1` · `5` · `100` 이라는 **그럴듯한 숫자**로 바꿨다.
    for (const c of [true, [5], '0x64', '100', {}]) eq(past(c), null, `종가 ${String(c)}`);
    eq(past(100)?.price, 100);
  });

  test('★ 시가가 숫자가 아니면 체결가 1을 만들지 않는다 (기준 main 의 결함)', () => {
    // 기준 main: `o: true` → Number(true)===1 → 갭으로 읽어 **체결가 1**.
    // 롱 손절이 1원에 체결되면 그 거래가 −99% 로 장부에 남는다.
    const r = exitOnBar(long({ stop: 95, takeProfit: null, liquidation: null }),
      { t: H, o: true, h: 101, l: 90, c: 92 } as any, CFG);
    eq(r?.reason, 'SL');
    eq(r?.price, 95, '아는 값은 걸어 둔 가격뿐이다');
    eq(r?.openUnknown, true);
  });

  test('손절·익절·청산가는 여전히 문자열로 적어도 읽는다 — 설정의 기존 계약', () => {
    // 봉을 엄격하게 만든 것이 **설정 쪽 계약까지** 좁히지 않았는지 센다.
    eq(exitOnBar({ side: 'LONG', entry: 100, stop: '95' as any, takeProfit: null,
      liquidation: null, openedAt: H }, bar(100, 101, 94, 96), CFG)?.reason, 'SL');
    eq(exitOnBar({ side: 'LONG', entry: 100, stop: null, takeProfit: '104' as any,
      liquidation: null, openedAt: H }, bar(100, 105, 99, 104), CFG)?.reason, 'TP');
  });

  // ── 읽지 못한 **시각**도 보유 시간이 아니다 ────────────────
  //
  // 2026-12-04 실측(기준 main dc2b8625, `exitOnBar` 직접 실행). 이 파일은
  // 가격을 `barPrice`로 엄격하게 읽으면서 **시각은 날것으로 뺐다** —
  // `bar.t - p.openedAt`은 뺄셈이라 변환을 연산자가 대신 해 준다.
  //
  // 위 고정값의 `openedAt`을 `0`(1970년)에서 `H`로 바꾼 것이 이 묶음이다.
  // **단정은 하나도 바꾸지 않았다** — 불가능한 진입 시각을 적어 두었던
  // 것을 실제 시각으로 고쳤을 뿐이다.

  test('★ 진입 시각을 못 읽으면 「보유 초과」를 지어내지 않는다', () => {
    // 기준 main 실측: 아래 다섯 가지(null · true · [] · '' · '   ')가 모두
    // `MAX_HOLD price=100`(`최대 보유 72시간 초과`)을 냈다. 그 포지션은
    // 72시간을 들고 있던 것이 아니라 **진입 시각을 못 읽은 것**이다.
    const T = 1_775_000_000_000;
    for (const openedAt of [null, undefined, true, [], '', '   ', '2026-03-01T00:00:00Z']) {
      const r = exitOnBar(
        long({ stop: null, takeProfit: null, liquidation: null, openedAt: openedAt as any }),
        { t: T, o: 100, h: 101, l: 99, c: 100 } as Bar, CFG);
      eq(r, null, `openedAt ${String(openedAt)}`);
    }
  });

  test('★ 백테스트의 entryTs 센티널 0이 즉시 보유 초과가 되지 않는다', () => {
    // `backtest/engine.ts`는 `let entryTs = 0`으로 시작하고 펀딩 계산에서는
    // `entryTs > 0`으로 스스로 막는다. 청산 규칙만 막지 않아, 그 센티널이
    // 그대로 오면 `held = candle.t`(≈5만 년)가 된다. 잘못 끊긴 백테스트
    // 거래는 strategyScore → allocation 으로 흘러 **실제 자금 크기**를
    // 정한다 — 이 파일 머리말이 적어 둔 그것이다.
    const r = exitOnBar(long({ stop: null, takeProfit: null, liquidation: null, openedAt: 0 }),
      { t: 1_775_000_000_000, o: 100, h: 101, l: 99, c: 100 } as Bar, CFG);
    eq(r, null);
  });

  test('★ 봉의 시각을 못 읽으면 보유 시간을 세지 않는다', () => {
    // `o`·`h`·`l`·`c`는 `barPrice`로 읽는데 `t`만 날것이었다 — 같은 객체다.
    for (const t of [null, undefined, true, '1775000000000', 0, NaN]) {
      const r = exitOnBar(long({ stop: null, takeProfit: null, liquidation: null,
        openedAt: 1_775_000_000_000 - 73 * H }),
        { t, o: 100, h: 101, l: 99, c: 100 } as any, CFG);
      eq(r, null, `bar.t ${String(t)}`);
    }
  });

  test('★ 관문을 더한 것이 시간 청산을 없앤 것이 아니다 (대조군)', () => {
    const T = 1_775_000_000_000;
    const held = (hours: number) => exitOnBar(
      long({ stop: null, takeProfit: null, liquidation: null, openedAt: T - hours * H }),
      { t: T, o: 100, h: 101, l: 99, c: 100.5 } as Bar, CFG);
    eq(held(73)?.reason, 'MAX_HOLD', '초과하면 그대로 닫는다');
    eq(held(73)?.price, 100.5, '종가로 나간다');
    eq(held(72)?.reason, 'MAX_HOLD', '경계(=)도 그대로다');
    eq(held(71), null, '미달은 닫지 않는다');
  });

  test('★ 시각을 못 읽어도 손절·익절·청산은 그대로 걸린다', () => {
    // 시간 청산만 막는다. 보호 주문을 함께 막으면 **못 닫는 쪽**으로
    // 어긋나고, 그것은 이 수정이 없애려던 것보다 비싸다.
    const b = { t: null, o: 100, h: 106, l: 89, c: 100 } as any;
    eq(exitOnBar(long({ openedAt: null as any }), b, CFG)?.reason, 'LIQUIDATION');
    eq(exitOnBar(long({ liquidation: null, openedAt: null as any }), b, CFG)?.reason, 'SL');
    eq(exitOnBar(long({ liquidation: null, stop: null, openedAt: null as any }), b, CFG)?.reason, 'TP');
  });

  test('★ exitOnMark(실시간 데모)도 같은 답을 낸다 — 규칙이 한 벌이다', () => {
    const T = 1_775_000_000_000;
    eq(exitOnMark(long({ stop: null, takeProfit: null, liquidation: null,
      openedAt: T - 73 * H }), 100, T, CFG)?.reason, 'MAX_HOLD');
    eq(exitOnMark(long({ stop: null, takeProfit: null, liquidation: null,
      openedAt: null as any }), 100, T, CFG), null);
  });

  // 실제 PAPER 호출부에서 시각 불명인 한 포지션이 다른 포지션의 시간 청산이나
  // 보호 작업을 막지 않는지 확인한다. 거래소/DB 체결 시험이 아닌 합성 입력이다.
  for (const side of ['LONG', 'SHORT'] as const) {
    const T = 1_775_000_000_000;
    const paperPos = (id: string, openedAt: unknown, protectedStop = false): OpenPaperPos => ({
      id, symbol: 'BTCUSDT', side, fillPrice: 100, quantity: 1,
      stopLoss: protectedStop ? (side === 'LONG' ? 101 : 99) : null,
      takeProfit: null, liquidationPrice: null, openedAt: openedAt as number,
    });
    for (const [label, openedAt] of [
      ['null', null], ['boolean', true], ['array', []], ['empty', ''],
      ['whitespace', '   '], ['zero-sentinel', 0], ['numeric-string', String(T - 73 * H)],
    ] as const) {
      test(`PAPER ${side}: ${label} 시각을 보유 초과로 닫지 않고 다른 보호 작업을 계속한다`, () => {
        const positions = [
          paperPos('unknown-time', openedAt),
          paperPos('known-old', T - 73 * H),
          paperPos('protected', openedAt, true),
        ];
        const actions = planExits(positions, 100, T, { ...DEFAULT_RUNNER });
        eq(actions.length, 2);
        eq(actions[0].positionId, 'known-old');
        eq(actions[0].exitReason, 'MAX_HOLD');
        eq(actions[1].positionId, 'protected');
        eq(actions[1].exitReason, 'SL');
        eq(positions[0].openedAt, openedAt, '원본의 미확인 시각을 0으로 덮어쓰지 않는다');
      });
    }
    test(`PAPER ${side}: 72시간 경계 전후 1ms와 시간 청산 비활성 설정을 보존한다`, () => {
      for (const [delta, expected] of [[-1, 0], [0, 1], [1, 1]]) {
        const actions = planExits([paperPos('boundary', T - 72 * H - delta)], 100, T,
          { ...DEFAULT_RUNNER });
        eq(actions.length, expected);
        if (expected) eq(actions[0].exitReason, 'MAX_HOLD');
      }
      eq(planExits([paperPos('disabled', T - 73 * H)], 100, T,
        { ...DEFAULT_RUNNER, maxHoldHours: 0 }).length, 0);
    });
    test(`PAPER ${side}: 현재 시각 미확인도 시간 청산만 보류하고 손절은 유지한다`, () => {
      for (const now of [null, undefined, true, String(T), 0, NaN, Infinity]) {
        const actions = planExits([
          paperPos('time-only', T - 73 * H), paperPos('protected', T - H, true),
        ], 100, now as number, { ...DEFAULT_RUNNER });
        eq(actions.length, 1);
        eq(actions[0].positionId, 'protected');
        eq(actions[0].exitReason, 'SL');
      }
    });
  }

  // ══ 같은 판단이 두 곳에 있다 — 둘을 서로 재 본다 ═══════════════
  //
  // `paperExecution.checkExitTrigger` 는 이 파일의 `exitOnBar` 와 같은 일을
  // 한다(청산 → 손절 → 익절). 그런데 가격 칸을 날것으로 비교해서, **값이
  // 아니라 「구하지 못했다」는 표식인 `0` · `-1` · `null` 을 가격으로 읽었다.**
  // 2026-12-09 실측(고치기 전):
  //
  //     liquidationPrice 0 · -1 · null  → SHORT 가 LIQUIDATION
  //     stopLoss         0 · -1         → SHORT 가 SL
  //     takeProfit       0 · -1         → LONG  이 TP
  //
  // 같은 입력에 `exitOnBar` 는 전부 「안 걸림」이다. 호환 helper도 그 판정에
  // 위임하고 아래 시험이 두 경로를 서로 잰다. 설정 가격의 숫자 문자열 허용과
  // 봉 가격의 엄격한 숫자 판독은 서로 다른 기존 계약이므로 함께 보존한다.
  {
    // 각 줄이 **한 칸만** 비정상이 되게, 나머지 두 칸은 이 봉에 절대 안 걸리는
    // 값으로 둔다. 봉은 high 101 / low 99, 진입 100.
    const BAR = { high: 101, low: 99, last: 100 };
    const SAFE = {
      LONG: { liquidationPrice: 50, stopLoss: 50, takeProfit: 500 },
      SHORT: { liquidationPrice: 500, stopLoss: 500, takeProfit: 1 },
    } as const;
    const fill = (side: 'LONG' | 'SHORT', over: Record<string, unknown> = {}): PaperFill => ({
      side, entryPrice: 100, fillPrice: 100, quantity: 1, notional: 100,
      leverage: 10, margin: 10, entryFee: 0.04, ...SAFE[side], ...over,
    } as PaperFill);
    const posOf = (side: 'LONG' | 'SHORT', over: Partial<ExitPos> = {}): ExitPos => ({
      side, entry: 100, stop: SAFE[side].stopLoss, takeProfit: SAFE[side].takeProfit,
      liquidation: SAFE[side].liquidationPrice, openedAt: H, ...over,
    });
    const BAD = [0, -1, null, undefined, NaN] as unknown[];

    test('★ 세 칸이 정상이면 이 봉에서는 아무것도 걸리지 않는다 (대조군)', () => {
      eq(checkExitTrigger(fill('LONG'), BAR), null);
      eq(checkExitTrigger(fill('SHORT'), BAR), null);
    });

    test('★ 구하지 못한 청산가·손절·익절은 체결을 만들지 않는다', () => {
      const bad: string[] = [];
      for (const side of ['LONG', 'SHORT'] as const) {
        for (const field of ['liquidationPrice', 'stopLoss', 'takeProfit'] as const) {
          for (const v of BAD) {
            const r = checkExitTrigger(fill(side, { [field]: v }), BAR);
            if (r != null) bad.push(`${side} ${field}=${String(v)} → ${r}`);
          }
        }
      }
      assert(bad.length === 0, bad.join(' | '));
    });

    test('★ 같은 청산 입력에 두 경로가 같은 답을 낸다 — 다시 갈리지 않는다', () => {
      const bad: string[] = [];
      for (const side of ['LONG', 'SHORT'] as const) {
        for (const v of BAD) {
          const a = checkExitTrigger(fill(side, { liquidationPrice: v }), BAR);
          const b = exitOnBar(posOf(side, { liquidation: v as number }),
            bar(100, 101, 99, 100), CFG);
          const bReason = b ? b.reason : null;
          if (a !== bReason) bad.push(`${side} liq=${String(v)}: checkExitTrigger=${String(a)} vs exitOnBar=${String(bReason)}`);
        }
      }
      assert(bad.length === 0, bad.join(' | '));
    });

    test('★ 정상 값은 그대로 걸린다 — 막는 쪽으로 과하게 가지 않았다', () => {
      eq(checkExitTrigger(fill('SHORT', { liquidationPrice: 101 }), BAR), 'LIQUIDATION');
      eq(checkExitTrigger(fill('LONG', { liquidationPrice: 99 }), BAR), 'LIQUIDATION');
      eq(checkExitTrigger(fill('SHORT', { stopLoss: 101 }), BAR), 'SL');
      eq(checkExitTrigger(fill('LONG', { stopLoss: 99 }), BAR), 'SL');
      eq(checkExitTrigger(fill('SHORT', { takeProfit: 99 }), BAR), 'TP');
      eq(checkExitTrigger(fill('LONG', { takeProfit: 101 }), BAR), 'TP');
    });

    test('★ 설정 가격의 숫자 문자열은 기존처럼 청산·손절·익절에 쓰인다', () => {
      for (const side of ['LONG', 'SHORT'] as const) {
        for (const field of ['liquidationPrice', 'stopLoss', 'takeProfit'] as const) {
          const hit = field === 'takeProfit'
            ? (side === 'LONG' ? 101 : 99) : (side === 'LONG' ? 99 : 101);
          const reason = field === 'liquidationPrice' ? 'LIQUIDATION' : field === 'stopLoss' ? 'SL' : 'TP';
          eq(checkExitTrigger(fill(side, { [field]: String(hit) }), BAR), reason,
            `${side} ${field}: 설정 가격과 봉 가격의 읽기 계약을 섞지 않는다`);
        }
        eq(checkExitTrigger(fill(side, {
          liquidationPrice: '100', stopLoss: '100', takeProfit: '100',
        }), BAR), 'LIQUIDATION', '동시에 닿으면 숫자 문자열에서도 청산을 먼저 본다');
      }
    });

    test('★ 숫자로 바꿀 수 있어도 비숫자 봉은 체결 근거가 아니다', () => {
      for (const side of ['LONG', 'SHORT'] as const) {
        const hit = side === 'LONG' ? { liquidationPrice: 99 } : { liquidationPrice: 101 };
        for (const value of [true, false, '99', '101', [99], {}, '0x1', Infinity, -Infinity]) {
          for (const field of ['high', 'low'] as const) {
            eq(checkExitTrigger(fill(side, hit), { ...BAR, [field]: value } as any), null,
              `${side} ${field}=${String(value)}: 봉은 변환하지 않는다`);
          }
        }
      }
    });

    test('★ 봉을 못 읽으면 아무것도 판정하지 않는다 — 모르는 봉으로 청산을 적지 않는다', () => {
      const bad: string[] = [];
      for (const side of ['LONG', 'SHORT'] as const) {
        // 걸릴 수밖에 없는 값을 넣어 두고 봉만 망가뜨린다
        const hit = side === 'LONG' ? { liquidationPrice: 99 } : { liquidationPrice: 101 };
        for (const v of BAD) {
          for (const key of ['high', 'low'] as const) {
            const r = checkExitTrigger(fill(side, hit), { ...BAR, [key]: v } as any);
            if (r != null) bad.push(`${side} bar.${key}=${String(v)} → ${r}`);
          }
        }
      }
      assert(bad.length === 0, bad.join(' | '));
    });
  }

  // ── 방향을 못 읽으면 닫지 않는다 ─────────────────────────
  //
  // 예전 판정은 `'SHORT'` 가 아닌 **모든 값을 롱**으로 읽었다. 숏의
  // 손절·청산가는 진입가보다 **위**에 있으므로 롱 부등호(`저가 <= 청산가`)는
  // 숏이 이익 구간일 때조차 참이다 — 기준 SHA `b1032e91` 코드에 직접 돌려
  // 본 값(숏 진입 100 · 손절 105 · 익절 90 · 청산 112 · 현재가 97):
  //
  //   side 'SHORT'  -> null (옳다)
  //   side 'short' · 'Short' · 'SELL' · '' · null · undefined · 0
  //                 -> LIQUIDATION @ 97 「청산가 112 도달」
  //
  // **이익 중인 숏이 청산으로 닫히고 그 체결이 모의 장부에 남았다.**
  test('★ 방향을 못 읽으면 닫지 않는다 — 이익 중인 숏을 청산으로 적지 않는다', () => {
    const shortPos = (side: unknown): ExitPos => ({
      side, entry: 100, stop: 105, takeProfit: 90, liquidation: 112, openedAt: H,
    } as any);
    const bad: string[] = [];

    // 방향을 **모르는** 값: 닫지 않는다
    for (const side of ['SELL', 'BUY', '', '  ', 'longg', null, undefined, 0, 1, true, [], {}] as unknown[]) {
      const hit = exitOnMark(shortPos(side), 97, H + 1000, CFG);
      if (hit !== null) {
        bad.push(`side=${String(JSON.stringify(side))}: ${hit.reason} @ ${hit.price} — 닫으면 안 된다`);
      }
    }

    // 같은 값을 **다르게 적은 것**은 읽는다 — 'SHORT' 와 똑같이 판정돼야 한다
    const canon = exitOnMark(shortPos('SHORT'), 97, H + 1000, CFG);
    eq(canon, null, '대조군: 이익 중인 숏은 닫히지 않는다');
    for (const side of ['short', 'Short', ' SHORT ', 'sHoRt'] as string[]) {
      const hit = exitOnMark(shortPos(side), 97, H + 1000, CFG);
      if (hit !== null) bad.push(`side='${side}': ${hit.reason} — 'SHORT' 와 같아야 한다`);
    }
    // 그리고 숏이 **실제로 손절에 닿으면** 표기가 달라도 닫힌다 (관문이 전부를 막은 것이 아니다)
    for (const side of ['SHORT', 'short', ' Short '] as string[]) {
      const hit = exitOnMark(shortPos(side), 106, H + 1000, CFG);
      if (hit?.reason !== 'SL') bad.push(`side='${side}' 현재가 106: ${hit?.reason ?? 'null'} — SL 이어야 한다`);
    }
    // 롱도 대소문자만 다른 표기를 읽는다
    for (const side of ['long', 'LONG', ' Long '] as string[]) {
      const hit = exitOnMark({ side, entry: 100, stop: 98, takeProfit: 104, liquidation: 90, openedAt: H } as any,
        97, H + 1000, CFG);
      if (hit?.reason !== 'SL') bad.push(`롱 side='${side}' 현재가 97: ${hit?.reason ?? 'null'} — SL 이어야 한다`);
    }
    assert(bad.length === 0, bad.join('\n  '));
  });

  test('★ exitSide — 표기 차이는 읽고, 모르는 값은 null 이다', () => {
    const bad: string[] = [];
    for (const [v, want] of [
      ['LONG', 'LONG'], ['long', 'LONG'], [' Long ', 'LONG'], ['\tLONG\n', 'LONG'],
      ['SHORT', 'SHORT'], ['short', 'SHORT'], [' sHoRt ', 'SHORT'],
    ] as Array<[string, string]>) {
      const got = exitSide(v);
      if (got !== want) bad.push(`exitSide(${JSON.stringify(v)}) = ${String(got)} ≠ ${want}`);
    }
    // 주문 표기(BUY|SELL)를 포지션 방향으로 **옮기지 않는다** — 지어내는 것이다
    for (const v of ['BUY', 'SELL', 'buy', 'sell', 'LONGG', 'SHORTS', '', ' ', null, undefined,
                     0, 1, -1, NaN, true, false, [], ['LONG'], {}] as unknown[]) {
      const got = exitSide(v);
      if (got !== null) bad.push(`exitSide(${String(JSON.stringify(v))}) = ${String(got)} — null 이어야 한다`);
    }
    assert(bad.length === 0, bad.join('\n  '));
  });


  // ── 방향 표기가 돈을 뒤집던 것 ─────────────────────────────
  //
  // `paperExecution` 의 세 자리가 `side === 'LONG'` 글자 비교였다. 그 글자와
  // 다른 모든 값이 숏으로 읽혔고, `paperStore.closePaperPosition` 은
  // `side: pos.side` 로 DB 값을 날것으로 넘긴다(`paperStore.ts:209`).
  // `paper_positions.side` 에는 CHECK 가 없다(`010_paper_trading.sql:14`).
  //
  // 기준 SHA `b1032e91` 에서 실행 — 롱 진입 100 을 110 에 닫는다(실제 +10):
  //
  //   side 'LONG'                     -> realizedPnl +10 · 미실현 +10 · 슬리피지 101
  //   side 'long' · 'Long' · ' LONG '  -> realizedPnl -10 · 미실현 -10 · 슬리피지  99
  //
  // 이익이 손실로 **모의 장부와 계좌 잔고에** 적히고, 진입 슬리피지는
  // 유리한 쪽으로 붙는다(그 함수 머리말이 막으려는 낙관 편향 그대로다).
  test('★ 방향 표기만 달라도 손익 부호가 뒤집히지 않는다', () => {
    const fill = (side: unknown): PaperFill => ({
      side, entryPrice: 100, fillPrice: 100, quantity: 1, notional: 100,
      leverage: 1, margin: 100, entryFee: 0, liquidationPrice: 50,
    } as any);
    const bad: string[] = [];

    // 롱: 110 에 닫으면 +10 이어야 한다
    for (const side of ['LONG', 'long', 'Long', ' LONG ', '\tlong\n'] as string[]) {
      const c = computeClose(fill(side), 110, 'TP', { feeRatePct: 0 });
      if (c.realizedPnl !== 10) bad.push(`롱 side='${side}' 실현손익 ${c.realizedPnl} ≠ +10`);
      const u = unrealizedPnl(fill(side), 110);
      if (u.pnl !== 10) bad.push(`롱 side='${side}' 미실현 ${u.pnl} ≠ +10`);
      // 진입 슬리피지는 **불리한 쪽**이다 — 롱은 더 비싸게 산다
      const sl = applySlippage(100, side as any, 1);
      if (sl !== 101) bad.push(`롱 side='${side}' 슬리피지 ${sl} ≠ 101 (유리한 쪽으로 붙었다)`);
    }

    // 숏: 110 에 닫으면 -10 이어야 한다 (대조군 — 숏 판정이 깨지지 않았다)
    for (const side of ['SHORT', 'short', ' Short '] as string[]) {
      const c = computeClose(fill(side), 110, 'SL', { feeRatePct: 0 });
      if (c.realizedPnl !== -10) bad.push(`숏 side='${side}' 실현손익 ${c.realizedPnl} ≠ -10`);
      const sl = applySlippage(100, side as any, 1);
      if (sl !== 99) bad.push(`숏 side='${side}' 슬리피지 ${sl} ≠ 99`);
    }
    assert(bad.length === 0, bad.join('\n  '));
  });

  // **아직 못 고친 절반을 시험으로 못 박는다.**
  //
  // `'SELL'` · `''` · `null` 처럼 **방향을 아예 모르는** 값은 이 세 함수가
  // 거부할 수 없다 — `computeClose` 는 `PaperClose` 를 반드시 돌려주고,
  // 거부는 호출부가 해야 한다(`paperStore` 가 `entryFee` 를 그렇게 막는다).
  // 그 파일은 열린 PR #379 · #380 이 잡고 있다. 지금 동작은 **숏과 같다** —
  // 바뀌지 않았다는 것을 적어 두어, 누가 고칠 때 이 줄이 먼저 빨개진다.
  test('★ 방향을 아예 모르는 값은 아직 숏으로 계산된다 (호출부 점유 · 미해결 기록)', () => {
    const fill = (side: unknown): PaperFill => ({
      side, entryPrice: 100, fillPrice: 100, quantity: 1, notional: 100,
      leverage: 1, margin: 100, entryFee: 0, liquidationPrice: 50,
    } as any);
    for (const side of ['SELL', 'BUY', '', null, undefined, 0] as unknown[]) {
      eq(computeClose(fill(side), 110, 'SL', { feeRatePct: 0 }).realizedPnl, -10,
        `side=${String(JSON.stringify(side))} 가 숏과 다른 답을 냈다 — 이 시험을 고치기 전에 호출부 거부를 먼저 넣어야 한다`);
    }
  });

}
