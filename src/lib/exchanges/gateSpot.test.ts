// src/lib/exchanges/gateSpot.test.ts
//
// `gateSpot.ts`의 시험이 0건이었다. 이 파일은 **실계좌 현물 주문 경로**다.
//
// 무엇이 고장나 있었나 — 기준 SHA에서 탐침을 돌려 잡았다
// ──────────────────────────────────────────────────────
// `getGateSpotBalances`는 금액 칸을 `Number(b?.available) || 0`으로 읽었다.
// 그래서 거래소가 **행은 보냈는데 금액 칸을 못 읽는** 경우(빈 칸 · 공백 ·
// 깨진 문자열 · 객체 · 배열) 보유가 **0**이 되었다.
//
// 그 0이 `spotOrderExecutor`의 매도 전 보유 확인으로 흘러가서, 사용자는
// 이 문구를 봤다:
//
//     보유 수량(0)보다 많이 팔 수 없습니다 (요청 5). 현물에는 공매도가 없습니다.
//
// **거래소 증거 없이 "당신은 0개 가지고 있다"를 단정한 것이다.** 사용자가
// 실제로 얼마를 들고 있는지 확인한 적이 없다. 두 경우는 다르다:
//
//     목록에 그 통화가 없다  → 0      (받은 목록이 증거다)
//     행은 있는데 칸을 못 읽음 → null  (확인하지 못했다)
//
// `checkIntent`는 이미 `heldQty == null`을 "확인하지 못해 보류"로 갈라 두고
// 있었다 — 어느 쪽도 주문을 내보내지 않지만, 한쪽은 **사실을 적고** 다른
// 쪽은 **없는 사실을 지어낸다.**
//
// 네트워크를 타지 않는다 — 판정은 모두 순수 함수다.

import { test, eq, assert } from '../../test/harness';
import { spotAmountOrNull, spotFreeOf, spotBalancesFromRaw, type GateSpotBalance } from './gateSpot';
// **상대경로여야 한다.** 이 저장소의 mjs 하네스는 src를 node_modules 없이
// 컴파일해 돌리므로 `@/` 별칭은 런타임 require에서 깨진다.
import { checkIntent } from '../markets/marketType';

const row = (currency: string, free: unknown, locked: unknown = '0'): GateSpotBalance =>
  ({ currency, free: spotAmountOrNull(free), locked: spotAmountOrNull(locked) });

