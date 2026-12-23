// src/lib/accounts/positionClose.test.ts
//
// 막으려는 것은 **못 읽은 포지션을 「청산했다」고 적는 것**이다.
// 실제 코드를 돌려 확인한 예전 모습 (localStorage 장부의 `currentPrice` 한 칸이 빈 경우):
//
//     closedPerpPositions 2 · notClosed 0 · realizedPnl NaN · cashRecovered NaN
//     남은 포지션 []                  ← 못 읽은 줄이 장부에서 사라졌다
//     계좌 cash/balance NaN           ← localStorage 에 NaN 이 저장됐다
//     화면 문구: 실현손익 ₩0 · 현금 회수 ₩0   (formatKRW(NaN) = "₩0")
//
// 0 은 "움직인 돈이 없다"는 뜻이고 사라진 줄은 "정리됐다"는 뜻이다 — 둘 다 거짓이었다.
import { test, eq, assert } from '../../test/harness';
import { moneyOrNull, closeProceeds, accountMoneyOrNull } from './positionClose';
import { executeEmergency } from './emergencyExit';
import { executeSell, matchPositions } from './sellActions';

const pos = (over: any = {}) => ({
  id: 'p', accountId: 'a1', symbol: 'BTC', assetClass: 'crypto_perp', side: 'long',
  qty: 1, avgPrice: 50_000_000, currentPrice: 55_000_000, leverage: 5, openedAt: 1, ...over,
}) as any;

const account = (over: any = {}) => ({
  id: 'a1', kind: 'shortterm', name: '단타', icon: '⚡', color: '#f00',
  balance: 10_000_000, cash: 3_000_000, realizedPnl: 0, todayPnl: 0,
  cumulativeReturn: 0, riskLevel: 'high', botActive: true, positions: [], ...over,
}) as any;

const stateOf = (acc: any) => ({ accounts: [acc], emergencyMode: false }) as any;

