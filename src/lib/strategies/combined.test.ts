// src/lib/strategies/combined.test.ts
//
// 막으려는 사고:
//  1. 반쪽 실행을 조용히 넘겨 "헤지했다"고 믿게 하는 것
//  2. 이미 걸린 선물 포지션을 무시하고 또 숏을 얹는 것 (헤지가 아니라 반대 베팅)
//  3. 증거금이 모자라 헤지가 절반만 걸리는 것 — 안 건 것보다 나쁘다
//  4. 펀딩 비용을 숨겨 헤지를 무료 보험으로 여기게 하는 것
import { test, assert, eq } from '../../test/harness';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hedgeDelta, checkHedgeHealth, estimateFundingCost,
  readSymbolPositions, hedgeIntentOf,
  planCombined, summarizeExecution, COMBINED_IDS, COMBINED_LABEL,
  type CombinedContext, type Leg,
} from './combined';

const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;

const ctx = (over: Partial<CombinedContext> = {}): CombinedContext => ({
  symbol: 'BTCUSDT',
  price: 50_000,
  spotQty: 1,
  futuresQty: 0,
  futuresPnlUsd: 0,
  spotAvgPrice: 40_000,
  fundingPct: 0.01,
  overheatScore: 50,
  futuresMarginUsd: 100_000,
  ...over,
});