export function runGateSpotBalanceTests() {

  // ── ① 읽을 수 있는 값은 그대로 ────────────────────────────
  for (const [raw, want] of [
    ['5.5', 5.5], ['0', 0], ['0.00000001', 0.00000001], [' 7 ', 7],
    ['1e-8', 1e-8], [0, 0], [12.25, 12.25], ['-3', -3],
  ] as Array<[unknown, number]>) {
    test(`금액을 읽을 수 있으면 그대로 쓴다: ${JSON.stringify(raw)}`, () => {
      eq(spotAmountOrNull(raw), want);
    });
  }

  // ── ② 못 읽은 칸은 null — 0으로 적지 않는다 ───────────────
  //
  // `' '`와 `[]`가 목록에 있는 이유: `Number(' ')`와 `Number([])`는 둘 다
  // **0**이다. `Number()` 하나로 판정하면 이 둘이 '보유 0'으로 들어온다.
  for (const raw of [
    undefined, null, '', ' ', '\t', 'abc', 'NaN', {}, [], [1], true, false,
    NaN, Infinity, -Infinity,
  ] as unknown[]) {
    test(`못 읽은 금액을 0으로 적지 않는다: ${JSON.stringify(raw)}`, () => {
      eq(spotAmountOrNull(raw), null, `${JSON.stringify(raw)} 가 숫자로 통과했다`);
    });
  }

  // ── ③ 보유 수량 판정 — 0과 모름을 가른다 ─────────────────
  test('목록에 그 통화가 없으면 0이다 — 받은 목록이 증거다', () => {
    eq(spotFreeOf([row('ETH', '3')], 'BTC'), 0);
    eq(spotFreeOf([], 'BTC'), 0);
  });

  test('행은 있는데 금액 칸을 못 읽으면 null이다 — 0이 아니다', () => {
    eq(spotFreeOf([row('BTC', '')], 'BTC'), null);
    eq(spotFreeOf([row('BTC', ' ')], 'BTC'), null);
    eq(spotFreeOf([row('BTC', 'abc')], 'BTC'), null);
    eq(spotFreeOf([row('BTC', [])], 'BTC'), null);
    eq(spotFreeOf([row('BTC', undefined)], 'BTC'), null);
  });

  test('읽은 보유는 그대로 돌려준다', () => {
    eq(spotFreeOf([row('BTC', '5.5'), row('ETH', '1')], 'BTC'), 5.5);
    eq(spotFreeOf([row('BTC', '0')], 'BTC'), 0);   // 거래소가 0이라고 말했다
  });

  test('목록이 배열이 아니어도 던지지 않는다', () => {
    eq(spotFreeOf(null as any, 'BTC'), null);
    eq(spotFreeOf(undefined as any, 'BTC'), null);
  });

  for (const [name, raw] of [
    ['object', {}], ['null', null], ['string', 'bad'], ['boolean', false],
    ['null row', [null]], ['missing currency', [{ available: '7' }]],
    ['blank currency', [{ currency: ' ', available: '7' }]],
    ['array currency', [{ currency: ['BTC'], available: '7' }]],
    ['duplicate amount', [{ currency: 'BTC', available: '7' }, { currency: 'BTC', available: '2' }]],
    ['duplicate unreadable', [{ currency: 'BTC', available: '7' }, { currency: 'btc', available: null }]],
  ] as Array<[string, unknown]>) {
    test(`an unreadable or ambiguous snapshot cannot prove zero holdings: ${name}`, () => {
      const balances = spotBalancesFromRaw(raw);
      eq(balances, null);
      const verdict = checkIntent({ market: 'SPOT', side: 'SELL', quantity: 5,
        heldQty: spotFreeOf(balances as any, 'BTC') });
      eq(verdict.ok, false);
      assert(/확인하지 못/.test(verdict.reason || ''), 'unknown snapshot became a known holding');
    });
  }

  test('valid snapshots preserve absent currency, explicit zero and available quantity', () => {
    eq(spotFreeOf(spotBalancesFromRaw([])!, 'BTC'), 0);
    eq(spotFreeOf(spotBalancesFromRaw([{ currency: 'ETH', available: '3' }])!, 'BTC'), 0);
    eq(spotFreeOf(spotBalancesFromRaw([{ currency: 'BTC', available: '0' }])!, 'BTC'), 0);
    const balances = spotBalancesFromRaw([{ currency: 'btc', available: '7', locked: null }])!;
    eq(spotFreeOf(balances, 'BTC'), 7);
    eq(balances[0].locked, null);
  });

  test('duplicate normalized target rows do not select the first amount', () => {
    eq(spotFreeOf([row('BTC', '7'), row('BTC', '2')], 'BTC'), null);
  });

  // ── ④ 매도 관문에 닿는 문구 — 없는 사실을 지어내지 않는다 ──
  const sell = (rows: GateSpotBalance[], qty: number) =>
    checkIntent({ market: 'SPOT', side: 'SELL', quantity: qty,
      heldQty: spotFreeOf(rows, 'BTC') });

  for (const bad of ['', ' ', 'abc', {}, [], undefined, null] as unknown[]) {
    test(`못 읽은 보유로 "보유 수량(0)"을 적지 않는다: ${JSON.stringify(bad)}`, () => {
      const v = sell([row('BTC', bad)], 5);
      eq(v.ok, false);                       // 주문은 나가지 않는다
      assert(!/보유 수량\(0\)/.test(v.reason || ''),
        `거래소 증거 없이 보유 0을 단정했다: ${v.reason}`);
      assert(/확인하지 못/.test(v.reason || ''),
        `확인하지 못했다는 사실을 적지 않았다: ${v.reason}`);
    });
  }

  test('읽은 보유가 모자라면 그 숫자를 적어 막는다', () => {
    const v = sell([row('BTC', '1')], 5);
    eq(v.ok, false);
    assert(/보유 수량\(1\)/.test(v.reason || ''), `읽은 보유를 적지 않았다: ${v.reason}`);
  });

  test('읽은 보유가 충분하면 통과한다', () => {
    eq(sell([row('BTC', '5.5')], 5).ok, true);
    eq(sell([row('BTC', '5')], 5).ok, true);
  });

  test('목록에 없어서 0인 경우는 그 0을 적어 막는다 — 이건 거짓이 아니다', () => {
    const v = sell([row('ETH', '3')], 5);
    eq(v.ok, false);
    assert(/보유 수량\(0\)/.test(v.reason || ''), `받은 목록의 0을 적지 않았다: ${v.reason}`);
  });
}