export function runPositionCloseTests() {
  console.log('[계좌 청산 — 못 읽은 포지션을 닫았다고 적지 않는다]');

  test('moneyOrNull: 0 은 확인된 사실이고 빈 칸은 아니다', () => {
    eq(moneyOrNull(0), 0);
    eq(moneyOrNull(-12.5), -12.5);
    eq(moneyOrNull('12'), 12);
    eq(moneyOrNull(' 12 '), 12);
    for (const bad of [undefined, null, '', '  ', 'abc', true, false, [], {}, [1], NaN, Infinity, -Infinity]) {
      eq(moneyOrNull(bad as any), null, `${JSON.stringify(bad) ?? String(bad)} 는 수가 아니다`);
    }
  });

  test('closeProceeds: 읽히면 손익·회수현금을 낸다 (선물 롱)', () => {
    const r = closeProceeds(pos());
    eq(r?.realized, 5_000_000);     // (55M − 50M) × 1
    eq(r?.cash, 15_000_000);        // 마진 50M/5 + 손익 5M
  });

  test('closeProceeds: 현물은 대금 전액이 돌아온다', () => {
    const r = closeProceeds(pos({ side: 'spot', assetClass: 'crypto_spot', leverage: undefined, qty: 2 }));
    eq(r?.realized, 10_000_000);
    eq(r?.cash, 110_000_000);       // 55M × 2
  });

  test('closeProceeds: 숏은 방향이 뒤집힌다', () => {
    const r = closeProceeds(pos({ side: 'short' }));
    eq(r?.realized, -5_000_000);
  });

  test('closeProceeds: 일부 수량만 닫을 수 있다', () => {
    const r = closeProceeds(pos({ qty: 4 }), 1);
    eq(r?.realized, 5_000_000);
    eq(r?.cash, 15_000_000);
  });

  test('★ closeProceeds: 수량·평단·현재가 중 하나라도 못 읽으면 null — 0 이 아니다', () => {
    for (const field of ['qty', 'avgPrice', 'currentPrice']) {
      for (const bad of [undefined, null, '', 'abc', true, NaN]) {
        eq(closeProceeds(pos({ [field]: bad })), null, `${field}=${String(bad)}`);
      }
    }
  });

  test('★ closeProceeds: 레버리지 칸이 있는데 못 읽히면 1배로 단정하지 않는다', () => {
    for (const bad of ['', 'abc', true, NaN, 0, -3]) {
      eq(closeProceeds(pos({ leverage: bad })), null, `leverage=${String(bad)}`);
    }
    // 칸 자체가 없으면 현물·1배로 본다 — 그건 스키마가 말하는 기본값이다.
    eq(closeProceeds(pos({ leverage: undefined }))?.cash, 55_000_000);
  });

  test('closeProceeds: 포지션 자체가 없으면 null', () => {
    for (const bad of [null, undefined, 'p', 7]) eq(closeProceeds(bad as any), null);
  });

  test('★ accountMoneyOrNull: 계좌 돈 칸 하나라도 못 읽으면 null', () => {
    eq(accountMoneyOrNull(account())?.cash, 3_000_000);
    for (const field of ['cash', 'balance', 'realizedPnl', 'todayPnl']) {
      eq(accountMoneyOrNull(account({ [field]: undefined })), null, field);
      eq(accountMoneyOrNull(account({ [field]: 'abc' })), null, `${field}='abc'`);
    }
    eq(accountMoneyOrNull(null), null);
  });

  console.log('[긴급 탈출 — 못 읽은 줄을 장부에서 지우지 않는다]');

  test('★★ 실측 재현: 못 읽은 포지션은 유지되고 총계에 NaN 이 섞이지 않는다', () => {
    const st = stateOf(account({ positions: [pos({ id: 'good' }), pos({ id: 'broken', currentPrice: undefined })] }));
    const r = executeEmergency(st, { closeSpot: true, closeLongterm: true });
    eq(r.result.closedPerpPositions, 1, '읽힌 1건만 종료로 센다');
    eq(r.result.notClosed, 1);
    eq(r.result.unreadable, 1);
    eq(r.result.realizedPnl, 5_000_000);
    eq(r.result.cashRecovered, 15_000_000);
    const acc = r.state.accounts[0];
    eq(acc.positions.map((p: any) => p.id).join(','), 'broken', '못 읽은 줄이 장부에 남는다');
    eq(acc.cash, 18_000_000);
    eq(acc.balance, 15_000_000);
    eq(acc.realizedPnl, 5_000_000);
    eq(acc.botActive, false, '봇은 멈춘다');
  });

  test('★ 계좌 돈 칸을 못 읽으면 포지션을 건드리지 않는다 — 봇은 멈춘다', () => {
    const st = stateOf(account({ cash: undefined, positions: [pos({ id: 'a' }), pos({ id: 'b' })] }));
    const r = executeEmergency(st, { closeSpot: true, closeLongterm: true });
    eq(r.result.closedPerpPositions, 0);
    eq(r.result.notClosed, 2);
    eq(r.result.unreadable, 2);
    eq(r.result.realizedPnl, 0);
    eq(r.result.cashRecovered, 0);
    eq(r.state.accounts[0].positions.length, 2, '포지션을 지우지 않는다');
    eq(r.state.accounts[0].cash, undefined, '못 읽은 잔고를 0 으로 덮지 않는다');
    eq(r.state.accounts[0].botActive, false, '봇은 멈춘다');
    eq(r.result.stoppedBots, 1);
  });

  test('전부 읽히면 예전과 같은 값이다 — 막기만 하지 않는다', () => {
    const st = stateOf(account({ positions: [pos({ id: 'a' }), pos({ id: 'b', qty: 2 })] }));
    const r = executeEmergency(st, { closeSpot: true, closeLongterm: true });
    eq(r.result.closedPerpPositions, 2);
    eq(r.result.unreadable, 0);
    eq(r.result.realizedPnl, 15_000_000);
    eq(r.state.accounts[0].positions.length, 0);
  });

  console.log('[비율 매도 — 같은 판정을 쓴다]');

  test('★ 100% 매도: 못 읽은 포지션은 팔리지 않고 장부에 남는다', () => {
    const st = stateOf(account({ positions: [pos({ id: 'good' }), pos({ id: 'broken', avgPrice: '' })] }));
    const r = executeSell(st, 'all', 100);
    eq(r.closedCount, 1);
    eq(r.unreadable, 1);
    eq(r.totalRealized, 5_000_000);
    eq(r.totalCashReturned, 15_000_000);
    eq(r.state.accounts[0].positions.map((p: any) => p.id).join(','), 'broken');
    eq(r.state.accounts[0].cash, 18_000_000);
  });

  test('50% 매도: 읽히면 수량이 줄고 합계가 맞는다', () => {
    const st = stateOf(account({ positions: [pos({ id: 'good', qty: 2 })] }));
    const r = executeSell(st, 'all', 50);
    eq(r.reducedCount, 1);
    eq(r.unreadable, 0);
    eq(r.totalRealized, 5_000_000);
    eq(r.state.accounts[0].positions[0].qty, 1);
  });

  test('★ 계좌 돈 칸을 못 읽으면 그 계좌는 팔지 않는다', () => {
    const st = stateOf(account({ balance: 'abc', positions: [pos({ id: 'good' })] }));
    const r = executeSell(st, 'all', 100);
    eq(r.closedCount, 0);
    eq(r.unreadable, 1);
    eq(r.totalRealized, 0);
    eq(r.state.accounts[0].positions.length, 1);
    eq(r.state.accounts[0].balance, 'abc' as any, '못 읽은 평가금액을 0 으로 덮지 않는다');
  });

  test('★ 수익/손실 필터: 손익을 못 읽은 포지션은 어느 쪽에도 안 들어간다', () => {
    const st = stateOf(account({ positions: [
      pos({ id: 'win' }),
      pos({ id: 'lose', currentPrice: 40_000_000 }),
      pos({ id: 'broken', qty: null }),
    ] }));
    eq(matchPositions(st, { scope: 'profit_only' }).map(p => p.id).join(','), 'win');
    eq(matchPositions(st, { scope: 'loss_only' }).map(p => p.id).join(','), 'lose');
    // 범위가 전체면 못 읽은 줄도 대상이다 — 대상에서 빼는 것과 "팔았다"고
    // 적는 것은 다르다. 실행 단계에서 unreadable 로 센다.
    eq(matchPositions(st, { scope: 'all' }).length, 3);
    assert(matchPositions(st, { scope: 'all' }).some(p => p.id === 'broken'), 'all 은 셋 다 본다');
  });

  // localStorage/계좌 fixture의 잘못된 문자열을 체결 수량·정산금으로 만들지 않는다.
  // 실제 서버 PAPER 장부·거래소를 호출하지 않고 기존 청산/매도 함수를 실행한다.
  for (const [name, value] of [
    ['hex', '0x10'], ['binary', '0b10'], ['octal', '0o10'],
    ['positive-underflow', '1e-999'], ['negative-underflow', '-1e-999'],
  ] as const) {
    test(`account money: ${name}은 확인된 금액·수량이 아니다`, () => {
      eq(moneyOrNull(value), null, '잘못된 문자열을 숫자나 확인된0으로 바꾸지 않는다');
    });
  }

  for (const [text, expected] of [
    ['0', 0], ['-0', 0], ['-12.5', -12.5], ['+12.5', 12.5],
    ['1e2', 100], ['1.25e-2', 0.0125], ['.5', 0.5], [' 12 ', 12],
  ] as const) {
    test(`account money: 십진 문자열 ${text}의 실제 값은 보존한다`, () => {
      eq(moneyOrNull(text), expected);
    });
  }

  for (const [field, value] of [
    ['qty', '0x2'], ['avgPrice', '0x32'], ['currentPrice', '0x37'], ['leverage', '0x5'],
    ['qty', '1e-999'], ['avgPrice', '1e-999'], ['currentPrice', '1e-999'],
  ] as const) {
    test(`closeProceeds: ${field}=${value}로 정산 영수증을 만들지 않는다`, () => {
      eq(closeProceeds(pos({ [field]: value })), null);
    });
  }

  for (const [ratio, qty] of [[100, '1e-999'], [50, '1e-999'], [100, '0x2'], [50, '0x2']] as const) {
    test(`executeSell: ${ratio}%·수량 ${qty}는 줄을 보존하고 읽힌 포지션만 정산한다`, () => {
      const r = executeSell(stateOf(account({ positions: [pos({ id: 'good' }), pos({ id: 'broken', qty })] })), 'all', ratio);
      eq(r.unreadable, 1);
      eq(r.closedCount, ratio === 100 ? 1 : 0);
      eq(r.reducedCount, ratio === 50 ? 1 : 0);
      eq(r.totalRealized, 5_000_000 * ratio / 100);
      eq(r.totalCashReturned, 15_000_000 * ratio / 100);
      const kept = r.state.accounts[0].positions.find(p => p.id === 'broken');
      eq(kept?.qty, qty as any, '미확인 줄을 0 수량이나 다른 수량으로 덮지 않는다');
    });
  }

  test('executeEmergency: 언더플로 수량을 0원 청산 완료로 세지 않는다', () => {
    const r = executeEmergency(stateOf(account({ positions: [pos({ id: 'good' }), pos({ id: 'broken', qty: '1e-999' })] })), { closeSpot: true, closeLongterm: true });
    eq(r.result.closedPerpPositions, 1);
    eq(r.result.notClosed, 1);
    eq(r.result.unreadable, 1);
    eq(r.result.realizedPnl, 5_000_000);
    eq(r.result.cashRecovered, 15_000_000);
    eq(r.state.accounts[0].positions.map(p => p.id).join(','), 'broken');
    eq(r.state.accounts[0].positions[0].qty, '1e-999' as any);
    eq(r.state.accounts[0].botActive, false, '기존 긴급 정지 정책은 유지한다');
  });

  for (const field of ['cash', 'balance', 'realizedPnl', 'todayPnl'] as const) {
    test(`accountMoneyOrNull: ${field}의 진법·언더플로 값은 기준 잔고가 아니다`, () => {
      for (const value of ['0x10', '1e-999']) eq(accountMoneyOrNull(account({ [field]: value })), null);
    });
  }

  for (const cash of ['0x10', '1e-999']) {
    test(`계좌 cash=${cash}: 매도·긴급 탈출 모두 기준 금액과 포지션을 보존한다`, () => {
      const state = stateOf(account({ cash, positions: [pos()] }));
      const sell = executeSell(state, 'all', 100);
      eq(sell.closedCount, 0);
      eq(sell.unreadable, 1);
      eq(sell.state.accounts[0].cash, cash as any);
      eq(sell.state.accounts[0].positions.length, 1);
      const emergency = executeEmergency(state, { closeSpot: true, closeLongterm: true });
      eq(emergency.result.closedPerpPositions, 0);
      eq(emergency.result.unreadable, 1);
      eq(emergency.state.accounts[0].cash, cash as any);
      eq(emergency.state.accounts[0].positions.length, 1);
      eq(emergency.state.accounts[0].botActive, false);
    });
  }
}
