// src/lib/engine/paperHoldingRow.test.ts
//
// **막으려는 사고: 「모른다」가 화면에서 「0」 또는 「없음」이 되는 것.**
//
// `paper_holdings`(088)의 집계 칸은 NULL로 나올 수 있다 —
// `remaining_entry_fee_basis`는 088이 나중에 더한 `NUMERIC` 칸이고
// (DEFAULT도 NOT NULL도 없다), `SUM()`은 그 묶음이 전부 비어 있으면 NULL을
// 준다. `Number(null)`은 0이다.
//
// 같은 칸을 보는 **쓰기 경로는 이미 fail-closed다.** 088의
// `paper_sell_holding`은 그 줄을 `UNREADABLE_LOT`으로 거부한다. 읽기
// 경로만 그 규칙을 몰랐고, 그래서 버튼은 열려 있고 DB만 거부했다.
// 이 파일이 **두 경로가 같은 판정을 쓰는 것**을 값으로 고정한다.
import { test, eq, assert } from '../../test/harness';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  paperHoldingRow, holdingMoneyOrNull, holdingLotsOrNull, holdingTextOrNull,
  holdingUnreadable, holdingUnreadableReason, holdingIdentityUnreadable,
} from './paperHoldingRow';
import { holdingFor, sellGate, sellSubmitLabel, sellRequestOf } from '../trading/sellPlan';
import { orderCapability } from '../trading/capability';

/** 집계 한 줄. 모든 칸이 읽히는 상태에서 하나씩 깨뜨린다 */
const RAW = (o: Record<string, unknown> = {}) => ({
  h_symbol: 'BTCUSDT', h_market: 'SPOT',
  h_quantity: '0.5', h_notional: '50000', h_fee_basis: '25',
  h_avg_price: '100000', h_lots: 2, ...o,
});

const SPOT_OK = orderCapability('SPOT', 'PARTIAL_CLOSE');
const HALF = sellRequestOf({ mode: 'PERCENT', percent: 50, quantityText: '' });

/** 화면이 실제로 쓰는 경로 그대로: 응답 한 줄 → 보유 고르기 → 매도 관문 */
function gateFor(rows: readonly any[], symbol = 'BTCUSDT', market = 'SPOT') {
  const holding = holdingFor(rows as any, symbol, market);
  const gate = sellGate({ supported: SPOT_OK, holdingRead: true, holding, request: HALF });
  return { holding, gate, label: sellSubmitLabel(gate, symbol) };
}

/**
 * 실제 `/api/paper/holdings` GET을 컴파일해 실행한다. 전역 mock은 쓰지 않고,
 * 허용 목록에 없는 의존은 **던진다** — 라우트가 몰래 다른 곳을 읽으면 터진다.
 */
async function holdingsRouteFixture(rpcRows: unknown, rpcError: unknown = null) {
  const routeFile = join(__dirname, '..', '..', 'app', 'api', 'paper', 'holdings', 'route.js');
  const js = readFileSync(routeFile, 'utf8');
  const dependencies: Record<string, unknown> = {
    'next/server': require('next/server'),
    '@/lib/supabase/admin': {
      resolveUserId: async () => 'fixture-user',
      getSupabaseAdmin: () => ({
        rpc: async (fn: string) => fn === 'paper_holdings'
          ? { data: rpcRows, error: rpcError }
          : { data: null, error: { message: 'fixture: 예상치 못한 rpc ' + fn } },
      }),
    },
    '@/lib/engine/paperHoldingScope': {
      resolveHoldingScope: async () => ({ ok: true, accountId: 'fixture-acct', challengeId: null }),
      holdingScopeFailed: (s: any) => !s || s.ok !== true,
    },
    // ★ 판정 정본은 **스텁하지 않는다.** 라우트가 실제로 부르는 그 파일이다.
    '@/lib/engine/paperHoldingRow': require('./paperHoldingRow'),
  };
  const fixtureRequire = (id: string) => {
    if (!(id in dependencies)) throw new Error('fixture dependency not allowed: ' + id);
    return dependencies[id];
  };
  const fixtureFetch = async () => { throw new Error('fixture network not allowed'); };
  const compiled = { exports: {} as any };
  new Function('require', 'module', 'exports', 'fetch', js)(
    fixtureRequire, compiled, compiled.exports, fixtureFetch);
  const request = {
    headers: { get: () => 'fixture' },
    nextUrl: new URL('https://fixture.invalid/api/paper/holdings'),
  };
  const response = await compiled.exports.GET(request);
  return { status: response.status as number, body: await response.json() };
}

