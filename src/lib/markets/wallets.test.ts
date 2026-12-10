// src/lib/markets/wallets.test.ts
//
// 막으려는 것: **현물 잔고가 선물 증거금으로 새는 것.**
// 현물 USDT 1,000이 있어도 선물 지갑이 비어 있으면 포지션은 못 연다.
// 그 사실이 계산 어디에서도 흐려지면 안 된다.
import { readFileSync } from 'fs';
import { join } from 'path';
import { test, assert, eq } from '../../test/harness';
import {
  buildWalletTree, canOpenFutures, spotAllocation, usdtFromFuturesBalances,
  SPOT_UNAVAILABLE, FUTURES_UNAVAILABLE,
  type SpotWallet, type FuturesWallet,
  readSpotHeld, readSpotAmounts, spotTotalKnown,
  readSpotTrades, spotTradesKnown,
} from './wallets';
import { computeCostBasis } from './costBasis';

const spot = (over: Partial<SpotWallet> = {}): SpotWallet => ({
  ok: true, usdt: 1000,
  assets: [
    { asset: 'USDT', free: 1000, locked: 0, valueUsd: 1000 },
    { asset: 'BTC', free: 0.05, locked: 0, valueUsd: 3000 },
  ],
  ...over,
});

const fut = (over: Partial<FuturesWallet> = {}): FuturesWallet => ({
  ok: true, walletBalance: 200, availableMargin: 150,
  positionsOk: true, positionMargin: 50, unrealizedPnl: 10,
  ...over,
});

