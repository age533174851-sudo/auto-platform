// src/lib/strategies/ledger.test.ts
//
// 막으려는 사고 두 가지:
//  1. 전략 A의 손절이 전략 B의 포지션까지 닫는 것
//  2. 장부와 거래소가 어긋났을 때 차이를 전략들에 임의로 나눠 붙이는 것
import { test, assert, eq } from '../../test/harness';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  tagStrategy, strategyOf, attribute, canClose,
  canSpend, checkOverAllocation, detectConflicts, resolveConflict,
  readExchangeQty, exchangeQtyFor, orderTimeMsOrNull,
  type StrategyHolding, type Allocation, type StrategyIntent,
} from './ledger';

const hold = (
  strategyId: string, qty: number, symbol = 'BTCUSDT',
  market: StrategyHolding['market'] = 'USDT_FUTURES',
): StrategyHolding => ({ strategyId, symbol, market, qty, avgPrice: 100 });

export function runLedgerTests() {
  console.log('[전략 장부 — 남의 포지션을 닫지 않는다]');

  test('자기 귀속분을 넘겨 닫을 수 없다', () => {
    const book = [hold('A', 0.02), hold('B', 0.03)];
    const r = canClose(book, 'A', 'BTCUSDT', 'USDT_FUTURES', 0.05);
    eq(r.ok, false, 'A가 전량(0.05)을 닫아 B의 물량까지 사라졌다');
    eq(r.allowedQty, 0.02, '닫아도 되는 양이 자기 보유와 다르다');
    assert(r.reason!.includes('B'), '누구 것이 사라지는지 안 알려준다: ' + r.reason);
  });

  test('자기 몫만큼은 닫을 수 있다', () => {
    const book = [hold('A', 0.02), hold('B', 0.03)];
    eq(canClose(book, 'A', 'BTCUSDT', 'USDT_FUTURES', 0.02).ok, true);
    eq(canClose(book, 'A', 'BTCUSDT', 'USDT_FUTURES', 0.01).ok, true, '부분 청산이 막혔다');
  });

  test('포지션이 없는 전략은 닫을 수 없다', () => {
    const r = canClose([hold('B', 0.03)], 'A', 'BTCUSDT', 'USDT_FUTURES', 0.01);
    eq(r.ok, false, 'A가 B의 포지션을 닫았다');
    eq(r.allowedQty, 0);
  });

  test('SHORT도 절대값 기준으로 자기 몫까지만', () => {
    const book = [hold('A', -0.02), hold('B', -0.03)];
    eq(canClose(book, 'A', 'BTCUSDT', 'USDT_FUTURES', 0.02).ok, true);
    eq(canClose(book, 'A', 'BTCUSDT', 'USDT_FUTURES', 0.04).ok, false);
  });

  test('현물과 선물은 서로 다른 장부다', () => {
    const book = [hold('A', 0.5, 'BTCUSDT', 'SPOT'), hold('A', 0.02, 'BTCUSDT', 'USDT_FUTURES')];
    // 현물 0.5를 들고 있다고 선물 0.5를 닫을 수는 없다
    eq(canClose(book, 'A', 'BTCUSDT', 'USDT_FUTURES', 0.5).ok, false);
    eq(canClose(book, 'A', 'BTCUSDT', 'SPOT', 0.5).ok, true);
  });

  test('수량이 이상하면 막는다', () => {
    const book = [hold('A', 0.02)];
    eq(canClose(book, 'A', 'BTCUSDT', 'USDT_FUTURES', 0).ok, false);
    eq(canClose(book, 'A', 'BTCUSDT', 'USDT_FUTURES', NaN).ok, false);
  });

  console.log('[전략 장부 — 차이를 나눠 붙이지 않는다]');

  test('거래소가 더 많으면 미귀속으로 남긴다', () => {
    const r = attribute([hold('A', 0.02), hold('B', 0.03)], 'BTCUSDT', 'USDT_FUTURES', 0.07);
    eq(r.attributed, 0.05);
    assert(Math.abs(r.unattributed! - 0.02) < 1e-9, String(r.unattributed));
    eq(r.matched, false);
    assert(r.note.includes('수동'), r.note);
  });

  test('장부가 더 많으면 그 사실을 알린다', () => {
    const r = attribute([hold('A', 0.05)], 'BTCUSDT', 'USDT_FUTURES', 0.02);
    assert(r.unattributed! < 0, '장부 초과가 음수로 안 나온다');
    assert(r.note.includes('청산') || r.note.includes('종료'), r.note);
  });

  test('일치하면 일치라고 한다', () => {
    const r = attribute([hold('A', 0.02), hold('B', 0.03)], 'BTCUSDT', 'USDT_FUTURES', 0.05);
    eq(r.matched, true);
    eq(r.unattributed, 0);
  });

  test('거래소 반올림 정도의 차이는 일치로 본다', () => {
    const r = attribute([hold('A', 0.05)], 'BTCUSDT', 'USDT_FUTURES', 0.0500001);
    eq(r.matched, true, '반올림 차이마다 불일치가 뜨면 경고를 무시하게 된다');
  });

  test('거래소를 못 읽으면 일치라고 하지 않는다', () => {
    const r = attribute([hold('A', 0.02)], 'BTCUSDT', 'USDT_FUTURES', null);
    eq(r.matched, false, '확인 불가를 일치로 처리했다');
    eq(r.unattributed, null);
    assert(r.note.includes('일치한다는 뜻이 아닙니다'), r.note);
  });

  test('다른 종목·다른 시장은 합산하지 않는다', () => {
    const book = [
      hold('A', 0.02, 'BTCUSDT', 'USDT_FUTURES'),
      hold('A', 5, 'ETHUSDT', 'USDT_FUTURES'),
      hold('A', 1, 'BTCUSDT', 'SPOT'),
    ];
    eq(attribute(book, 'BTCUSDT', 'USDT_FUTURES', 0.02).attributed, 0.02);
  });

  console.log('[전략 장부 — 자금 분리]');

  test('다른 전략의 예산을 쓸 수 없다', () => {
    const allocs: Allocation[] = [
      { strategyId: 'A', budgetUsd: 100, usedUsd: 90 },
      { strategyId: 'B', budgetUsd: 900, usedUsd: 0 },
    ];
    const r = canSpend(allocs, 'A', 50);
    eq(r.ok, false, 'A가 B의 예산을 썼다');
    eq(r.availableUsd, 10);
    assert(r.reason!.includes('다른 전략의 자금은 쓸 수 없습니다'), r.reason);
  });

  test('자기 예산 안이면 쓸 수 있다', () => {
    const allocs: Allocation[] = [{ strategyId: 'A', budgetUsd: 100, usedUsd: 40 }];
    eq(canSpend(allocs, 'A', 60).ok, true, '딱 맞는 금액이 막혔다');
    eq(canSpend(allocs, 'A', 61).ok, false);
  });

  test('예산이 배정되지 않은 전략은 못 쓴다', () => {
    const r = canSpend([{ strategyId: 'A', budgetUsd: 100, usedUsd: 0 }], 'Z', 1);
    eq(r.ok, false, '배정 없이 주문이 나갔다');
  });

  test('예산 합계가 지갑을 넘으면 막는다', () => {
    const r = checkOverAllocation([
      { strategyId: 'A', budgetUsd: 700, usedUsd: 0 },
      { strategyId: 'B', budgetUsd: 500, usedUsd: 0 },
    ], 1000);
    eq(r.ok, false, '같은 돈을 두 전략이 각자 자기 것으로 계산한다');
    assert(Math.abs(r.excess - 200) < 1e-9, String(r.excess));
  });

  test('지갑을 모르면 검증했다고 하지 않는다', () => {
    const r = checkOverAllocation([{ strategyId: 'A', budgetUsd: 100, usedUsd: 0 }], null);
    eq(r.ok, false, '지갑을 모르는데 통과시켰다');
  });

  test('합계가 지갑 이하면 통과한다', () => {
    eq(checkOverAllocation([
      { strategyId: 'A', budgetUsd: 400, usedUsd: 0 },
      { strategyId: 'B', budgetUsd: 600, usedUsd: 0 },
    ], 1000).ok, true);
  });

  console.log('[전략 장부 — 충돌]');

  const intent = (s: string, qty: number, symbol = 'BTCUSDT',
                  market: StrategyIntent['market'] = 'USDT_FUTURES'): StrategyIntent =>
    ({ strategyId: s, symbol, market, qty });

  test('같은 종목 반대 방향은 차단 대상이다', () => {
    const c = detectConflicts([intent('A', 0.02), intent('B', -0.03)]);
    const opp = c.find(x => x.code === 'OPPOSITE_DIRECTION');
    assert(!!opp, '반대 방향을 못 잡았다');
    eq(opp!.severity, 'block');
    assert(opp!.detail.includes('상쇄'), opp!.detail);
  });

  test('같은 방향으로 쌓이면 경고한다', () => {
    const c = detectConflicts([intent('A', 0.02), intent('B', 0.03)]);
    const st = c.find(x => x.code === 'SAME_DIRECTION_STACK');
    assert(!!st);
    eq(st!.severity, 'warn', '같은 방향까지 막으면 정상 운용이 안 된다');
  });

  test('전략이 하나면 충돌이 없다', () => {
    eq(detectConflicts([intent('A', 0.02)]).length, 0);
  });

  test('다른 종목끼리는 충돌이 아니다', () => {
    eq(detectConflicts([intent('A', 0.02, 'BTCUSDT'), intent('B', -1, 'ETHUSDT')]).length, 0);
  });

  test('현물 보유 + 선물 숏은 막지 않고 알린다', () => {
    const c = detectConflicts([intent('A', 1, 'BTCUSDT', 'SPOT'), intent('B', -0.5, 'BTCUSDT')]);
    const hedge = c.find(x => x.code === 'SPOT_FUTURES_HEDGE');
    assert(!!hedge, '헤지를 못 알아봤다');
    eq(hedge!.severity, 'info', '정상적인 헤지 전략을 막으면 안 된다');
  });

  console.log('[전략 장부 — 충돌 정책]');

  const opp = detectConflicts([intent('A', 0.02), intent('B', -0.03)])
    .find(x => x.code === 'OPPOSITE_DIRECTION')!;

  test('BLOCK은 둘 다 보류한다', () => {
    const r = resolveConflict(opp, 'BLOCK');
    eq(r.proceed.length, 0);
    eq(r.blocked.length, 2);
  });

  test('PRIORITY는 우선순위가 높은 하나만 실행한다', () => {
    const r = resolveConflict(opp, 'PRIORITY', ['B', 'A']);
    eq(r.proceed.join(''), 'B');
    eq(r.blocked.join(''), 'A');
  });

  test('우선순위가 없으면 PRIORITY도 보류한다', () => {
    const r = resolveConflict(opp, 'PRIORITY', []);
    eq(r.proceed.length, 0, '우선순위가 없는데 임의로 하나를 골랐다');
  });

  test('ISOLATE는 Hedge 모드 확인 전까지 보류한다', () => {
    const r = resolveConflict(opp, 'ISOLATE');
    eq(r.proceed.length, 0);
    assert(r.reason.includes('Hedge'), r.reason);
  });

  test('ALLOW는 진행하되 그것이 기본값은 아니다', () => {
    eq(resolveConflict(opp, 'ALLOW').proceed.length, 2);
  });

  console.log('[전략 장부 — 소유권 표식]');

  test('signal_id에 소유 전략을 새기고 다시 읽는다', () => {
    const t = tagStrategy('[SPOT]daily-2026-07-28', 'ladder-btc');
    eq(strategyOf({ signal_id: t }), 'ladder-btc');
    // 시장 표식과 서로 독립이라 둘 다 살아 있어야 한다
    assert(t.includes('[SPOT]'), '시장 표식이 지워졌다: ' + t);
  });

  test('표식을 두 번 붙이지 않는다', () => {
    const once = tagStrategy('x', 'A');
    eq(strategyOf({ signal_id: tagStrategy(once, 'B') }), 'B');
  });

  test('컬럼이 있으면 컬럼을 우선한다', () => {
    eq(strategyOf({ strategy_id: 'A', signal_id: '[s:B]x' }), 'A');
  });

  test('strategy_id 칸이 아예 없어도 signal_id 표식에서 복원한다', () => {
    const r: any = { signal_id: '[s:scalp]sig-1' };
    assert(!Object.prototype.hasOwnProperty.call(r, 'strategy_id'), '운영 live_orders 모양이어야 한다');
    eq(strategyOf(r), 'scalp');
  });


  test('주인을 모르면 null — 아무 전략에나 붙이지 않는다', () => {
    eq(strategyOf({ signal_id: 'plain' }), null);
    eq(strategyOf({}), null);
    eq(strategyOf({ strategy_id: '  ' }), null);
  });

  console.log('[거래소 수량 — 못 읽은 것을 0으로 적지 않는다]');

  // 2026-12-05 실측 RED 4건. `/api/strategies/ledger`가
  //   exchangeQty.set(`USDT_FUTURES|${p.symbol}`, Number(p.amount) || 0)
  // 로 접고 있었다. 경계(`getFuturesPositions`)는 읽을 수 없는 행을 버리지
  // 않고 `amount: NaN`으로 남긴다 — 그 파일 주석이 "'있다·모른다'로 읽게
  // 한다"고 적고 있다. 그 약속된 신호가 **거래소 수량 0**이 됐다.
  const K = 'USDT_FUTURES|BTCUSDT';
  const readOf = (rows: any) => readExchangeQty(rows, 'USDT_FUTURES');

  test('★ 거래소가 들고 있는데 수량을 못 읽은 것을 0으로 적지 않는다', () => {
    const r = readOf([{ symbol: 'BTCUSDT', amount: NaN }]);
    eq(r.byPair.get(K), null);        // 0 이 아니다
    eq(r.unreadableRows, 1);
    // 그 null 이 `attribute`의 올바른 분기에 **닿는다**
    const a = attribute([hold('s1', 0.5)], 'BTCUSDT', 'USDT_FUTURES',
      exchangeQtyFor(r, true, K));
    eq(a.matched, false);
    eq(a.exchangeQty, null);
    eq(a.unattributed, null);
    assert(a.note.includes('확인하지 못해'), a.note);
    // 못 읽은 것을 근거로 강제 청산을 추정하지 않는다
    assert(!a.note.includes('강제 청산'), a.note);
  });

  test('★ 장부가 비어 있어도 못 읽은 행을 "일치합니다"로 적지 않는다', () => {
    // 이것이 가장 나쁜 RED 였다 — 거래소 증거 없이 matched:true 가 나왔다.
    const r = readOf([{ symbol: 'BTCUSDT', amount: NaN }]);
    const a = attribute([], 'BTCUSDT', 'USDT_FUTURES', exchangeQtyFor(r, true, K));
    eq(a.matched, false);
    assert(!a.note.includes('일치합니다'), a.note);
  });

  test('★ 숫자가 아닌 수량은 전부 모름이다 (우연이 아니다)', () => {
    for (const bad of [undefined, null, '', '  ', '0', '1.5', '0x10', true, false, [], {}, [1]]) {
      const r = readOf([{ symbol: 'BTCUSDT', amount: bad }]);
      eq(r.byPair.get(K), null, `수량 ${JSON.stringify(bad)}`);
      eq(r.unreadableRows, 1, `셈 ${JSON.stringify(bad)}`);
    }
    // ★ 문자열 파서를 여기 두지 않는다 — 경계의 `qtyEvidence`가 정본이고
    //   두 벌이 되면 갈린다. 그래서 '1.5' 도 여기서는 모름이다.
  });

  test('★ 수량 필드가 아예 없는 행도 모름이다 (API 필드명 변경이 이 모양이다)', () => {
    const r = readOf([{ symbol: 'BTCUSDT' }]);
    eq(r.byPair.get(K), null);
    eq(r.unreadableRows, 1);
  });

  test('★ 종목을 모르는 행은 어느 칸에도 적지 않고 셈에만 남긴다', () => {
    const r = readOf([{ symbol: '   ', amount: 1 }, { amount: 2 }, null, 7]);
    eq(r.byPair.size, 0);
    eq(r.unreadableRows, 4);
  });

  test('★ 목록 자체를 못 읽으면 "못 읽은 행 0건"이 아니라 모름이다', () => {
    for (const bad of [undefined, null, '응답', 0, {}, true]) {
      const r = readOf(bad);
      eq(r.byPair.size, 0, `입력 ${JSON.stringify(bad)}`);
      eq(r.unreadableRows, null, `입력 ${JSON.stringify(bad)}`);
    }
  });

  test('★ 같은 종목이 두 줄이면 합한다 — 덮어써서 한 줄을 잃지 않는다', () => {
    // 헤지 모드는 LONG·SHORT 두 줄을 준다. 예전 `set`은 뒤 줄로 덮어썼다.
    const r = readOf([{ symbol: 'BTCUSDT', amount: 0.4 }, { symbol: 'BTCUSDT', amount: -0.1 }]);
    const got = r.byPair.get(K) as number;
    assert(typeof got === 'number' && Math.abs(got - 0.3) < 1e-9, `합계 ${got}`);
    eq(r.unreadableRows, 0);
    // 세 줄이면 셋 다 더한다
    const r3 = readOf([
      { symbol: 'BTCUSDT', amount: 1 }, { symbol: 'BTCUSDT', amount: 2 },
      { symbol: 'BTCUSDT', amount: -0.5 },
    ]);
    eq(r3.byPair.get(K), 2.5);
  });

  test('★ 두 줄 중 하나를 못 읽으면 합계도 모름이다 (아는 쪽만 더하지 않는다)', () => {
    const r = readOf([{ symbol: 'BTCUSDT', amount: 0.4 }, { symbol: 'BTCUSDT', amount: NaN }]);
    eq(r.byPair.get(K), null);
    eq(r.unreadableRows, 1);
  });

  test('★ 세 가지를 구분한다 — 못 읽음 · 그 종목 없음 · 수량 못 읽음 (대조군)', () => {
    const r = readOf([{ symbol: 'BTCUSDT', amount: 0.4 }]);
    // ① 거래소를 아예 못 읽었다
    eq(exchangeQtyFor(r, false, K), null);
    eq(exchangeQtyFor(null, true, K), null);
    // ② 읽었고 그 종목이 **없다** — 0 은 여기서만 사실이다
    eq(exchangeQtyFor(r, true, 'USDT_FUTURES|ETHUSDT'), 0);
    // ③ 읽었고 그 종목이 있다
    eq(exchangeQtyFor(r, true, K), 0.4);
    // 관문을 더한 것이 대조 기능을 없앤 것이 아니다
    const a = attribute([hold('s1', 0.4)], 'BTCUSDT', 'USDT_FUTURES', exchangeQtyFor(r, true, K));
    eq(a.matched, true);
  });

  // ── 검수 지적 4건 (2026-12-05, #961 코멘트) — 실측으로 전부 재현했다 ──
  //
  // 첫 판은 `read == null` 만 막고 **읽기의 신뢰도를 보지 않았다.** 그래서
  // 고치려던 결함을 한 겹 위에 다시 만들었다. 네 건 모두 아래로 고정한다.

  test('★ 검수① 목록을 못 읽은 뒤에도 "거래소 0"을 돌려주지 않는다', () => {
    const r = readExchangeQty(null);
    eq(r.unreadableRows, null);
    eq(exchangeQtyFor(r, true, K), null);          // 예전엔 0 이었다
    const a = attribute([], 'BTCUSDT', 'USDT_FUTURES', exchangeQtyFor(r, true, K));
    eq(a.matched, false);
    assert(!a.note.includes('일치합니다'), a.note);
  });

  test('★ 검수② 종목을 모르는 행만 있어도 "거래소 0"이 아니다', () => {
    const r = readExchangeQty([{ amount: 2 }]);
    eq(r.unreadableRows, 1);
    eq(r.byPair.size, 0);
    eq(exchangeQtyFor(r, true, K), null);
    eq(attribute([], 'BTCUSDT', 'USDT_FUTURES', exchangeQtyFor(r, true, K)).matched, false);
  });

  test('★ 검수③ 못 읽은 행이 있으면 **어느 종목의 합계도** 증명되지 않는다', () => {
    // 그 미상 행이 BTCUSDT 일 수 있다. 0.4 를 "거래소의 전부"라고 적을
    // 근거가 없다 — 예전엔 장부 0.4 와 matched:true 였다.
    const r = readExchangeQty([{ symbol: 'BTCUSDT', amount: 0.4 }, { amount: 2 }]);
    eq(r.byPair.get(K), 0.4);                      // 지도에는 읽은 값이 남는다
    eq(r.unreadableRows, 1);
    eq(exchangeQtyFor(r, true, K), null);          // 그러나 대조에는 쓰지 않는다
    const a = attribute([hold('s1', 0.4)], 'BTCUSDT', 'USDT_FUTURES',
      exchangeQtyFor(r, true, K));
    eq(a.matched, false);
    assert(a.note.includes('확인하지 못해'), a.note);
  });

  test('★ 검수④ 유한한 행들의 합이 무한이 되면 그것도 모름이다', () => {
    // 각 행은 유한한데 합이 Infinity 가 된다. 그대로 두면 응답의 숫자는
    // JSON 직렬화에서 null 이 되는데 문구에는 "Infinity 더 있습니다" 가
    // 적힌다 — 숫자와 문장이 서로 다른 말을 한다.
    const r = readExchangeQty([
      { symbol: 'BTCUSDT', amount: Number.MAX_VALUE },
      { symbol: 'BTCUSDT', amount: Number.MAX_VALUE },
    ]);
    eq(r.byPair.get(K), null);
    eq(r.unreadableRows, 1);
    const a = attribute([hold('s1', 1)], 'BTCUSDT', 'USDT_FUTURES',
      exchangeQtyFor(r, true, K));
    assert(!a.note.includes('Infinity'), a.note);
    eq(a.exchangeQty, null);
  });

  test('★ 검수 대조군 — 다 읽었고 그 종목이 없으면 0 이 사실이다', () => {
    // 관문을 더한 것이 대조 기능을 없앤 것이 아니다.
    const empty = readExchangeQty([]);
    eq(empty.unreadableRows, 0);
    eq(exchangeQtyFor(empty, true, K), 0);
    const ok = readExchangeQty([{ symbol: 'ETHUSDT', amount: 3 }]);
    eq(exchangeQtyFor(ok, true, K), 0);
    eq(exchangeQtyFor(ok, true, 'USDT_FUTURES|ETHUSDT'), 3);
    eq(attribute([], 'BTCUSDT', 'USDT_FUTURES', exchangeQtyFor(ok, true, K)).matched, true);
  });

  test('★ 검수⑤ 조회한 적 없는 시장의 "0"을 답하지 않는다', () => {
    // USDⓈ-M 포지션만 읽고 SPOT·COIN-M 을 물으면 예전엔 0 이 나왔고 빈
    // 장부와 matched:true 였다. 잠복이 아니다 — 라우트는 장부의 모든
    // 보유에서 `${market}|${symbol}` 로 키를 만들고 `marketTypeOf` 는
    // SPOT·COIN_FUTURES·STOCK 을 돌려줄 수 있다.
    const r = readExchangeQty([], 'USDT_FUTURES');
    eq(r.market, 'USDT_FUTURES');
    eq(r.unreadableRows, 0);
    for (const k of ['SPOT|BTCUSDT', 'COIN_FUTURES|BTCUSDT', 'STOCK|AAPL', 'BTCUSDT', '']) {
      eq(exchangeQtyFor(r, true, k), null, `키 ${JSON.stringify(k)}`);
    }
    // 그 시장은 실제로 읽었으므로 0 이 사실이다 (대조군)
    eq(exchangeQtyFor(r, true, K), 0);
    // 다른 시장으로 읽었으면 그 시장 키가 답된다
    const spot = readExchangeQty([{ symbol: 'BTCUSDT', amount: 2 }], 'SPOT');
    eq(spot.market, 'SPOT');
    eq(exchangeQtyFor(spot, true, 'SPOT|BTCUSDT'), 2);
    eq(exchangeQtyFor(spot, true, K), null);
  });

  test('★ 검수⑥ 목록을 못 읽었으면 market 칸도 남지만 어느 키도 답하지 않는다', () => {
    const r = readExchangeQty(null, 'USDT_FUTURES');
    eq(r.market, 'USDT_FUTURES');
    eq(r.unreadableRows, null);
    eq(exchangeQtyFor(r, true, K), null);
  });

  // 같은 경계를 상대 차선(77cbedcf)도 같은 회차에 잡았다. 지우지 않고
  // 남긴다 — 이 시험은 `attribute` 까지 닿는 것을 더 본다.
  test('선물 조회의 빈 목록은 현물이나 다른 선물 시장의 수량 0 근거가 아니다', () => {
    const r = readOf([]);
    eq(exchangeQtyFor(r, true, K), 0);
    for (const market of ['SPOT', 'COIN_FUTURES']) {
      const qty = exchangeQtyFor(r, true, `${market}|BTCUSDT`);
      eq(qty, null, market);
      eq(attribute([], 'BTCUSDT', market as any, qty).matched, false);
    }
  });

  test('★ 배선 — 라우트가 제 나름의 수량 판정으로 되돌아가지 않는다', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/app/api/strategies/ledger/route.ts'), 'utf8');
    assert(src.includes('readExchangeQty(pos.positions'), '정본을 부르지 않는다');
    assert(src.includes('exchangeQtyFor(exRead, exchangeReadable, k)'), '세 갈래 판정을 쓰지 않는다');
    // 못 읽은 수량을 0 으로 접던 그 식
    assert(!src.includes('Number(p.amount)'), '라우트가 다시 수량을 Number() 로 접는다');
    assert(src.includes('exchangeUnreadableRows'), '못 읽은 행 수를 응답에 적지 않는다');
    // `success: true` 만으로 "읽었다"를 적던 자리 — 목록 판독 결과로 정한다
    assert(src.includes('exchangeReadable = exRead.unreadableRows !== null'),
      '라우트가 목록 판독 결과를 보지 않고 readable 을 정한다');
    assert(!src.includes('exchangeReadable = true;'), '라우트가 다시 무조건 readable 을 켠다');
    assert(src.includes('exchangeMarket'), '어느 시장을 조회했는지 응답에 적지 않는다');
  });

  console.log('[주문 행 시각 — 못 읽은 것을 0·NaN 으로 접지 않는다]');

  test('정상 시각은 그대로 읽는다', () => {
    const iso = '2026-12-12T03:04:05.000Z';
    eq(orderTimeMsOrNull(iso), Date.parse(iso));
    eq(orderTimeMsOrNull('2026-12-12'), Date.parse('2026-12-12'));
    eq(orderTimeMsOrNull(' 2026-12-12T03:04:05Z '), Date.parse('2026-12-12T03:04:05Z'),
      '앞뒤 공백은 사람이 흔히 넣는다');
  });

  test('못 읽은 시각은 null 이다 — 0 도 NaN 도 아니다', () => {
    for (const bad of [
      null, undefined, '', '   ', 'abc', '내일', true, false, [], {},
      NaN, Infinity, -Infinity, 0, -1, ['2026-12-12'],
      // 수는 받지 않는다 — `1` 이 1970년이 되어 어떤 주기도 지난 것이 된다
      1, 1_700_000_000_000, 20261212,
    ]) {
      eq(orderTimeMsOrNull(bad as any), null, `${JSON.stringify(bad)} 를 수로 읽었다`);
    }
  });

  test('못 읽은 시각이 "가장 오래된 매수"가 되지 않는다', () => {
    // 0 으로 접으면 1970년이 되어 어떤 주기도 지난 것이 된다
    const v = orderTimeMsOrNull('abc');
    assert(v == null, '0 으로 접혔다');
    assert(!Number.isNaN(v as any), 'NaN 을 돌려줬다 — 비교가 전부 false 가 된다');
  });

  test('★ 배선 — 현물 전략 라우트가 제 나름의 시각 읽기로 되돌아가지 않는다', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/app/api/strategies/spot/route.ts'), 'utf8')
      .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert(src.includes('orderTimeMsOrNull'), '정본을 부르지 않는다');
    assert(!src.includes('new Date(r.created_at).getTime()'),
      '라우트가 다시 시각을 접는다 — NaN 이 주기 가드를 통과한다');
    // 조회 실패를 빈 목록으로 접던 자리
    assert(src.includes('const { data, error } = await sb.from(\'live_orders\')'),
      '조회 오류를 받지 않는다');
    assert(src.includes('ledgerUnreadable = true'), '조회 실패를 표시하지 않는다');
    assert(src.includes('lastBuyUnknown'), '못 읽음을 전략에 전달하지 않는다');
  });
}
