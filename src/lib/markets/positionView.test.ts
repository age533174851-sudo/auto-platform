// src/lib/markets/positionView.test.ts
//
// 막으려는 사고:
//  1. 청산가 0을 '0달러에 청산'으로 그려 즉시 청산 직전처럼 보이는 것
//     — 실제로는 청산가가 없다는 뜻이라 정반대다
//  2. 증거금을 추정해 놓고 거래소가 준 값인 척하는 것
//  3. 분모가 0인데 나눠서 수익률이 ∞%로 나가는 것 — 대박으로 읽힌다
//  4. 값을 못 받았는데 0으로 그려 '손익 0'처럼 보이는 것
import { test, assert, eq } from '../../test/harness';
import { derivePosition, closeSideFor, readFuturesPositions, heldSymbolsOf } from './positionView';
import { readFileSync, existsSync } from 'node:fs';

const near = (a: number | null, b: number, eps = 1e-6) =>
  a != null && Math.abs(a - b) < eps;

export function runPositionViewTests() {
  console.log('[포지션 카드 — 청산가]');

  test('청산가 0은 없음이지 0원이 아니다', () => {
    const v = derivePosition({ liquidationPrice: 0, amount: 1, entryPrice: 100 });
    eq(v.liq, null, '0을 그대로 두면 즉시 청산 직전처럼 보인다');
  });

  test('청산가가 있으면 그대로', () => {
    eq(derivePosition({ liquidationPrice: 63980.18 }).liq, 63980.18);
  });

  test('청산가를 못 받으면 null', () => {
    eq(derivePosition({}).liq, null);
    eq(derivePosition({ liquidationPrice: 'abc' }).liq, null);
  });

  console.log('[포지션 카드 — 증거금]');

  test('거래소가 준 값을 우선한다', () => {
    const v = derivePosition({ amount: 1, entryPrice: 1000, leverage: 10, isolatedMargin: 111 });
    eq(v.margin, 111);
    eq(v.marginEstimated, false);
  });

  test('없으면 명목가÷배율로 추정하고 추정임을 알린다', () => {
    const v = derivePosition({ amount: 1, entryPrice: 1000, leverage: 10 });
    assert(near(v.margin, 100), String(v.margin));
    eq(v.marginEstimated, true, '추정을 거래소 값인 척하면 안 된다');
  });

  test('배율을 모르면 추정하지 않는다', () => {
    const v = derivePosition({ amount: 1, entryPrice: 1000 });
    eq(v.margin, null);
    eq(v.marginEstimated, false);
  });

  test('거래소가 0을 주면 추정으로 넘어간다', () => {
    const v = derivePosition({ amount: 1, entryPrice: 1000, leverage: 4, isolatedMargin: 0 });
    assert(near(v.margin, 250), String(v.margin));
    eq(v.marginEstimated, true);
  });

  console.log('[포지션 카드 — 수익률]');

  test('수익률은 증거금 대비다', () => {
    const v = derivePosition({ amount: 1, entryPrice: 1000, leverage: 10, unrealizedPnl: 5 });
    assert(near(v.roi, 5), String(v.roi));   // 5 / 100 = 5%
  });

  test('분모가 없으면 계산하지 않는다', () => {
    // ∞%가 화면에 나가면 사용자는 그걸 대박으로 읽는다
    eq(derivePosition({ unrealizedPnl: 5 }).roi, null);
    eq(derivePosition({ amount: 1, entryPrice: 0, leverage: 10, unrealizedPnl: 5 }).roi, null);
  });

  test('손익을 못 받으면 수익률도 없다', () => {
    eq(derivePosition({ amount: 1, entryPrice: 1000, leverage: 10 }).roi, null);
  });

  test('손실도 그대로 나온다', () => {
    const v = derivePosition({ amount: 1, entryPrice: 1000, leverage: 10, unrealizedPnl: -20 });
    assert(near(v.roi, -20), String(v.roi));
  });

  console.log('[포지션 카드 — 나머지]');

  test('손익을 못 받으면 0이 아니라 null', () => {
    eq(derivePosition({ amount: 1 }).pnl, null, '0으로 두면 본전처럼 보인다');
  });

  test('방향과 수량', () => {
    eq(derivePosition({ amount: 2 }).side, 'LONG');
    eq(derivePosition({ amount: -2 }).side, 'SHORT');
    eq(derivePosition({ amount: -2 }).qty, 2);
  });

  test('교차/격리를 구분한다', () => {
    eq(derivePosition({ marginType: 'isolated' }).isolated, true);
    eq(derivePosition({ marginType: 'cross' }).isolated, false);
    eq(derivePosition({}).isolated, false, '모르면 교차로 본다 — 더 위험한 쪽');
  });

  test('바이낸스의 unRealizedProfit 철자도 받는다', () => {
    eq(derivePosition({ unRealizedProfit: 7 }).pnl, 7);
  });

  console.log('[포지션 카드 — 청산 방향]');

  test('롱은 팔아서 닫고 숏은 사서 닫는다', () => {
    // 반대로 잡으면 청산이 아니라 포지션이 두 배가 된다
    eq(closeSideFor('LONG'), 'SELL');
    eq(closeSideFor('SHORT'), 'BUY');
  });

  test('카드가 읽는 방향과 청산 방향이 어긋나지 않는다', () => {
    const long = derivePosition({ amount: 1.5 });
    const short = derivePosition({ amount: -1.5 });
    eq(closeSideFor(long.side), 'SELL');
    eq(closeSideFor(short.side), 'BUY');
  });

  test('명목가는 진입가 기준', () => {
    assert(near(derivePosition({ amount: -3, entryPrice: 100 }).notional, 300));
    eq(derivePosition({ amount: 3 }).notional, null);
  });

  console.log('[포지션 카드 — 방향을 어디서 읽는가]');

  test('Gate처럼 수량이 절대값으로 와도 side 필드가 있으면 숏이다', () => {
    // 실제로 났던 사고다. Gate 라우트가 `Math.abs()`로 수량을 실어 보냈고,
    // 이 함수는 부호에서 방향을 뽑았다 — 그래서 **모든 Gate 숏이 롱으로**
    // 표시됐다. 그리고 방향이 뒤집히자 손절 조회가 반대편을 뒤져
    // "손절 없음"이 됐고, 청산가 경고문도 반대로 계산됐다.
    const v = derivePosition({
      symbol: 'BTCUSDT', side: 'SHORT', amount: 0.9748,
      entryPrice: 64071.1, liquidationPrice: 76579.2,
    });
    eq(v.side, 'SHORT');
    eq(v.sideKnown, true);
    eq(v.sideSource, 'field');
    eq(v.sideConflict, null, '청산가가 진입가 위이므로 숏과 일치한다');
    eq(closeSideFor(v.side), 'BUY', '숏은 사서 닫는다');
  });

  test('side 필드가 없으면 예전처럼 부호로 판정한다', () => {
    eq(derivePosition({ amount: 1.5 }).sideSource, 'sign');
    eq(derivePosition({ amount: -1.5 }).side, 'SHORT');
    eq(derivePosition({ amount: -1.5 }).sideKnown, true);
  });

  test('수량 0이고 방향 필드도 없으면 방향을 모른다', () => {
    const v = derivePosition({ amount: 0 });
    eq(v.sideKnown, false, '모르는 것을 안다고 하지 않는다');
    eq(v.sideSource, 'none');
  });

  test('FLAT·BOTH는 방향이 아니다', () => {
    eq(derivePosition({ side: 'FLAT', amount: 0 }).sideKnown, false);
    eq(derivePosition({ positionSide: 'BOTH', amount: 0 }).sideKnown, false);
  });

  test('양수는 진술이 아니다 — 필드가 SHORT면 SHORT다', () => {
    // 어떤 어댑터는 수량을 절대값으로 보낸다. 그때 양수는 '롱이다'가 아니라
    // '부호가 지워졌다'이다. 이걸 모순으로 세면 그런 거래소의 모든 숏
    // 포지션에서 청산 버튼이 막힌다 — 못 닫는 것은 사고다.
    const v = derivePosition({ side: 'SHORT', amount: 1.5 });
    eq(v.side, 'SHORT');
    eq(v.sideKnown, true);
    eq(v.sideConflict, null);
  });

  test('음수는 진술이다 — LONG인데 음수면 진짜 모순이다', () => {
    // 롱에 -0.97을 보내는 거래소는 없다. 이건 어느 한쪽이 확실히 틀렸다.
    const v = derivePosition({ side: 'LONG', amount: -1.5 });
    eq(v.sideKnown, false);
    assert(v.sideConflict != null, '어긋난 사실을 들고 나간다');
  });

  test('청산가가 방향과 반대 모양이면 어긋남으로 잡는다', () => {
    // 숏인데 청산가가 진입가 아래 — 롱의 모양이다. 둘 중 하나는 틀렸고,
    // 어느 쪽인지 모르는 채로 청산 버튼을 누르게 두면 안 된다.
    const v = derivePosition({
      side: 'SHORT', amount: -1, entryPrice: 64000, liquidationPrice: 50000,
    });
    eq(v.sideKnown, false);
    assert(String(v.sideConflict).includes('LONG'));
  });

  test('교차마진의 청산가 0은 어긋남이 아니다', () => {
    // 교차는 청산가를 0/없음으로 준다. 그걸 모순으로 세면 교차 포지션마다
    // 가짜 경고가 뜨고, 곧 아무도 경고를 안 읽는다.
    const v = derivePosition({
      side: 'LONG', amount: 1, entryPrice: 64000, liquidationPrice: 0,
    });
    eq(v.sideConflict, null);
    eq(v.sideKnown, true);
  });

  // ── 수가 아닌 것을 수량으로 읽지 않는다 ──────────────────────────
  //
  // 막으려는 사고: **지어낸 수량이 실제 청산 주문에 실리는 것.**
  //
  // `/api/binance/futures/account` 는 Gate 계약 배수를 못 읽으면
  // `amount: null` 을 보내면서 "못 읽으면 null이다"라고 적어 뒀다. 그런데
  // 이 파일의 지역 헬퍼가 그 null 을 0으로 접었고, boolean·배열·16진
  // 글자는 **양수**로 접었다 — 아래 값들은 전부 실행으로 확인한 것이다.
  console.log('[포지션 카드 — 수량을 못 읽으면 수량이 아니다]');

  const UNREADABLE: Array<[string, any]> = [
    ['null (Gate 계약 배수를 못 읽음 — 라우트가 일부러 보내는 값)', null],
    ['undefined (칸 자체가 없음)', undefined],
    ["'' (빈 문자열)", ''],
    ["'  ' (공백만)", '  '],
    ['true (boolean)', true],
    ['false (boolean)', false],
    ['[] (빈 배열)', []],
    ["['2'] (한 칸 배열 — 예전에는 2였다)", ['2']],
    ["'0x10' (16진 — 예전에는 16이었다)", '0x10'],
    ["'0b11' (2진)", '0b11'],
    ["'abc' (글자)", 'abc'],
    ['{} (객체)', {}],
    ['NaN', NaN],
    ['Infinity', Infinity],
  ];

  test('못 읽은 수량은 양수가 되지 않는다 — 청산 버튼의 수량 관문에 걸린다', () => {
    for (const [label, amount] of UNREADABLE) {
      const v = derivePosition({
        symbol: 'BTCUSDT', side: 'LONG', amount,
        entryPrice: 50000, markPrice: 50100, leverage: 10,
        liquidationPrice: 45000, unrealizedPnl: 12.5,
        marginType: 'isolated', isolatedMargin: 4900,
      });
      // BottomDock 의 청산 관문은 `!Number.isFinite(qty) || qty <= 0` 이다.
      // 양수가 되면 그 관문을 통과해 **거래소로 나간다.**
      assert(!(v.qty > 0), `amount=${label} 가 양수 수량 ${v.qty} 가 되었습니다`);
      eq(v.notional, 0, `amount=${label} 의 명목가`);
    }
  });

  test('못 읽은 수량에서 방향을 부호로 지어내지 않는다', () => {
    // 부호가 없으면 `sideSource` 는 'none' 이다. 예전에는 `true` 가 +1 이라
    // 'sign' 으로 적혔다 — 읽은 적 없는 부호를 근거로 적은 것이다.
    const v = derivePosition({ symbol: 'X', amount: true, entryPrice: 50000 });
    eq(v.sideSource, 'none');
    eq(v.sideKnown, false);
  });

  test('읽을 수 있는 수량은 그대로 읽는다 — 관문이 정상 포지션을 막지 않는다', () => {
    const CASES: Array<[any, number, 'LONG' | 'SHORT']> = [
      [0.98, 0.98, 'LONG'],
      [-0.98, 0.98, 'SHORT'],
      ['0.98', 0.98, 'LONG'],
      ['-0.98', 0.98, 'SHORT'],
      ['+2', 2, 'LONG'],
      ['.5', 0.5, 'LONG'],
      ['1e1', 10, 'LONG'],
      [0.9800000000000001, 0.9800000000000001, 'LONG'],
    ];
    for (const [amount, qty, side] of CASES) {
      const v = derivePosition({ symbol: 'X', amount, entryPrice: 100 });
      eq(v.qty, qty, `amount=${JSON.stringify(amount)} 의 수량`);
      eq(v.side, side, `amount=${JSON.stringify(amount)} 의 방향`);
      eq(v.sideKnown, true, `amount=${JSON.stringify(amount)} 의 방향 확정`);
    }
  });

  test('수량 0은 "없음"이지 "못 읽음"이 아니다 — 둘을 같게 취급하지 않는다', () => {
    // 0 은 거래소가 실제로 말한 값이다. 방향을 말할 수 없는 것은 맞지만,
    // 그건 읽기 실패가 아니라 포지션이 없다는 진술이다.
    const v = derivePosition({ symbol: 'X', amount: 0, entryPrice: 100 });
    eq(v.qty, 0);
    eq(v.sideSource, 'none');
  });

  test('같은 looseness 가 있던 나머지 칸도 정본을 쓴다', () => {
    const v = derivePosition({
      symbol: 'X', side: 'LONG', amount: 1,
      entryPrice: true, markPrice: '', leverage: '0x10',
      unrealizedPnl: '', isolatedMargin: true,
    });
    eq(v.entry, null, 'entryPrice:true 를 1 로 읽지 않는다');
    eq(v.mark, null, "markPrice:'' 를 0 으로 읽지 않는다");
    eq(v.leverage, null, "leverage:'0x10' 을 16 으로 읽지 않는다");
    // 0 으로 적으면 화면에서 **본전**처럼 보인다 — 읽은 적 없는 사실이다.
    eq(v.pnl, null, "unrealizedPnl:'' 를 0 으로 읽지 않는다");
    eq(v.roi, null, '분모도 분자도 모르면 수익률을 적지 않는다');
  });

  // ── 배선 ──────────────────────────────────────────────────────
  //
  // 위 판정은 `positionView.ts` 안에서만 참이면 소용이 없다. 실제로
  // **청산 주문을 막는 관문은 BottomDock 에 있다.** 그 관문이 사라지면
  // 이 수정은 아무것도 지키지 않으므로, 둘을 함께 붙들어 둔다.
  const codeOf = (path: string): string => {
    assert(existsSync(path), `${path} 를 읽지 못했습니다 — 통과로 적지 않습니다`);
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
  };

  test('이 파일은 수 읽기 정본을 쓴다 — 지역 사본을 다시 만들지 않는다', () => {
    const code = codeOf('src/lib/markets/positionView.ts');
    assert(
      code.includes("import { positionAmountOrNull } from '@/lib/engine/closeEvidence'"),
      '정본 import 가 사라졌습니다',
    );
    assert(
      !/Number\.isFinite\(Number\(/.test(code),
      '지역 수 읽기 사본이 다시 생겼습니다 — 같은 판정이 두 곳에 있으면 갈린다',
    );
  });

  test('청산 버튼의 수량·방향 관문이 화면에 살아 있다', () => {
    const code = codeOf('src/components/terminal/BottomDock.tsx');
    assert(
      code.includes('if (!Number.isFinite(qty) || qty <= 0) {'),
      '청산 전 수량 관문이 사라졌습니다',
    );
    assert(
      code.includes('if (!v.sideKnown) {'),
      '청산 전 방향 관문이 사라졌습니다',
    );
    assert(
      code.includes('quantity: qty, reduceOnly: true,'),
      '청산 주문이 더 이상 derivePosition 의 수량을 쓰지 않습니다 — 관문이 비켜 갔습니다',
    );
  });

  // ── 포지션 목록을 못 읽은 것은 「포지션 없음」이 아니다 ─────────────
  //
  // 막으려는 사고: **살아 있는 손절을 「포지션 없는 보호 주문 — 취소하세요」로
  // 적는 것.** `/api/binance/futures/account` 는 포지션 조회가 실패하면
  // `positions: []` 를 보냈고(깃발 없음), Gate 는 `positionsReadable: false`
  // 를 보냈지만 화면이 그 깃발을 읽지 않았다. 그래서 조회 실패가
  //   · 포지션 탭: 「열린 포지션이 없습니다」
  //   · 고아 보호주문 경고: 「포지션 없는 보호 주문 N건 … 아래 목록에서 취소하세요」
  //   · 현물 vs 선물: 「선물 포지션 없음」 · 반쪽 순노출
  // 로 그려졌다.
  console.log('[선물 포지션 — 못 읽은 목록은 빈 목록이 아니다]');

  test('계좌를 아직 못 받았으면 목록을 모른다', () => {
    eq(readFuturesPositions(null).rows, null);
    eq(readFuturesPositions(undefined).rows, null);
  });

  test('positionsReadable:false 면 빈 배열이 와도 목록을 모른다 (Gate·Binance 공통 깃발)', () => {
    const r = readFuturesPositions({ positions: [], positionsReadable: false, positionMsg: '포지션 조회 실패: timeout' });
    eq(r.rows, null, '조회 실패가 빈 목록으로 읽혔습니다');
    assert(r.reason.includes('포지션 조회 실패: timeout'), '거래소가 준 사유가 사라졌습니다: ' + r.reason);
    assert(r.reason.includes('없다는 뜻이 아닙니다'), r.reason);
  });

  test('positions 가 배열이 아니면 목록을 모른다', () => {
    eq(readFuturesPositions({ positions: null }).rows, null);
    eq(readFuturesPositions({ positions: { code: -1021 } }).rows, null);
    eq(readFuturesPositions({}).rows, null);
  });

  test('읽었으면 그대로 돌려준다 — 진짜 0건은 0건이다', () => {
    const empty = readFuturesPositions({ positions: [], positionsReadable: true });
    assert(Array.isArray(empty.rows) && empty.rows.length === 0, '읽은 빈 목록이 사라졌습니다');
    // 깃발이 없는 예전 응답도 배열이면 읽은 것으로 본다 (깃발 false 만 실패다)
    const legacy = readFuturesPositions({ positions: [{ symbol: 'BTCUSDT', amount: 0.1 }] });
    eq(legacy.rows?.length, 1);
  });

  test('보유 종목 집합 — 수량 0 은 보유가 아니고, 수량·종목을 못 읽은 줄이 있으면 집합을 모른다', () => {
    const s = heldSymbolsOf([
      { symbol: 'btcusdt', amount: '0.1' },
      { symbol: 'ETHUSDT', amount: -2 },
      { symbol: 'SOLUSDT', amount: 0 },
    ]);
    assert(s != null && s.has('BTCUSDT') && s.has('ETHUSDT') && !s.has('SOLUSDT'), String(s && [...s]));
    eq(heldSymbolsOf(null), null, '목록을 모르면 보유 종목도 모른다');
    // 예전 식 `Math.abs(Number(p?.amount ?? 0)) > 0` 은 이 줄을 「보유 없음」으로 읽었다
    eq(heldSymbolsOf([{ symbol: 'BTCUSDT', amount: 'abc' }]), null, '못 읽은 수량이 보유 없음이 됐습니다');
    eq(heldSymbolsOf([{ symbol: 'BTCUSDT', amount: null }]), null);
    eq(heldSymbolsOf([{ amount: 1 }]), null, '종목을 모르는 줄이 무시됐습니다 — 그 줄이 찾는 종목일 수 있다');
    eq(heldSymbolsOf([null as any]), null);
  });

  test('화면이 정본을 쓴다 — 포지션 탭·고아 경고·현물 vs 선물', () => {
    const code = codeOf('src/components/terminal/BottomDock.tsx');
    assert(
      !code.includes("const positions: any[] = Array.isArray(acct?.positions) ? acct.positions : [];"),
      '조회 실패를 빈 목록으로 접는 줄이 남아 있습니다',
    );
    assert(code.includes('readFuturesPositions(acct)'), '포지션 목록을 정본으로 읽지 않습니다');
    assert(code.includes('heldSymbolsOf('), '고아 보호주문 판정이 보유 종목 정본을 쓰지 않습니다');
    assert(
      !code.includes('Math.abs(Number(p?.amount ?? p?.positionAmt ?? 0)) > 0'),
      '못 읽은 수량을 보유 없음으로 읽는 줄이 남아 있습니다',
    );
    assert(
      !code.includes('sum + (Number(p.amount) || 0)'),
      '현물 vs 선물 탭이 못 읽은 선물 수량을 0으로 더합니다',
    );
    assert(code.includes('readSymbolPositions('), '현물 vs 선물 탭이 선물 수량 정본을 쓰지 않습니다');
  });

  test('Binance 선물 계좌 라우트가 포지션 조회 성패를 싣는다 (Gate 와 같은 모양)', () => {
    const code = codeOf('src/app/api/binance/futures/account/route.ts');
    assert(code.includes('positionsReadable: pos.success === true'),
      'Binance 응답에 positionsReadable 이 없습니다 — 조회 실패가 빈 목록으로만 갑니다');
  });
}