export function runPaperHoldingRowTests() {
  console.log('[모의 현물 보유 — 못 읽은 칸을 0으로 적지 않는다]');

  // ══════════ ① 칸 하나를 읽는 규칙 ══════════

  test('★ 숫자로 읽히지 않는 것은 null — 0이 아니다', () => {
    for (const bad of [null, undefined, '', '   ', 'abc', 'N/A', NaN, Infinity, -Infinity,
                       '1e999', '-1e999', true, false, {}, [], () => 1]) {
      eq(holdingMoneyOrNull(bad as unknown), null);
    }
  });

  test('★ 참/거짓을 금액으로 읽지 않는다 — Number(true)는 1이다', () => {
    eq(holdingMoneyOrNull(true), null);
    eq(holdingMoneyOrNull(false), null);
  });

  test('NUMERIC은 드라이버가 문자열로 준다 — 문자열 숫자는 읽는다', () => {
    eq(holdingMoneyOrNull('0.5'), 0.5);
    eq(holdingMoneyOrNull(' 12.25 '), 12.25);
    eq(holdingMoneyOrNull(0), 0);
    eq(holdingMoneyOrNull(-3.5), -3.5);
  });

  test('lot 수는 0 이상의 정수만 — 1.5나 -1은 읽은 것이 아니다', () => {
    eq(holdingLotsOrNull(2), 2);
    eq(holdingLotsOrNull('3'), 3);
    eq(holdingLotsOrNull(0), 0);
    eq(holdingLotsOrNull(1.5), null);
    eq(holdingLotsOrNull(-1), null);
    eq(holdingLotsOrNull(null), null);
  });

  test('★ String(null)은 "null"이라는 종목이 된다 — 그래서 null로 멈춘다', () => {
    eq(holdingTextOrNull(null), null);
    eq(holdingTextOrNull(undefined), null);
    eq(holdingTextOrNull(''), null);
    eq(holdingTextOrNull('  '), null);
    eq(holdingTextOrNull('BTCUSDT'), 'BTCUSDT');
    assert(holdingTextOrNull(null) !== 'null', '"null"을 종목명으로 돌려줬습니다');
  });

  // ══════════ ② 줄 하나의 판정 ══════════

  test('전부 읽은 줄은 못 읽은 칸이 0개다', () => {
    const r = paperHoldingRow(RAW());
    eq(r.quantity, 0.5); eq(r.totalNotional, 50000); eq(r.entryFeeBasis, 25);
    eq(r.avgPrice, 100000); eq(r.lots, 2);
    eq(r.unreadable.length, 0);
    eq(holdingUnreadable(r), false);
    eq(holdingUnreadableReason(r), null);
  });

  test('★ 수수료 귀속을 못 읽으면 null이고 이름이 남는다 — 088이 팔지 않는 줄', () => {
    const r = paperHoldingRow(RAW({ h_fee_basis: null }));
    eq(r.entryFeeBasis, null);
    assert(r.unreadable.includes('entryFeeBasis'), String(r.unreadable));
    eq(holdingUnreadable(r), true);
    assert(/수수료 귀속/.test(holdingUnreadableReason(r)!), holdingUnreadableReason(r)!);
    assert(/보유가 없다는 뜻이 아닙니다/.test(holdingUnreadableReason(r)!),
      '"보유가 없다"로 읽히는 문구를 적었습니다');
  });

  test('★ 보유 수량을 못 읽으면 0이 아니라 null이다', () => {
    const r = paperHoldingRow(RAW({ h_quantity: null }));
    eq(r.quantity, null);
    assert(r.quantity !== 0, '못 읽은 보유 수량을 0으로 적었습니다');
  });

  test('★ 취득 명목을 못 읽으면 0이 아니라 null이다', () => {
    eq(paperHoldingRow(RAW({ h_notional: null })).totalNotional, null);
  });

  test('★ 평단 NULL은 못 읽은 칸이 아니다 — 088이 보유 0이면 NULL로 쓴다', () => {
    const r = paperHoldingRow(RAW({ h_avg_price: null }));
    eq(r.avgPrice, null);
    eq(r.unreadable.length, 0);
    eq(holdingUnreadable(r), false);
  });

  test('여러 칸을 못 읽으면 이름이 다 남는다', () => {
    const r = paperHoldingRow(RAW({ h_quantity: null, h_fee_basis: 'abc', h_lots: null }));
    for (const k of ['quantity', 'entryFeeBasis', 'lots']) {
      assert(r.unreadable.includes(k), `${k}가 빠졌습니다: ${r.unreadable}`);
    }
  });

  test('줄 자체가 객체가 아니면 전부 못 읽은 것이다', () => {
    for (const bad of [null, undefined, 'x', 7]) {
      const r = paperHoldingRow(bad as unknown);
      eq(r.unreadable.length, 6);
      eq(holdingIdentityUnreadable(r), true);
    }
  });

  test('신원 판정은 종목·시장만 본다 — 금액을 못 읽은 것과 다른 사실이다', () => {
    eq(holdingIdentityUnreadable(paperHoldingRow(RAW({ h_fee_basis: null }))), false);
    eq(holdingIdentityUnreadable(paperHoldingRow(RAW({ h_symbol: null }))), true);
    eq(holdingIdentityUnreadable(paperHoldingRow(RAW({ h_market: '' }))), true);
  });

  test('★ 옛 응답(unreadable 칸이 없다)은 지금까지와 같게 읽힌다', () => {
    eq(holdingUnreadable({ } as any), false);
    eq(holdingUnreadable(null), false);
    eq(holdingUnreadable({ unreadable: [] }), false);
    eq(holdingUnreadableReason({} as any), null);
  });

  // ══════════ ③ 매도 관문 — 쓰기 경로와 같은 판정인가 ══════════

  test('★ 못 읽은 줄은 「보유 없음」이 아니라 「확인 불가」로 막힌다', () => {
    const row = paperHoldingRow(RAW({ h_fee_basis: null }));
    const { gate, label } = gateFor([row]);
    eq(gate.ready, false);
    eq(gate.block, 'HOLDING_UNKNOWN');
    eq(label, '보유 확인 불가');
    assert(gate.block !== 'NO_HOLDING', '못 읽은 보유를 "없다"고 적었습니다');
  });

  test('★ 수량을 못 읽은 줄도 「없음」으로 떨어지지 않는다 — 판정 순서', () => {
    const row = paperHoldingRow(RAW({ h_quantity: null }));
    const { gate } = gateFor([row]);
    eq(gate.block, 'HOLDING_UNKNOWN');
    assert(/보유 수량/.test(gate.reason!), gate.reason!);
  });

  test('전부 읽은 줄은 그대로 열린다 — 이 변경이 막는 것이 아니다', () => {
    const { gate, label } = gateFor([paperHoldingRow(RAW())]);
    eq(gate.ready, true);
    eq(gate.block, 'NONE');
    eq(label, 'BTCUSDT 매도');
  });

  test('평단만 없는 줄은 막지 않는다', () => {
    eq(gateFor([paperHoldingRow(RAW({ h_avg_price: null }))]).gate.ready, true);
  });

  test('★ 섞인 목록 — 읽은 종목은 팔 수 있고 못 읽은 종목만 막힌다', () => {
    const rows = [
      paperHoldingRow(RAW()),
      paperHoldingRow(RAW({ h_symbol: 'ETHUSDT', h_fee_basis: null })),
    ];
    eq(gateFor(rows, 'BTCUSDT').gate.ready, true);
    eq(gateFor(rows, 'ETHUSDT').gate.block, 'HOLDING_UNKNOWN');
  });

  test('★ 신원 없는 줄에 종목을 귀속시키지 않는다 — "NULL"과 맞지 않는다', () => {
    const rows = [paperHoldingRow(RAW({ h_symbol: null, h_market: null }))];
    eq(holdingFor(rows as any, 'NULL', 'NULL'), null);
    eq(holdingFor(rows as any, 'BTCUSDT', 'SPOT'), null);
  });
}