/** 실제 GET을 컴파일하고 모든 의존 조회를 메모리 fixture로 연결한다. 전역 mock은 쓰지 않는다. */
async function combinedRouteFixture(query = '', amount: unknown = -1) {
  const ts = require('typescript');
  const routeFile = join(__dirname, '..', '..', 'app', 'api', 'strategies', 'combined', 'route.ts');
  const js = ts.transpileModule(readFileSync(routeFile, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const calls = { publicReads: 0, privateReads: 0, databaseReads: 0, writes: 0 };
  const fakeDb = { from() {
    calls.databaseReads++;
    const b: any = { select() { return b; }, eq() { return b; },
      maybeSingle: async () => ({ data: { api_key: 'fixture-only', api_secret_enc: 'fixture-only',
        is_testnet: true, has_withdrawal: false }, error: null }) };
    return b;
  } };
  const dependencies: Record<string, unknown> = {
    'next/server': require('next/server'),
    '@/lib/supabase/server': { getSupabaseAdmin: () => fakeDb, resolveUserId: async () => 'fixture-user' },
    '@/lib/exchanges/crypto': { decryptSecret: () => 'fixture-only' },
    '@/lib/exchanges/binance': {
      getBalancesBinance: async () => { calls.privateReads++; return [{ currency: 'BTC', free: 1, locked: 0 }]; },
      getSpotTrades: async () => [],
    },
    '@/lib/exchanges/binanceFutures': {
      getFuturesPositions: async () => { calls.privateReads++; return {
        success: true, positions: [{ symbol: 'BTCUSDT', amount, unrealizedPnl: 0 }] }; },
      getFuturesBalance: async () => ({ success: true, available: 1000 }),
    },
    '@/lib/markets/wallets': require('../markets/wallets'),
    '@/lib/markets/costBasis': require('../markets/costBasis'),
    '@/lib/strategies/spotStrategies': require('./spotStrategies'),
    '@/lib/strategies/combined': require('./combined'),
    '@/lib/engine/closeEvidence': require('../engine/closeEvidence'),
  };
  const fixtureRequire = (id: string) => {
    if (!(id in dependencies)) throw new Error('fixture dependency not allowed: ' + id);
    return dependencies[id];
  };
  const fixtureFetch = async (url: string, options?: { method?: string }) => {
    if (options?.method && options.method !== 'GET') { calls.writes++; throw new Error('fixture write forbidden'); }
    const u = new URL(url);
    let body: unknown;
    if (u.host === 'api.binance.com' && u.pathname === '/api/v3/ticker/price') body = { price: '100' };
    else if (u.host === 'api.binance.com' && u.pathname === '/api/v3/klines') body = [];
    else if (u.host === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') body = { lastFundingRate: '0.0001' };
    else throw new Error('fixture network not allowed: ' + u.host);
    calls.publicReads++;
    return { ok: true, json: async () => body };
  };
  const compiled = { exports: {} as any };
  new Function('require', 'module', 'exports', 'fetch', js)(
    fixtureRequire, compiled, compiled.exports, fixtureFetch);
  const request = { nextUrl: new URL('https://fixture.invalid/api/strategies/combined?symbol=BTCUSDT&connectionId=fixture' + query),
    headers: { get: () => null } };
  const response = await compiled.exports.GET(request);
  return { status: response.status as number, body: await response.json(), calls };
}

export function runCombinedTests() {
  console.log('[결합 전략 — 헤지 비율]');

  test('완전 헤지는 현물만큼 숏을 낸다', () => {
    const h = hedgeDelta({ spotQty: 1, futuresQty: 0, targetExposureRatio: 0 });
    eq(h.ok, true);
    assert(near(h.deltaFutures, -1), String(h.deltaFutures));
  });

  test('이미 걸린 선물을 반영한다 — 무시하면 반대 베팅이 된다', () => {
    // 현물 1, 이미 숏 0.6 → 목표 0 노출이면 0.4만 더 팔면 된다
    const h = hedgeDelta({ spotQty: 1, futuresQty: -0.6, targetExposureRatio: 0 });
    assert(near(h.deltaFutures, -0.4), `기존 숏을 무시하고 또 1을 팔았다: ${h.deltaFutures}`);
  });

  test('절반만 노출하려면 절반만 숏', () => {
    const h = hedgeDelta({ spotQty: 2, futuresQty: 0, targetExposureRatio: 0.5 });
    assert(near(h.deltaFutures, -1), String(h.deltaFutures));
    assert(near(h.targetFuturesQty, -1));
  });

  test('이미 목표면 아무것도 하지 않는다', () => {
    const h = hedgeDelta({ spotQty: 1, futuresQty: -1, targetExposureRatio: 0 });
    assert(near(h.deltaFutures, 0), String(h.deltaFutures));
  });

  test('선물 포지션을 모르면 계산하지 않는다', () => {
    eq(hedgeDelta({ spotQty: 1, futuresQty: NaN, targetExposureRatio: 0 }).ok, false);
    eq(hedgeDelta({ spotQty: 1, futuresQty: 0, targetExposureRatio: 1.5 }).ok, false);
    eq(hedgeDelta({ spotQty: -1, futuresQty: 0, targetExposureRatio: 0 }).ok, false);
  });

  console.log('[결합 전략 — 헤지가 살아 있는가]');

  test('한쪽을 못 읽으면 정상이라고 하지 않는다', () => {
    const h = checkHedgeHealth(null, -1, 0);
    eq(h.status, 'UNKNOWN', '확인 불가를 정상으로 처리했다');
    assert(h.message.includes('정상이라는 뜻이 아닙니다'), h.message);
    eq(checkHedgeHealth(1, null, 0).status, 'UNKNOWN');
  });

  test('선물 다리가 사라지면 깨진 것으로 본다', () => {
    const h = checkHedgeHealth(1, 0, 0);
    eq(h.status, 'BROKEN');
    assert(h.message.includes('전액 노출'), h.message);
  });

  test('의도대로면 INTACT', () => {
    eq(checkHedgeHealth(1, -1, 0).status, 'INTACT');
  });

  test('조금 어긋난 것과 깨진 것을 구분한다', () => {
    // 10% 어긋남 → DRIFTED
    eq(checkHedgeHealth(1, -0.9, 0).status, 'DRIFTED');
    // 50% 어긋남 → BROKEN
    eq(checkHedgeHealth(1, -0.5, 0).status, 'BROKEN');
  });

  console.log('[결합 전략 — 헤지는 공짜가 아니다]');

  test('숏이 펀딩을 받으면 양수', () => {
    const f = estimateFundingCost(0.01, 100_000, 30, 'SHORT')!;
    assert(f.totalUsd > 0, String(f.totalUsd));
    eq(f.receiving, true);
  });

  test('펀딩이 음수면 숏이 낸다 — 그 사실을 말한다', () => {
    const f = estimateFundingCost(-0.02, 100_000, 30, 'SHORT')!;
    assert(f.totalUsd < 0, String(f.totalUsd));
    assert(f.note.includes('공짜가 아닙니다'), f.note);
  });

  test('오래 들수록 비용이 커진다', () => {
    const a = estimateFundingCost(-0.01, 100_000, 7, 'SHORT')!;
    const b = estimateFundingCost(-0.01, 100_000, 90, 'SHORT')!;
    assert(Math.abs(b.totalUsd) > Math.abs(a.totalUsd) * 10, '기간이 반영되지 않았다');
  });

  test('펀딩을 모르면 계산하지 않는다', () => {
    eq(estimateFundingCost(null, 100_000, 30, 'SHORT'), null);
    eq(estimateFundingCost(0.01, 0, 30, 'SHORT'), null);
  });

  console.log('[결합 전략 — 반쪽 정보로 계획하지 않는다]');

  test('현물이나 선물을 못 읽으면 어떤 전략도 계획하지 않는다', () => {
    for (const id of COMBINED_IDS) {
      eq(planCombined(id, ctx({ spotQty: null })).ok, false, `${id}가 현물 없이 계획했다`);
      eq(planCombined(id, ctx({ futuresQty: null })).ok, false, `${id}가 선물 없이 계획했다`);
      eq(planCombined(id, ctx({ price: null })).ok, false, `${id}가 가격 없이 계획했다`);
    }
  });

  test('전략 6종이 있고 이름이 겹치지 않는다', () => {
    eq(COMBINED_IDS.length, 6);
    eq(new Set(Object.values(COMBINED_LABEL)).size, 6);
  });

  console.log('[결합 전략 — 증거금이 모자라면 아예 안 건다]');

  test('헤지 증거금이 부족하면 계획하지 않는다', () => {
    // 1 BTC × 50,000 = 50,000 명목. 2배면 증거금 25,000 필요.
    const r = planCombined('hold-hedge', ctx({ futuresMarginUsd: 1000 }), { leverage: 2 });
    eq(r.ok, false, '일부만 걸리면 헤지된 줄 알고 더 위험해진다');
    assert(r.reason.includes('이체'), r.reason);
  });

  test('증거금을 모르면 경고하되 막지는 않는다', () => {
    const r = planCombined('hold-hedge', ctx({ futuresMarginUsd: null }), { leverage: 2 });
    eq(r.ok, true);
    assert(r.warnings.some(w => w.includes('일부만')), r.warnings.join(' '));
  });

  console.log('[결합 전략 — 개별 동작]');

  test('현물 보유 + 헤지는 숏 다리를 만든다', () => {
    const r = planCombined('hold-hedge', ctx(), { targetExposureRatio: 0 });
    eq(r.ok, true);
    eq(r.legs.length, 1);
    eq(r.legs[0].market, 'USDT_FUTURES');
    eq(r.legs[0].side, 'SELL');
    assert(near(r.targetNetExposure, 0), String(r.targetNetExposure));
    // 실패했을 때의 상태를 반드시 적는다
    assert(r.legs[0].ifThisFails.includes('전액 노출'), r.legs[0].ifThisFails);
  });

  test('현물이 없으면 헤지하지 않는다', () => {
    eq(planCombined('hold-hedge', ctx({ spotQty: 0 })).ok, false);
  });

  test('과열이 기준 미만이면 숏을 내지 않는다', () => {
    eq(planCombined('overheat-short', ctx({ overheatScore: 50 }), { overheatAbove: 75 }).ok, false);
    eq(planCombined('overheat-short', ctx({ overheatScore: 80 }), { overheatAbove: 75 }).ok, true);
  });

  test('이미 숏이 있으면 더 얹지 않는다', () => {
    const r = planCombined('overheat-short', ctx({ overheatScore: 90, futuresQty: -0.5 }));
    eq(r.ok, false, '헤지가 아니라 반대 베팅이 된다');
    assert(r.reason.includes('반대 베팅'), r.reason);
  });

  test('과열 지표를 모르면 판단을 보류한다', () => {
    eq(planCombined('overheat-short', ctx({ overheatScore: null })).ok, false);
  });

  test('펀딩이 높으면 헤지를 늘린다', () => {
    const r = planCombined('funding-tilt', ctx({ fundingPct: 0.1 }), { fundingThresholdPct: 0.05 });
    eq(r.ok, true);
    eq(r.legs[0].side, 'SELL');
  });

  test('펀딩이 낮고 숏이 있으면 헤지를 줄인다', () => {
    const r = planCombined('funding-tilt',
      ctx({ fundingPct: -0.1, futuresQty: -1 }), { fundingThresholdPct: 0.05 });
    eq(r.ok, true);
    eq(r.legs[0].side, 'BUY');
  });

  test('펀딩이 중간이면 조절하지 않는다', () => {
    eq(planCombined('funding-tilt', ctx({ fundingPct: 0.01 }), { fundingThresholdPct: 0.05 }).ok, false);
  });

  test('선물 수익 적립은 미실현이라는 사실을 경고한다', () => {
    const r = planCombined('sweep-to-spot', ctx({ futuresPnlUsd: 500 }), { sweepAboveUsd: 100 });
    eq(r.ok, true);
    eq(r.legs[0].market, 'SPOT');
    eq(r.legs[0].side, 'BUY');
    assert(r.warnings.some(w => w.includes('아직 확정되지 않았습니다')), r.warnings.join(' '));
  });

  test('현물 수익 이동은 노출이 줄어든다고 경고한다', () => {
    const r = planCombined('spot-to-fund', ctx(), { sweepAboveUsd: 100 });
    eq(r.ok, true);
    eq(r.legs[0].side, 'SELL');
    assert(r.warnings.some(w => w.includes('순노출')), r.warnings.join(' '));
  });

  test('평균가를 모르면 현물 수익을 계산하지 않는다', () => {
    eq(planCombined('spot-to-fund', ctx({ spotAvgPrice: null })).ok, false);
  });

  console.log('[결합 전략 — 반쪽 실행]');

  const leg = (order: 1 | 2, fails: string): Leg => ({
    market: 'USDT_FUTURES', side: 'SELL', qty: 1, order, ifThisFails: fails, label: 'x',
  });

  test('전부 성공이면 조용하다', () => {
    const r = summarizeExecution([
      { leg: leg(1, 'a'), ok: true, message: '' },
      { leg: leg(2, 'b'), ok: true, message: '' },
    ]);
    eq(r.allOk, true);
    eq(r.needsAttention, false);
  });

  test('전부 실패면 포지션이 그대로다', () => {
    const r = summarizeExecution([{ leg: leg(1, 'a'), ok: false, message: '' }]);
    eq(r.needsAttention, false, '아무것도 안 나갔으면 위험 상태가 아니다');
    assert(r.resultingState.includes('그대로'), r.resultingState);
  });

  test('반쪽 실행이면 지금 상태를 말하고 사람을 부른다', () => {
    const r = summarizeExecution([
      { leg: leg(1, '현물이 남습니다'), ok: true, message: '' },
      { leg: leg(2, '헤지가 걸리지 않습니다 — 전액 노출입니다'), ok: false, message: '' },
    ]);
    eq(r.allOk, false);
    eq(r.needsAttention, true, '반쪽 실행이 조용히 넘어갔다');
    assert(r.resultingState.includes('전액 노출'), r.resultingState);
    assert(r.resultingState.includes('직접 정리'), r.resultingState);
  });

  console.log('[결합 전략 — 못 읽은 포지션을 0으로 접지 않는다]');

  // ── ① 의도한 순노출을 모르면 판정하지 않는다 ──
  //
  // 예전 서명은 `intendedNet: number` 여서 `NaN` 이 그대로 들어왔다.
  // 그러면 `driftRatio < 0.02` · `< 0.25` 가 **둘 다 false** 가 되어
  // 마지막 BROKEN 으로 떨어진다 — 멀쩡한 헤지를 깨졌다고 적는다.
  // 쿼리 `?exposure=abc` 한 번으로 재현된다.
  test('★ 의도한 순노출이 NaN이면 "깨졌다"고 적지 않는다', () => {
    const h = checkHedgeHealth(1, -1, Number('abc'));
    eq(h.status, 'UNKNOWN', `완전 헤지를 ${h.status} 로 적었다: ${h.message}`);
    assert(h.message.includes('정상이라는 뜻이 아닙니다'), h.message);
  });

  test('★ 의도한 순노출이 null이면 판정하지 않는다', () => {
    eq(checkHedgeHealth(1, -1, null).status, 'UNKNOWN');
  });

  test('대조군: 의도가 읽히면 판정은 그대로다', () => {
    eq(checkHedgeHealth(1, -1, 0).status, 'INTACT');
    eq(checkHedgeHealth(1, 0, 0).status, 'BROKEN');
    eq(checkHedgeHealth(1, -0.9, 0).status, 'DRIFTED');
  });

  // ── ② hedgeIntentOf — 의도는 노출 비율이 정한다 ──
  //
  // 라우트는 `checkHedgeHealth` 의 셋째 인자로 **현물 수량**을 넘기고
  // 있었다. 그러면 판정이 양방향으로 뒤집힌다(실측 2026-12-05, 현물 1.0):
  //   완전 헤지(순 0)        → 의도 1.0 → BROKEN "헤지가 깨졌습니다"
  //   선물 다리 소멸(순 1.0) → 의도 1.0 → INTACT "유지되고 있습니다"
  test('★ 노출 비율 0(기본)이면 의도한 순노출은 0 — 완전 헤지가 INTACT다', () => {
    const intent = hedgeIntentOf(1, 0);
    eq(intent, 0);
    eq(checkHedgeHealth(1, -1, intent).status, 'INTACT');
    // 선물 다리가 사라지면 그 경고가 **실제로 뜬다**
    const gone = checkHedgeHealth(1, 0, intent);
    eq(gone.status, 'BROKEN');
    assert(gone.message.includes('전액 노출'), gone.message);
  });

  test('★ 현물 수량을 의도로 쓰면 두 판정이 뒤집힌다 (왜 고쳤는지)', () => {
    // 완전 헤지인데 깨졌다고 적는다
    eq(checkHedgeHealth(1, -1, 1).status, 'BROKEN');
    // 선물 다리가 사라졌는데 유지되고 있다고 적는다
    eq(checkHedgeHealth(1, 0, 1).status, 'INTACT');
  });

  test('노출 비율 1이면 현물 전액 롱이 의도다', () => {
    eq(hedgeIntentOf(2, 1), 2);
    eq(checkHedgeHealth(2, 0, hedgeIntentOf(2, 1)).status, 'INTACT');
  });

  test('★ 비율을 못 읽으면 0으로 접지 않고 null이다', () => {
    for (const bad of ['abc', '', '   ', true, [0.5], {}, null, undefined, NaN]) {
      eq(hedgeIntentOf(1, bad as any), null, `${JSON.stringify(bad)} 를 비율로 읽었다`);
    }
    // 현물을 못 읽어도 의도를 지어내지 않는다
    eq(hedgeIntentOf(null, 0), null);
  });

  test('대조군: 숫자 문자열 비율은 읽는다', () => {
    eq(hedgeIntentOf(2, '0.5'), 1);
    eq(hedgeIntentOf(2, -0.5), -1);
  });

  // ── ③ readSymbolPositions — 한 줄이라도 못 읽으면 합계가 없다 ──
  test('★ 수량을 못 읽은 줄이 있으면 합계를 적지 않는다', () => {
    for (const bad of [null, undefined, '', '   ', true, [-1], {}, 'N/A']) {
      const r = readSymbolPositions(
        { success: true, positions: [{ symbol: 'BTCUSDT', amount: bad, unrealizedPnl: 5 }] },
        'BTCUSDT');
      eq(r.qty, null, `amount=${JSON.stringify(bad)} 를 수량으로 읽었다 (${r.qty})`);
      eq(r.unreadableQtyRows, 1);
      assert(r.reason !== '', '사유를 적지 않았다');
    }
  });

  test('★ 못 읽은 줄의 합계가 헤지를 "유지되고 있습니다"로 만들지 않는다', () => {
    // 현물 1.0 롱 + 선물 1.0 숏 = 완전 헤지. 선물 수량만 못 읽는다.
    const r = readSymbolPositions(
      { success: true, positions: [{ symbol: 'BTCUSDT', amount: null }] }, 'BTCUSDT');
    const h = checkHedgeHealth(1, r.qty, hedgeIntentOf(1, 0));
    eq(h.status, 'UNKNOWN', `확인하지 못한 포지션을 ${h.status} 로 적었다: ${h.message}`);
  });

  test('★ 조회 실패를 포지션 0건으로 읽지 않는다', () => {
    for (const res of [null, undefined, {}, { success: false, positions: [] },
                       { success: true, positions: null }, { success: true }, { ok: true, positions: 'x' }]) {
      const r = readSymbolPositions(res as any, 'BTCUSDT');
      eq(r.qty, null, `${JSON.stringify(res)} 를 0건으로 읽었다`);
      eq(r.pnlUsd, null);
      assert(r.reason.includes('포지션이 없다는 뜻이 아닙니다'), r.reason);
    }
  });

  test('★ 종목을 못 읽은 줄은 찾는 종목일 수 있다 — 0건으로 넘기지 않는다', () => {
    for (const sym of [null, undefined, '', '   ', 12345, {}]) {
      const r = readSymbolPositions(
        { success: true, positions: [{ symbol: sym, amount: -1 }] }, 'BTCUSDT');
      eq(r.qty, null, `symbol=${JSON.stringify(sym)} 줄을 무시했다`);
      eq(r.unreadableQtyRows, 1);
    }
    // 줄 자체가 객체가 아닌 경우도 같다
    eq(readSymbolPositions({ success: true, positions: [null] }, 'BTCUSDT').qty, null);
    eq(readSymbolPositions({ success: true, positions: ['BTCUSDT -1'] }, 'BTCUSDT').qty, null);
  });

  test('★ 어느 종목인지 모르면 수량을 적지 않는다', () => {
    const r = readSymbolPositions({ success: true, positions: [] }, '   ');
    eq(r.qty, null);
    assert(r.reason.includes('어느 종목'), r.reason);
  });

  test('손익만 못 읽으면 수량은 그대로 — 둘을 같이 버리지 않는다', () => {
    const r = readSymbolPositions(
      { success: true, positions: [{ symbol: 'BTCUSDT', amount: -1, unrealizedPnl: 'x' }] },
      'BTCUSDT');
    eq(r.qty, -1, '수량은 읽혔는데 버렸다');
    eq(r.pnlUsd, null);
    eq(r.unreadablePnlRows, 1);
  });

  test('대조군: 전부 읽히면 부호까지 그대로 합산한다', () => {
    const r = readSymbolPositions({
      success: true,
      positions: [
        { symbol: 'BTCUSDT', amount: -0.6, unrealizedPnl: 12.5 },
        { symbol: 'BTCUSDT', amount: -0.4, unRealizedProfit: '-2.5' },
        { symbol: 'ETHUSDT', amount: 99, unrealizedPnl: 999 },   // 남의 종목
      ],
    }, 'btcusdt');
    assert(near(r.qty as number, -1), `수량 ${r.qty}`);
    assert(near(r.pnlUsd as number, 10), `손익 ${r.pnlUsd}`);
    eq(r.unreadableQtyRows, 0);
    eq(r.reason, '');
    // 이 값이면 완전 헤지가 INTACT 다
    eq(checkHedgeHealth(1, r.qty, hedgeIntentOf(1, 0)).status, 'INTACT');
  });

  test('대조군: 진짜 0건(그 종목이 없음)은 수량 0이다 — 조회 실패가 아니다', () => {
    const r = readSymbolPositions(
      { success: true, positions: [{ symbol: 'ETHUSDT', amount: 1, unrealizedPnl: 0 }] },
      'BTCUSDT');
    eq(r.qty, 0, '목록은 읽었고 그 종목이 없으면 0이다');
    eq(r.pnlUsd, 0);
    eq(r.reason, '');
  });

  test('대조군: 실제 수량 0(정리된 포지션 줄)도 0으로 읽는다', () => {
    const r = readSymbolPositions(
      { ok: true, positions: [{ symbol: 'BTCUSDT', amount: 0, unrealizedPnl: 0 }] }, 'BTCUSDT');
    eq(r.qty, 0);
    eq(r.unreadableQtyRows, 0);
  });

  // ── ④ 배선 — 라우트가 제 나름의 판정으로 되돌아가지 않는다 ──
  //
  // 이 시험이 없으면 다음 사람이 라우트에서 다시 한 줄로 더해 버린다.
  // (`paperWiring.test.ts` 가 `paperAvailable` 에 같은 시험을 걸어 둔다)
  test('★ 배선 — /api/strategies/combined 이 정본 두 함수를 부른다', () => {
    const code = readFileSync(
      join(__dirname, '..', '..', 'app', 'api', 'strategies', 'combined', 'route.ts'), 'utf8');
    assert(/\breadSymbolPositions\s*\(/.test(code), 'readSymbolPositions 를 부르지 않는다');
    assert(/\bhedgeIntentOf\s*\(/.test(code), 'hedgeIntentOf 를 부르지 않는다');
    // 못 읽은 수량을 0 으로 접던 옛 한 줄이 돌아오지 않았는가
    assert(!/Number\(\s*p\.amount\s*\)\s*\|\|\s*0/.test(code),
      '못 읽은 포지션 수량을 0 으로 세는 옛 한 줄이 남아 있다');
    assert(!/Number\(\s*p\.unrealizedPnl/.test(code),
      '못 읽은 손익을 0 으로 세는 옛 한 줄이 남아 있다');
    // 현물 수량을 의도한 순노출로 넘기던 자리
    assert(!/checkHedgeHealth\([^)]*spotQty\s*\?\?\s*0\s*\)/.test(code),
      '현물 수량을 의도한 순노출로 넘기고 있다 — 판정이 뒤집힌다');
    // 쿼리 숫자를 Number() 로 바로 읽던 자리
    assert(!/Number\(\s*req\.nextUrl\.searchParams\.get/.test(code),
      '쿼리 숫자를 Number() 로 바로 읽는다 — NaN 이 판정까지 흘러간다');
    // `costBasis.unrealizedPnl` 은 fail-closed 로 쓰여 있었는데 아무도
    // 부르지 않았다(고장 ① 만들어 놓고 배선을 안 함). 여기서 부른다.
    assert(/\bunrealizedPnl\s*\(\s*basis\s*,/.test(code),
      '현물 평가손익 정본(costBasis.unrealizedPnl)을 부르지 않는다');
  });

  test('실제 GET: 명시한 숫자 쿼리를 못 읽으면 기본 의도를 지어내지 않는다', async () => {
    for (const key of ['exposure', 'leverage', 'holdDays']) {
      for (const value of ['abc', '', '   ', 'NaN', 'Infinity', '0x1', '1e999']) {
        const r = await combinedRouteFixture('&' + key + '=' + encodeURIComponent(value));
        eq(r.status, 400, key + '=' + JSON.stringify(value) + '를 기본값으로 평가했다');
        eq(r.body.error, 'invalid_query_number');
        assert(r.body.fields.includes(key), '어느 입력을 못 읽었는지 빠졌다');
        assert(!r.body.hedgeHealth, '잘못된 의도로 헤지 상태를 만들었다');
      }
    }
  });
  test('실제 GET: 잘못된 쿼리는 시세·계좌·거래소 조회 전에 거부한다', async () => {
    const r = await combinedRouteFixture('&exposure=abc');
    eq(r.calls.publicReads, 0, '잘못된 의도를 읽고 시세부터 조회했다');
    eq(r.calls.databaseReads, 0, '잘못된 의도로 계좌를 조회했다');
    eq(r.calls.privateReads, 0, '잘못된 의도로 거래소를 조회했다');
    eq(r.calls.writes, 0);
  });
  test('실제 GET 대조군: 생략 기본값·실제0·소수·부호·지수와 기존 헤지 판정 보존', async () => {
    for (const [query, qty, expected] of [
      ['', -1, 'INTACT'], ['&exposure=0', -1, 'INTACT'],
      ['&exposure=0.5', -0.5, 'INTACT'], ['&exposure=-0.5', -1.5, 'INTACT'],
      ['&exposure=1e-1', -0.9, 'INTACT'], ['&exposure=%200.5%20', -0.5, 'INTACT'],
      ['', 0, 'BROKEN'], ['', null, 'UNKNOWN'],
      ['&leverage=0&holdDays=0', -1, 'INTACT'],
    ] as const) {
      const r = await combinedRouteFixture(query, qty);
      eq(r.status, 200, '읽히는 쿼리를 새 정책으로 막았다: ' + query);
      eq(r.body.hedgeHealth.status, expected);
      eq(r.calls.writes, 0);
    }
  });

}