export function runWalletTests() {
  console.log('[통합 자산 — 현물이 선물 증거금으로 새지 않는다]');

  test('현물 USDT는 선물 가용 증거금에 포함되지 않는다', () => {
    const t = buildWalletTree(spot({ usdt: 1000 }), fut({ availableMargin: 150 }));
    eq(t.futuresUsableMargin, 150,
      '현물 잔고가 선물 증거금에 섞였다 — 없는 돈으로 포지션 크기를 정하게 된다');
  });

  test('현물에 돈이 많아도 선물 증거금이 모자라면 못 연다', () => {
    const t = buildWalletTree(spot({ usdt: 100_000 }), fut({ availableMargin: 150 }));
    const r = canOpenFutures(t, 500);
    eq(r.ok, false, '현물 잔고를 근거로 선물 주문이 통과했다');
    assert(Math.abs((r.shortfallUsd ?? 0) - 350) < 1e-9, String(r.shortfallUsd));
  });

  test('부족할 때 현물에 돈이 있으면 이체가 필요하다고 말해준다', () => {
    const t = buildWalletTree(spot({ usdt: 1000 }), fut({ availableMargin: 100 }));
    const r = canOpenFutures(t, 400);
    assert(r.reason!.includes('이체'), r.reason);
  });

  test('선물 증거금 안이면 통과한다', () => {
    const t = buildWalletTree(spot(), fut({ availableMargin: 150 }));
    eq(canOpenFutures(t, 100).ok, true);
    eq(canOpenFutures(t, 150).ok, true, '딱 맞는 금액이 막혔다');
  });

  test('이체가 필요한 금액을 따로 알려준다', () => {
    const t = buildWalletTree(spot({ usdt: 777 }), fut());
    eq(t.needsTransferUsd, 777);
  });

  console.log('[통합 자산 — 모르는 것은 0이 아니다]');

  test('선물 조회 실패면 가용 증거금이 0이 아니라 null이다', () => {
    const t = buildWalletTree(spot(), FUTURES_UNAVAILABLE);
    eq(t.futuresUsableMargin, null, '조회 실패를 "증거금 0"으로 보여줬다');
    eq(t.futuresEquity, null);
  });

  test('한쪽이라도 모르면 총자산을 내지 않는다', () => {
    eq(buildWalletTree(spot(), FUTURES_UNAVAILABLE).totalUsd, null,
      '반쪽 합계는 자산이 줄어든 것처럼 보인다');
    eq(buildWalletTree(SPOT_UNAVAILABLE, fut()).totalUsd, null);
  });

  test('둘 다 알면 합계를 낸다', () => {
    // 현물 4000 + 선물(200 잔고 + 10 미실현) = 4210
    const t = buildWalletTree(spot(), fut());
    eq(t.spotValueUsd, 4000);
    eq(t.futuresEquity, 210);
    eq(t.totalUsd, 4210);
  });

  test('선물 조회 실패면 주문 가능 여부도 모른다고 답한다', () => {
    const r = canOpenFutures(buildWalletTree(spot(), FUTURES_UNAVAILABLE), 10);
    eq(r.ok, false);
    assert(r.reason!.includes('확인하지 못'), r.reason);
  });

  console.log('[통합 자산 — 값을 못 매긴 자산]');

  test('**가격을 모르는 자산이 하나라도 있으면 현물 평가액도 총자산도 만들지 않는다**', () => {
    // 예전에는 아는 것만 더해 `spotValueUsd = 1000`을 만들었다. 그러면
    // 화면에 "현물 1,000"이 뜨는데 실제로는 값을 모르는 XYZ가 더 있다 —
    // 부분합계를 총액이라고 적은 것이다. 부분합계가 필요하면
    // `spotKnownValueUsd`로 따로 본다.
    const t = buildWalletTree(spot({
      assets: [
        { asset: 'USDT', free: 1000, locked: 0, valueUsd: 1000 },
        { asset: 'XYZ', free: 5, locked: 0, valueUsd: null },
      ],
    }), fut());
    eq(t.spotValueUsd, null, '값을 모르는 자산이 있는데 현물 평가액을 확정했다');
    eq(t.totalUsd, null, '미평가 자산이 있는데 총자산을 만들었다');
    eq(t.spotKnownValueUsd, 1000, '확인된 부분합계는 따로 남아야 한다');
    eq(t.spotUnpriced.join(','), 'XYZ', '빠진 자산을 알려주지 않으면 이유를 알 수 없다');
  });

  test('비중은 값을 매길 수 있는 자산 안에서만 낸다', () => {
    const alloc = spotAllocation(spot({
      assets: [
        { asset: 'BTC', free: 1, locked: 0, valueUsd: 7500 },
        { asset: 'USDT', free: 2500, locked: 0, valueUsd: 2500 },
        { asset: 'XYZ', free: 5, locked: 0, valueUsd: null },
      ],
    }));
    eq(alloc.length, 2);
    eq(alloc[0].asset, 'BTC', '큰 것부터 나오지 않았다');
    assert(Math.abs(alloc[0].pct - 75) < 1e-9, String(alloc[0].pct));
    const sum = alloc.reduce((s, a) => s + a.pct, 0);
    assert(Math.abs(sum - 100) < 1e-9, `비중 합이 100이 아니다: ${sum}`);
  });

  test('현물 조회 실패면 비중을 내지 않는다', () => {
    eq(spotAllocation(SPOT_UNAVAILABLE).length, 0);
  });

  console.log('[통합 자산 — 두 지갑이 분리돼 있다]');

  test('트리에 두 지갑이 각각 남아 있다', () => {
    const t = buildWalletTree(spot(), fut());
    // 합계만 남기고 원본을 버리면 화면이 "어느 지갑의 돈인지"를 못 보여준다
    eq(t.spot.ok, true);
    eq(t.futures.ok, true);
    eq(t.futures.positionMargin, 50);
    eq(t.spot.assets.length, 2);
  });

  test('미실현손익은 선물 쪽에만 있다', () => {
    const t = buildWalletTree(spot(), fut({ unrealizedPnl: -30, walletBalance: 200 }));
    eq(t.futuresEquity, 170, '미실현손익이 순자산에 반영되지 않았다');
    eq(t.spotValueUsd, 4000, '현물이 선물 손익의 영향을 받았다');
  });
  test('지갑 모양이 다르면 화면을 죽이지 않고 "모른다"로 돌려준다', () => {
    // 주문판 렌더 중에 불리는 함수다. 여기서 throw하면 터미널이 흰 화면이
    // 된다 — 증거금을 모르는 것과 화면이 사라지는 것은 다른 문제다.
    for (const bad of [null, undefined, {}, { spot: {} }, 'x', 3]) {
      const r = canOpenFutures(bad as any, 100);
      eq(r.ok, false, `${JSON.stringify(bad)}가 통과했다`);
      assert(!!r.reason, '이유가 없다');
    }
  });

  // ── 선물 잔고 응답 읽기 ─────────────────────────────────
  //
  // `/api/wallets`가 이 응답을 `b.balance ?? b.total ?? b.walletBalance`로
  // 읽고 있었다. 실제 이름은 `balances`(배열)다 — 셋 다 없어서 NaN이 되고,
  // `|| 0`이 그것을 0으로 만들었다. **바이낸스 선물 가용 증거금이 언제나
  // 0.00**이었고, 화면에는 '돈이 없다'로 보였다.
  console.log('[선물 잔고 응답 — 이름이 안 맞으면 0이 된다]');

  const okRes = (rows: any[]) => ({ success: true, message: '', balances: rows });

  test('USDT 행에서 잔고와 가용을 꺼낸다', () => {
    const r = usdtFromFuturesBalances(okRes([
      { asset: 'BNB', balance: 1, availableBalance: 1 },
      { asset: 'USDT', balance: 1234.5, availableBalance: 1000.25 },
    ]));
    eq(r.ok, true);
    eq(r.walletBalance, 1234.5);
    eq(r.availableMargin, 1000.25);
  });

  test('목록에 USDT가 없으면 0이다 — 조회 실패가 아니다', () => {
    // getFuturesBalance는 잔고 0인 자산을 아예 빼고 준다. 여기서 null을
    // 주면 잔고 0인 계좌가 '확인 불가'가 되어, 자금을 받으러 갈지 키를
    // 고칠지 알 수 없게 된다.
    const r = usdtFromFuturesBalances(okRes([{ asset: 'BNB', balance: 1, availableBalance: 1 }]));
    eq(r.ok, true);
    eq(r.availableMargin, 0);
  });

  test('조회가 실패했으면 0으로 넘기지 않는다', () => {
    const r = usdtFromFuturesBalances({ success: false, message: '[-2015] Invalid API-key' });
    eq(r.ok, false);
    assert((r.error || '').includes('-2015'), r.error || '');
  });

  test('success인데 목록이 없으면 응답 모양이 바뀐 것이다 — 0으로 치지 않는다', () => {
    // 예전 코드가 정확히 이 경우를 0으로 만들었다.
    eq(usdtFromFuturesBalances({ success: true }).ok, false);
    eq(usdtFromFuturesBalances({ success: true, balance: 500, available: 400 }).ok, false);
  });

  test('숫자가 아닌 잔고는 0이 아니라 실패다', () => {
    const r = usdtFromFuturesBalances(okRes([{ asset: 'USDT', balance: 'x', availableBalance: null }]));
    eq(r.ok, false);
  });

  console.log('[현물 보유 — 못 읽은 잔고를 0으로 적지 않는다]');

  // 2026-12-05 실측 RED 5건. 세 라우트가 각자 이렇게 적고 있었다:
  //   const hit = (Array.isArray(balances) ? balances : [])
  //     .find(b => String(b.currency).toUpperCase() === base);
  //   heldQty = hit ? (Number(hit.free) || 0) + (Number(hit.locked) || 0) : 0;
  //   holdingsReadable = true;
  // 바로 위 `usdtFromFuturesBalances` 가 **선물** 쪽에서 같은 일을 올바르게
  // 하고 있었다 — 현물 쪽에만 그 짝이 없었다.

  test('★ 잔고 목록을 못 읽은 것을 "보유 0 · 읽었음"으로 적지 않는다', () => {
    for (const bad of [undefined, null, { code: -1021, msg: 'recvWindow' }, '응답', 0, true]) {
      const r = readSpotHeld(bad, 'BTC');
      eq(r.qty, null, `입력 ${JSON.stringify(bad)}`);
      eq(r.listOk, false, `입력 ${JSON.stringify(bad)}`);
      assert(r.reason.includes('보유 0 이라는 뜻이 아닙니다'), r.reason);
    }
  });

  test('★ 목록은 읽었고 그 종목이 없으면 0 이다 — 이건 사실이다 (대조군)', () => {
    // 위 선물 함수가 세운 규칙: "없는 자산은 0이다, 모르는 게 아니다."
    const r = readSpotHeld([{ currency: 'ETH', free: 1, locked: 0 }], 'BTC');
    eq(r.qty, 0);
    eq(r.listOk, true);
    eq(r.reason, '');
  });

  test('★ 수량이 숫자가 아니면 모름이다 (API 필드명 변경이 이 모양이다)', () => {
    for (const bad of [undefined, null, '', '  ', '1.5', '0x10', true, [], {}, NaN, Infinity]) {
      const r = readSpotHeld([{ currency: 'BTC', free: bad, locked: 0 }], 'BTC');
      eq(r.qty, null, `free ${JSON.stringify(bad)}`);
      eq(r.listOk, true, `free ${JSON.stringify(bad)}`);
      assert(r.reason.includes('0 으로 세지 않습니다'), r.reason);
    }
    // locked 쪽도 같다
    eq(readSpotHeld([{ currency: 'BTC', free: 1 }], 'BTC').qty, null);
  });

  test('★ 읽히면 free + locked 다 (관문을 더한 것이 기능을 없앤 것이 아니다)', () => {
    eq(readSpotHeld([{ currency: 'btc', free: 0.4, locked: 0.1 }], 'BTC').qty, 0.5);
    eq(readSpotHeld([{ currency: ' BTC ', free: 2, locked: 0 }], 'btc').qty, 2);
    eq(readSpotHeld([{ currency: 'BTC', free: 0, locked: 0 }], 'BTC').qty, 0);
  });

  test('★ freeOnly 는 팔 수 있는 수량만 센다 — 잠긴 물량을 팔려 하지 않는다', () => {
    eq(readSpotHeld([{ currency: 'BTC', free: 0.4, locked: 9 }], 'BTC', { freeOnly: true }).qty, 0.4);
    // locked 를 못 읽어도 free 만 쓰므로 막지 않는다
    eq(readSpotHeld([{ currency: 'BTC', free: 0.4 }], 'BTC', { freeOnly: true }).qty, 0.4);
    // 그래도 free 를 못 읽으면 모름이다
    eq(readSpotHeld([{ currency: 'BTC', locked: 1 }], 'BTC', { freeOnly: true }).qty, null);
  });

  test('★ 종목 이름이 비어 있으면 0 이라고 하지 않는다', () => {
    const r = readSpotHeld([{ currency: 'BTC', free: 1, locked: 0 }], '   ');
    eq(r.qty, null);
    assert(r.reason.includes('종목 이름'), r.reason);
  });

  console.log('[현물 총 평가액 — 못 읽은 잔고가 있으면 총액은 모름]');

  test('★ 못 읽은 잔고를 0 으로 접어 총액을 단정하지 않는다', () => {
    // 실측 RED: BTC 0.5 와 free:NaN 인 ETH 를 넣으면 총액이 $50,000 으로
    // 단정됐다 — BTC 비중이 100% 로 보이고, pricing.ts 주석대로
    // "리밸런싱이 그 비중을 근거로 팔아버린다".
    const r = readSpotAmounts([
      { currency: 'BTC', free: 0.5, locked: 0 },
      { currency: 'ETH', free: NaN, locked: NaN },
    ]);
    eq(r.assets.length, 1);
    eq(r.assets[0].asset, 'BTC');
    eq(r.unreadable, 1);
    eq(spotTotalKnown(r), false);     // → 호출부가 총액을 null 로 둔다
  });

  test('★ 목록 자체를 못 읽으면 "못 읽은 행 0건"이 아니라 모름이다', () => {
    for (const bad of [undefined, null, '응답', {}, 0]) {
      const r = readSpotAmounts(bad);
      eq(r.assets.length, 0, `입력 ${JSON.stringify(bad)}`);
      eq(r.unreadable, null, `입력 ${JSON.stringify(bad)}`);
      eq(spotTotalKnown(r), false);
    }
    eq(spotTotalKnown(null), false);
  });

  test('★ 전부 읽히면 총액을 낼 수 있다 (대조군)', () => {
    const r = readSpotAmounts([
      { currency: 'BTC', free: 0.5, locked: 0 },
      { currency: 'ETH', free: 2, locked: 1 },
    ]);
    eq(r.assets.length, 2);
    eq(r.unreadable, 0);
    eq(spotTotalKnown(r), true);
  });

  test('★ 이름이 비거나 행이 객체가 아니면 빼고 센다', () => {
    const r = readSpotAmounts([{ currency: '  ', free: 1, locked: 0 }, null, 7, { free: 1, locked: 0 }]);
    eq(r.assets.length, 0);
    eq(r.unreadable, 4);
  });

  // ── 자체 검수 (2026-12-05) — #961 에서 지적받은 모양이 여기에도 있었다 ──
  //
  // 지적을 받고 **이 함수에도 있는지 실제로 돌려 확인했다.** 세 건이 있었다.
  // 하나(읽을 수 있는 다른 자산의 수량을 못 읽은 경우)는 결함이 아니어서
  // 고치지 않았고, 그 경계도 아래에 고정한다.

  test('★ 자체검수① 종목을 못 읽은 행이 있으면 "보유 0"을 확인하지 못했다고 적는다', () => {
    // 그 행이 질문한 자산일 수 있다.
    const r = readSpotHeld([{ currency: null, free: 2, locked: 0 }], 'BTC');
    eq(r.qty, null);                       // 예전엔 0 이었다
    eq(r.listOk, true);
    assert(r.reason.includes('종목을 읽지 못한'), r.reason);
    assert(r.reason.includes('BTC'), r.reason);
  });

  test('★ 자체검수② 행이 객체가 아니어도 같다 (셈에 들어간다)', () => {
    const r = readSpotHeld([null, 7, { currency: 'ETH', free: 1, locked: 0 }], 'BTC');
    eq(r.qty, null);
    assert(r.reason.includes('2건'), r.reason);
  });

  test('★ 자체검수③ 찾았더라도 종목 미상 행이 있으면 합계를 확인한 것이 아니다', () => {
    // 그 미상 행이 같은 자산의 다른 줄일 수 있다.
    const r = readSpotHeld([{ currency: 'BTC', free: 0.4, locked: 0 }, { currency: '', free: 2, locked: 0 }], 'BTC');
    eq(r.qty, null);
    assert(r.reason.includes('합계를 확인하지 못했습니다'), r.reason);
  });

  test('★ 자체검수④ free + locked 의 합이 유한을 벗어나면 수량으로 쓰지 않는다', () => {
    const r = readSpotHeld(
      [{ currency: 'BTC', free: Number.MAX_VALUE, locked: Number.MAX_VALUE }], 'BTC');
    eq(r.qty, null);                       // 예전엔 Infinity 였다
    assert(r.reason.includes('유한하지 않습니다'), r.reason);
    // freeOnly 는 한 칸만 쓰므로 넘치지 않는다
    eq(readSpotHeld([{ currency: 'BTC', free: Number.MAX_VALUE, locked: Number.MAX_VALUE }],
      'BTC', { freeOnly: true }).qty, Number.MAX_VALUE);
  });

  test('★ 자체검수 경계 — 읽을 수 있는 다른 자산은 세지 않는다 (관문을 넓히지 않는다)', () => {
    // `'ETH'` 는 읽혔고 BTC 가 아니다. 그 수량을 못 읽은 것이 **BTC 의
    // 부재를 흐리지 않는다.** 관문을 필요 이상으로 넓히면 멀쩡한 조회가
    // 전부 "모름" 이 된다 — 그것도 거짓이다.
    const r = readSpotHeld([{ currency: 'ETH', free: NaN, locked: NaN }], 'BTC');
    eq(r.qty, 0);
    eq(r.listOk, true);
    eq(r.reason, '');
    // 다 읽힌 목록에서 없는 자산도 그대로 0 이다
    eq(readSpotHeld([{ currency: 'ETH', free: 1, locked: 0 }], 'BTC').qty, 0);
  });

  test('같은 자산의 두 잔고 행은 첫 행만 보유라고 단정하지 않는다', () => {
    const rows = [{ currency: 'BTC', free: 0.4, locked: 0 },
      { currency: ' btc ', free: 0.6, locked: 0 }];
    eq(readSpotHeld(rows, 'BTC').qty, null);
  });

  test('뒤의 같은 자산 수량이 깨져도 첫 행으로 조회 성공을 만들지 않는다', () => {
    eq(readSpotHeld([{ currency: 'BTC', free: 0.4, locked: 0 },
      { currency: 'BTC', free: NaN, locked: 0 }], 'BTC').qty, null);
  });

  test('매도 계획의 freeOnly도 중복 자산 첫 행을 가용량으로 쓰지 않는다', () => {
    eq(readSpotHeld([{ currency: 'BTC', free: 0.4 },
      { currency: 'BTC', free: 0.6 }], 'BTC', { freeOnly: true }).qty, null);
  });

  test('boolean 통화 이름을 평가 가능한 자산으로 만들지 않는다', () => {
    const r = readSpotAmounts([{ currency: true, free: 1, locked: 0 }]);
    eq(spotTotalKnown(r), false);
    eq(r.assets.length, 0);
    eq(r.unreadable, 1);
  });

  test('객체 통화 이름을 문자열 자산으로 만들지 않는다', () => {
    const r = readSpotAmounts([{ currency: {}, free: 1, locked: 0 }]);
    eq(spotTotalKnown(r), false);
    eq(r.assets.length, 0);
  });

  test('잔고 행 판독과 평가액 합산의 유한성은 별도 계약이다', () => {
    const r = readSpotAmounts([{ currency: 'BTC',
      free: Number.MAX_VALUE, locked: Number.MAX_VALUE }]);
    eq(spotTotalKnown(r), true);
    eq(r.assets.length, 1);
  });

  test('같은 자산 중복 행을 합산하거나 첫 행만 남겨 총액을 단정하지 않는다', () => {
    const r = readSpotAmounts([{ currency: 'BTC', free: 0.4, locked: 0 },
      { currency: ' btc ', free: 0.6, locked: 0 },
      { currency: 'ETH', free: 2, locked: 0 }]);
    eq(spotTotalKnown(r), false);
    eq(r.unreadable, 2);
    eq(r.assets.length, 1);
    eq(r.assets[0].asset, 'ETH');
  });

  test('현물 평가액 합계 overflow를 알려진 부분합계나 총액으로 쓰지 않는다', () => {
    const t = buildWalletTree(spot({ assets: [
      { asset: 'BTC', free: 1, locked: 0, valueUsd: Number.MAX_VALUE },
      { asset: 'ETH', free: 1, locked: 0, valueUsd: Number.MAX_VALUE },
    ] }), fut());
    eq(t.spotKnownValueUsd, null);
    eq(t.spotValueUsd, null);
    eq(t.totalUsd, null);
  });

  test('비유한 개별 평가액은 미평가 자산으로 남기고 유한한 부분합계만 표시한다', () => {
    for (const valueUsd of [NaN, Infinity, -Infinity]) {
      const t = buildWalletTree(spot({ assets: [
        { asset: 'BTC', free: 1, locked: 0, valueUsd: 10 },
        { asset: 'ETH', free: 1, locked: 0, valueUsd },
      ] }), fut());
      eq(t.spotKnownValueUsd, 10);
      eq(t.spotValueUsd, null);
      eq(t.spotUnpriced[0], 'ETH');
    }
  });

  test('선물 지갑과 미실현손익의 합계 overflow도 순자산 미확인이다', () => {
    const t = buildWalletTree(spot(), fut({
      walletBalance: Number.MAX_VALUE, unrealizedPnl: Number.MAX_VALUE,
    }));
    eq(t.futuresEquity, null);
    eq(t.totalUsd, null);
  });

  test('각 지갑의 값이 유한해도 통합 합계가 넘치면 총자산은 미확인이다', () => {
    const t = buildWalletTree(spot({ assets: [
      { asset: 'BTC', free: 1, locked: 0, valueUsd: Number.MAX_VALUE },
    ] }), fut({ walletBalance: Number.MAX_VALUE, unrealizedPnl: 0 }));
    eq(t.spotValueUsd, Number.MAX_VALUE);
    eq(t.futuresEquity, Number.MAX_VALUE);
    eq(t.totalUsd, null);
  });

  test('비중 분모의 합계가 넘치면 모든 자산을 0퍼센트로 표시하지 않는다', () => {
    eq(spotAllocation(spot({ assets: [
      { asset: 'BTC', free: 1, locked: 0, valueUsd: Number.MAX_VALUE },
      { asset: 'ETH', free: 1, locked: 0, valueUsd: Number.MAX_VALUE },
    ] })).length, 0);
  });

  test('★ 배선 — 세 라우트가 제 나름의 보유 판정으로 되돌아가지 않는다', () => {
    const ROUTES = [
      'src/app/api/strategies/spot/route.ts',
      'src/app/api/strategies/spot/plan/route.ts',
      'src/app/api/strategies/combined/route.ts',
    ];
    for (const rel of ROUTES) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8');
      assert(src.includes("from '@/lib/markets/wallets'"), `${rel}: 정본을 import 하지 않는다`);
      assert(src.includes('readSpotHeld('), `${rel}: 정본을 부르지 않는다`);
      // 못 읽은 수량을 0 으로 접던 그 식
      assert(!src.includes('Number(hit.free)'), `${rel}: 다시 수량을 접는다`);
      assert(!src.includes('Number(hit.locked)'), `${rel}: 다시 수량을 접는다`);
    }
    // 총 평가액 경로는 spot/route.ts 하나다
    const spot = readFileSync(join(process.cwd(), ROUTES[0]), 'utf8');
    assert(spot.includes('spotTotalKnown('), '총액 관문을 쓰지 않는다');
    assert(spot.includes('readSpotAmounts('), '잔고 목록 판정을 쓰지 않는다');

    // ★ 체결 판정도 같은 세 라우트가 정본을 쓴다. 각자 정렬하면 또 갈린다.
    for (const rel of ROUTES) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8');
      assert(src.includes('readSpotTrades('), `${rel}: 체결 정본을 부르지 않는다`);
      assert(src.includes('spotTradesKnown('), `${rel}: 못 읽은 체결 관문을 쓰지 않는다`);
      // 못 읽은 시각을 0 으로 접던 그 식, 칸 없는 방향을 매도로 읽던 그 식
      assert(!src.includes('Number(t.time) || 0'), `${rel}: 다시 시각을 0 으로 접는다`);
      assert(!src.includes('!!t.isBuyer'), `${rel}: 다시 칸 없는 방향을 매도로 읽는다`);
    }
  });

  // ────────────────────────────────────────────────────────────────
  // 체결 내역 — **못 읽은 줄이 평균 매수가를 바꾸지 않는다**
  //
  // `computeCostBasis` 는 "시간 오름차순 입력을 가정한다 — 순서가
  // 뒤집히면 원가가 틀린다"를 자기 주석에 계약으로 적어 뒀는데, 네
  // 호출부가 전부 `Number(t.time) || 0` 으로 읽어서 **시각을 못 읽은
  // 체결이 가장 오래된 것**이 되고 있었다. 실측값은 아래 시험에 그대로
  // 들어 있다.
  // ────────────────────────────────────────────────────────────────
  console.log('[체결 내역 — 못 읽은 줄을 평균가에 섞지 않는다]');

  /** 거래소가 주는 모양: 수량·가격·수수료는 문자열, 시각은 숫자 */
  const T = (over: Record<string, unknown> = {}) => ({
    id: 1, time: 1000, isBuyer: true, qty: '1', price: '100',
    commission: '0', commissionAsset: 'USDT', ...over,
  });

  test('목록이 아니면 못 읽은 수가 null 이다 — 0 이 아니다', () => {
    for (const v of [null, undefined, {}, 'x', 7]) {
      const r = readSpotTrades(v, 'BTC');
      eq(r.unreadable, null, `${JSON.stringify(v) ?? String(v)} 를 "체결 0건"으로 읽었다`);
      eq(r.trades.length, 0);
      eq(spotTradesKnown(r), false);
      assert(r.reason.includes('거래가 없다는 뜻이 아닙니다'), r.reason);
    }
    eq(spotTradesKnown(null), false, 'null 을 "읽었다"로 읽었다');
  });

  test('빈 목록은 진짜 0 건이다 — 그건 읽은 것이다', () => {
    const r = readSpotTrades([], 'BTC');
    eq(r.unreadable, 0);
    eq(r.total, 0);
    eq(spotTradesKnown(r), true, '빈 체결 내역을 "못 읽었다"로 막으면 신규 계좌가 막힌다');
  });

  test('기초자산 이름이 비면 거부한다 — 수수료가 수량을 줄였는지 알 수 없다', () => {
    for (const b of ['', '   ', null as any, undefined as any]) {
      const r = readSpotTrades([T()], b);
      eq(r.unreadable, null, `base=${JSON.stringify(b)} 인데 평균가를 냈다`);
      eq(spotTradesKnown(r), false);
    }
  });

  test('정상 체결은 시간 오름차순으로 정렬된다', () => {
    const r = readSpotTrades(
      [T({ id: 3, time: 3000 }), T({ id: 1, time: 1000 }), T({ id: 2, time: 2000 })], 'BTC');
    eq(r.unreadable, 0);
    eq(r.trades.map(t => t.time).join(','), '1000,2000,3000');
    eq(r.trades[0].baseAsset, 'BTC');
  });

  test('★ 시각을 못 읽은 체결이 있으면 평균가를 내지 않는다 (예전엔 가장 오래된 것이 됐다)', () => {
    // 매수 1@100 → 매도 1@200 → 매수 1@300.  올바른 값: 보유 1 · 평균가 300
    const rows = (badTime: unknown) => [
      T({ id: 1, time: 1000, isBuyer: true,  qty: '1', price: '100' }),
      T({ id: 2, time: badTime, isBuyer: false, qty: '1', price: '200' }),
      T({ id: 3, time: 3000, isBuyer: true,  qty: '1', price: '300' }),
    ];
    // 기준: 시각이 정상이면 평균가 300
    const ok = readSpotTrades(rows(2000), 'BTC');
    eq(ok.unreadable, 0);
    eq(computeCostBasis(ok.trades).avgPrice, 300, '정상 입력의 평균가가 300 이 아니다');

    // 예전 식 `Number(t.time) || 0` 이 만들던 값: 평균가 200 · 보유 2
    for (const bad of [null, undefined, '', 'abc', {}, [], true, false, NaN, 0, -5]) {
      const r = readSpotTrades(rows(bad), 'BTC');
      eq(r.unreadable, 1, `time=${JSON.stringify(bad) ?? String(bad)} 를 읽었다고 적었다`);
      eq(r.trades.length, 0, '못 읽은 줄이 있는데 체결을 돌려줬다 — 일부로 낸 평균 원가가 나간다');
      eq(spotTradesKnown(r), false);
      assert(r.reason.includes('평균 원가가 아닙니다'), r.reason);
    }
  });

  test('★ isBuyer 칸이 없는 것은 매도가 아니다 (예전엔 실현손익을 지어냈다)', () => {
    // 매수 2@100 → (방향 모름) 1@500.  예전 식은 매도로 읽어 실현손익 400 을 적었다.
    const rows = (dir: unknown) => [
      T({ id: 1, time: 1000, isBuyer: true, qty: '2', price: '100' }),
      { id: 2, time: 2000, qty: '1', price: '500', commission: '0', commissionAsset: 'USDT',
        ...(dir === undefined ? {} : { isBuyer: dir }) },
    ];
    for (const dir of [undefined, 'true', 'false', 1, 0, null, {}]) {
      const r = readSpotTrades(rows(dir), 'BTC');
      eq(r.unreadable, 1, `isBuyer=${JSON.stringify(dir) ?? String(dir)} 를 방향으로 읽었다`);
      eq(r.trades.length, 0);
    }
    // 실제 boolean 이면 읽는다
    const buy = readSpotTrades(rows(true), 'BTC');
    eq(buy.unreadable, 0);
    const basis = computeCostBasis(buy.trades);
    eq(basis.qty, 3);
    eq(basis.realizedPnl, 0, '매수를 매도로 읽어 실현손익을 지어냈다');
  });

  test('★ 수량·가격을 못 읽은 줄은 조용히 버려지지 않고 거부된다', () => {
    for (const field of ['qty', 'price'] as const) {
      for (const bad of [null, undefined, '', '  ', 'abc', {}, [], true, false, NaN, 0, '0', -1, '-1']) {
        const r = readSpotTrades([T(), T({ id: 2, time: 2000, [field]: bad })], 'BTC');
        eq(r.unreadable, 1, `${field}=${JSON.stringify(bad) ?? String(bad)} 를 읽었다고 적었다`);
        eq(r.trades.length, 0, `${field} 를 못 읽은 줄을 버리고 나머지로 평균가를 냈다`);
      }
    }
  });

  test('수수료 0 은 정상이고, 못 읽은 수수료·음수는 거부한다', () => {
    eq(readSpotTrades([T({ commission: '0' })], 'BTC').unreadable, 0, '수수료 0 을 막았다 — 면제 계정이 막힌다');
    eq(readSpotTrades([T({ commission: 0 })], 'BTC').unreadable, 0);
    for (const bad of [null, undefined, '', 'abc', {}, true, -1, '-0.5', NaN]) {
      eq(readSpotTrades([T({ commission: bad })], 'BTC').unreadable, 1,
        `commission=${JSON.stringify(bad) ?? String(bad)} 를 읽었다고 적었다`);
    }
  });

  test('수수료 자산을 모르면 거부한다 — 그 수수료가 수량을 줄였는지 알 수 없다', () => {
    for (const bad of [null, undefined, '', '   ', 7, {}, true]) {
      eq(readSpotTrades([T({ commissionAsset: bad })], 'BTC').unreadable, 1,
        `commissionAsset=${JSON.stringify(bad) ?? String(bad)} 인데 읽었다고 적었다`);
    }
    // 기초자산으로 낸 수수료는 받은 수량을 줄인다 — 대소문자가 갈리면 그 보정이 사라진다
    const r = readSpotTrades([T({ qty: '2', price: '100', commission: '0.1', commissionAsset: 'btc' })], 'BTC');
    eq(r.unreadable, 0);
    eq(r.trades[0].commissionAsset, 'BTC', '소문자 자산명이 기초자산과 갈렸다');
    eq(computeCostBasis(r.trades).qty, 1.9, '코인으로 낸 수수료가 보유에서 빠지지 않았다');
  });

  test('문자열 숫자를 받는다 — 거래소가 문자열로 준다', () => {
    const r = readSpotTrades([T({ qty: ' 1.5 ', price: '200.25', time: '1500' })], 'BTC');
    eq(r.unreadable, 0);
    eq(r.trades[0].qty, 1.5);
    eq(r.trades[0].price, 200.25);
    eq(r.trades[0].time, 1500);
  });

  test('같은 밀리초의 분할 체결은 id 로 가른다 — 순서가 원가를 바꾼다', () => {
    // 같은 ms 에 매수 1@100 과 매도 1@100. 매수가 먼저여야 원가가 맞는다.
    const r = readSpotTrades([
      T({ id: 9, time: 1000, isBuyer: false, qty: '1', price: '100' }),
      T({ id: 8, time: 1000, isBuyer: true,  qty: '1', price: '100' }),
    ], 'BTC');
    eq(r.unreadable, 0);
    eq(r.trades.map(t => t.isBuyer).join(','), 'true,false', 'id 순서를 쓰지 않았다');
  });

  test('id 를 못 읽으면 받은 순서를 유지한다 — 지어낸 순서를 넣지 않는다', () => {
    const r = readSpotTrades([
      T({ id: null, time: 1000, isBuyer: true,  qty: '1', price: '100' }),
      T({ id: 'x',  time: 1000, isBuyer: false, qty: '1', price: '100' }),
    ], 'BTC');
    eq(r.unreadable, 0, 'id 는 원가 계산에 필요하지 않다 — 그것으로 거부하면 안 된다');
    eq(r.trades.map(t => t.isBuyer).join(','), 'true,false');
  });

  test('객체가 아닌 줄도 센다', () => {
    const r = readSpotTrades([T(), null, 7, 'x', undefined], 'BTC');
    eq(r.unreadable, 4);
    eq(r.total, 5);
    eq(r.trades.length, 0);
  });
}