export async function runPaperHoldingsRouteTests() {
  console.log('[모의 현물 보유 라우트 — 실제 GET]');

  test('조회가 실패하면 "보유 0건"이 아니라 503이다 (기존 관문 — 살아 있는지 본다)', async () => {
    const r = await holdingsRouteFixture(null, { message: 'db down' });
    eq(r.status, 503);
    eq(r.body.error, 'holdings_unreadable');
  });

  test('★ 전부 읽은 줄은 값이 그대로 나간다', async () => {
    const r = await holdingsRouteFixture([RAW()]);
    eq(r.status, 200);
    eq(r.body.ok, true);
    const h = r.body.holdings[0];
    eq(h.quantity, 0.5); eq(h.totalNotional, 50000); eq(h.entryFeeBasis, 25);
    eq(h.avgPrice, 100000); eq(h.lots, 2);
    eq(h.unreadable.length, 0);
    eq(r.body.unreadableHoldings, 0);
  });

  test('★ 수수료 귀속을 못 읽은 줄이 「0원」으로 나가지 않는다', async () => {
    const r = await holdingsRouteFixture([RAW({ h_fee_basis: null })]);
    eq(r.status, 200);
    const h = r.body.holdings[0];
    eq(h.entryFeeBasis, null);
    assert(h.entryFeeBasis !== 0, '못 읽은 수수료 귀속을 0으로 적었습니다');
    assert(h.unreadable.includes('entryFeeBasis'), String(h.unreadable));
    eq(r.body.unreadableHoldings, 1);
  });

  test('★ 보유 수량을 못 읽은 줄이 「0」으로 나가지 않는다', async () => {
    const r = await holdingsRouteFixture([RAW({ h_quantity: null })]);
    const h = r.body.holdings[0];
    eq(h.quantity, null);
    assert(h.quantity !== 0, '못 읽은 보유 수량을 0으로 적었습니다');
  });

  test('★ 종목·시장을 못 읽은 줄이 있으면 목록을 주지 않는다 — 503', async () => {
    const r = await holdingsRouteFixture([RAW(), RAW({ h_symbol: null })]);
    eq(r.status, 503);
    eq(r.body.error, 'holdings_unreadable');
    assert(!/"?null"?(을|이)? ?종목/.test(String(r.body.message)),
      '"null"을 종목명으로 적었습니다: ' + r.body.message);
    assert(/보유가 없다는 뜻이 아닙니다/.test(String(r.body.message)), String(r.body.message));
  });

  test('목록이 비면 그것은 "읽었고 없다"다 — 200이다', async () => {
    const r = await holdingsRouteFixture([]);
    eq(r.status, 200);
    eq(r.body.ok, true);
    eq(r.body.holdings.length, 0);
    eq(r.body.unreadableHoldings, 0);
  });

  test('평가손익 칸은 여전히 권위 없음으로 나간다 (기존 계약)', async () => {
    const r = await holdingsRouteFixture([RAW()]);
    eq(r.body.unrealizedPnl, 'UNAVAILABLE_NO_AUTHORITY');
    eq(r.body.avgPriceBasis, 'EXECUTION_AVERAGE_FEE_EXCLUDED');
  });
}
