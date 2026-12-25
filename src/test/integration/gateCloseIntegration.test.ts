// src/test/integration/gateCloseIntegration.test.ts
//
// **Gate 포지션 종료가 "닫았다"를 거짓으로 적지 않는가.**
//
// 실제로 도는 것: `getPositionsGateFutures` · `closePositionGateFutures` ·
//   `closeAllPositionsGateFutures` → `gateReq`(서명 생성 · 질의 조립 ·
//   응답 파싱). 가짜는 `fetch` 한 겹뿐이다.
//
// 이 경로가 지켜야 하는 한 가지
// ─────────────────────────────
// **못 읽은 것을 "포지션 없음"으로 적지 않는다.** 그 거짓말의 끝은
// 하나뿐이다 — 사람이 "전부 정리됐다"를 읽고 손을 떼는데 포지션은
// 그대로 열려 있다.
//
// 상위 함수는 이미 그것을 막으려고 만들어져 있다:
//
//     try { positions = await getPositionsGateFutures(...) }
//     catch { return { success:false, remaining:null, ... } }
//
// 그런데 조회가 **던지지 않고 빈 배열을 돌려주면** 그 보호가 지나간다.
// `positions.length === 0` → `success: true, '포지션 전체 종료 완료'`.
// 주문은 한 건도 나가지 않았는데 전체 종료가 완료로 적힌다.

import { test, eq, assert } from '../harness';
import { FakeVenue } from './venueHarness';
// 정적 import — 러너가 이 사슬을 컴파일 대상에 넣어야 한다.
import {
  getPositionsGateFutures, closePositionGateFutures, closeAllPositionsGateFutures,
} from '../../lib/exchanges/gateFutures';

const POSITIONS = '/api/v4/futures/usdt/positions';
const ORDERS = '/api/v4/futures/usdt/orders';
const KEY = 'K'.repeat(32);
const SECRET = 'S'.repeat(64);
const C = 'BTC_USDT';

function pos(size: unknown, over: Record<string, unknown> = {}) {
  return {
    contract: C, size, entry_price: '100000', leverage: '10',
    unrealised_pnl: '0', liq_price: '90000', ...over,
  };
}

async function on<T>(v: FakeVenue, fn: () => Promise<T>): Promise<T> {
  const restore = v.install();
  try { return await fn(); } finally { restore(); }
}

/** 던졌는가 */
async function threwOn<T>(v: FakeVenue, fn: () => Promise<T>): Promise<boolean> {
  try { await on(v, fn); return false; } catch { return true; }
}

export async function runGateCloseTests() {
  console.log('[통합 — Gate 포지션 종료]');

  // ══════════ ① 정상 목록은 그대로 읽힌다 ══════════
  {
    const v = new FakeVenue().on(POSITIONS, { json: [pos('5'), pos('0', { contract: 'ETH_USDT' })] });
    const r: any = await on(v, () => getPositionsGateFutures(KEY, SECRET, true));

    test('★ ① 수량 0은 걸러내고 열린 것만 돌려준다', () => {
      eq(r.length, 1);
      eq(r[0].contract, C);
    });
  }

  // ══════════ ② 200인데 배열이 아니면 "포지션 없음"이 아니다 ══════════
  {
    const v = new FakeVenue().on(POSITIONS, { json: { label: 'OK', message: 'fine' } });
    const threw = await threwOn(v, () => getPositionsGateFutures(KEY, SECRET, true));

    test('★ ② 배열이 아닌 200 응답을 빈 목록으로 접지 않는다', () => {
      assert(threw, '빈 배열로 접으면 상위의 try/catch 보호가 그냥 지나간다');
    });
  }

  // ══════════ ③ 수량을 못 읽은 줄은 "평탄"이 아니다 ══════════
  //
  // `Number(null)`도 `Number('')`도 **0**이다. 그 0은 `size !== 0`
  // 필터에서 걸러져 **열린 포지션이 목록에서 사라진다.**
  for (const [label, bad] of [
    ['③ null', null], ['④ 빈 문자열', ''], ['⑤ 문자열 쓰레기', 'abc'],
  ] as Array<[string, any]>) {
    const v = new FakeVenue().on(POSITIONS, { json: [pos(bad)] });
    const threw = await threwOn(v, () => getPositionsGateFutures(KEY, SECRET, true));

    test(`★ ${label} 수량은 0이 아니라 "못 읽음"이다`, () => {
      assert(threw, '못 읽은 수량이 0으로 접히면 열린 포지션이 사라진다');
    });
  }

  // ══════════ ⑥ 전체 종료가 "완료"를 거짓으로 적지 않는다 ══════════
  //
  // 이 묶음의 핵심이다. 응답 하나가 읽히지 않았을 뿐인데 예전에는
  // `success: true · remaining: 0 · '포지션 전체 종료 완료'`가 나왔다.
  {
    const v = new FakeVenue()
      .on(POSITIONS, { json: { label: 'OK' } })
      .on(ORDERS, { json: { id: 1, status: 'finished' } }, 'POST');
    const r: any = await on(v, () => closeAllPositionsGateFutures(KEY, SECRET, true, 1));

    test('★ ⑥ 포지션을 못 읽으면 "전체 종료 완료"라고 하지 않는다', () => {
      eq(r.success, false, '주문 0건인데 전체 종료가 완료로 적혔다');
      eq(r.remaining, null, '못 읽은 잔여를 0으로 적으면 전부 닫힌 것이 된다');
      eq(v.orderSends().length, 0, '무엇을 닫는지 모르는 채로 주문이 나갔다');
    });
  }

  // ══════════ ⑦ 정말 비어 있으면 완료가 맞다 (⑥이 공허하지 않다) ══════════
  {
    const v = new FakeVenue().on(POSITIONS, { json: [] });
    const r: any = await on(v, () => closeAllPositionsGateFutures(KEY, SECRET, true, 1));

    test('★ ⑦ 빈 배열이면 전체 종료 완료가 맞다', () => {
      eq(r.success, true);
      eq(r.remaining, 0);
    });
  }

  // ══════════ ⑧ 개별 종료 — 못 읽은 것을 "이미 없음"으로 적지 않는다 ══════════
  //
  // `getPositionGateFutures`는 못 읽으면 **null**이다(문서화돼 있다).
  // 그런데 `Number(pos?.size ?? 0)`이 그 null을 0으로 바꿔
  // `success: true · '이미 포지션이 없습니다'`가 됐다.
  {
    const v = new FakeVenue()
      .on(`${POSITIONS}/${C}`, { status: 500, json: { label: 'SERVER_ERROR' } })
      .on(ORDERS, { json: { id: 1 } }, 'POST');
    const r: any = await on(v, () => closePositionGateFutures(KEY, SECRET, C, true));

    test('★ ⑧ 포지션을 못 읽으면 "이미 없습니다"가 아니다', () => {
      eq(r.success, false, '조회 실패가 "이미 닫혀 있다"로 적혔다');
      eq(v.orderSends().length, 0);
    });
  }

  // ══════════ ⑨ 수량을 못 읽어도 같다 ══════════
  {
    const v = new FakeVenue()
      .on(`${POSITIONS}/${C}`, { json: pos(null) })
      .on(ORDERS, { json: { id: 1 } }, 'POST');
    const r: any = await on(v, () => closePositionGateFutures(KEY, SECRET, C, true));

    test('★ ⑨ 수량을 못 읽은 포지션을 "이미 없음"으로 적지 않는다', () => {
      eq(r.success, false);
      eq(v.orderSends().length, 0);
    });
  }

  // ══════════ ⑩ 진짜 0이면 "이미 없음"이 맞다 (⑧⑨가 공허하지 않다) ══════════
  {
    const v = new FakeVenue().on(`${POSITIONS}/${C}`, { json: pos('0') });
    const r: any = await on(v, () => closePositionGateFutures(KEY, SECRET, C, true));

    test('★ ⑩ 수량이 진짜 0이면 이미 없는 것이 맞다', () => {
      eq(r.success, true);
      eq(v.orderSends().length, 0);
    });
  }

  // ══════════ ⑪ IOC가 하나도 안 붙었으면 "전량 종료"가 아니다 ══════════
  //
  // `GateOrderResult.left`의 주석이 그대로 적고 있다:
  // "미체결 수량. ioc 주문이 하나도 못 붙으면 size와 같다."
  // 그 칸을 읽지 않고 HTTP 2xx만으로 '전량 종료'라고 적으면,
  // 포지션이 그대로인데 닫혔다고 기록된다.
  //
  // **다시 보내지 않는다.** 사실만 정확히 적는다.
  {
    const v = new FakeVenue()
      .on(`${POSITIONS}/${C}`, { json: pos('5') })
      .on(ORDERS, { json: { id: 7, contract: C, size: -5, left: -5, status: 'finished',
        finish_as: 'ioc' } }, 'POST');
    const r: any = await on(v, () => closePositionGateFutures(KEY, SECRET, C, true));

    test('★ ⑪ 한 계약도 못 붙은 IOC를 "전량 종료"로 적지 않는다', () => {
      eq(r.success, false, 'IOC가 전부 취소됐는데 종료 완료로 적혔다');
      eq(v.orderSends().length, 1, '다시 보내지 않는다');
    });
  }

  // ══════════ ⑫ 전량 체결되면 종료가 맞다 (⑪이 공허하지 않다) ══════════
  {
    const v = new FakeVenue()
      .on(`${POSITIONS}/${C}`, { json: pos('5') })
      .on(ORDERS, { json: { id: 8, contract: C, size: -5, left: 0, status: 'finished',
        finish_as: 'filled' } }, 'POST');
    const r: any = await on(v, () => closePositionGateFutures(KEY, SECRET, C, true));

    test('★ ⑫ 잔량 0으로 체결되면 전량 종료가 맞다', () => {
      eq(r.success, true, String(r.message));
      eq(v.orderSends().length, 1);
    });
  }

  // ══════════ ⑫-b 잔량을 못 읽은 응답은 "전량 종료"가 아니다 ══════════
  //
  // ⑪은 `left`가 **읽히고 0이 아닐 때**만 막았다. `left`가 없거나
  // (`{}`·`null`)·숫자가 아니면 `gateNum`이 null을 주고, 그 null이
  // `left != null && …` 검사를 지나 `success: true · '포지션 전량 종료'`가
  // 됐다. 잔량을 모른다는 것은 다 닫혔다는 증거가 아니다 — 같은 파일의
  // 부분 종료 경로(라우트)는 이미 `left`를 못 읽으면 UNCONFIRMED로 적는다.
  //
  // **다시 보내지 않는다.** 그리고 그 실패 문구는 "안 보냈다"가 아니라
  // "결과를 모른다"로 읽혀야 한다(venuePositionOps의 ambiguous 판정).
  for (const [label, body] of [
    ['left 칸 없음', { id: 9, contract: C, size: -5, status: 'finished', finish_as: 'filled' }],
    ['left null', { id: 9, contract: C, size: -5, left: null, status: 'finished' }],
    ['left 쓰레기', { id: 9, contract: C, size: -5, left: 'abc', status: 'finished' }],
    ['빈 객체', {}],
  ] as Array<[string, any]>) {
    const v = new FakeVenue()
      .on(`${POSITIONS}/${C}`, { json: pos('5') })
      .on(ORDERS, { json: body }, 'POST');
    const r: any = await on(v, () => closePositionGateFutures(KEY, SECRET, C, true));
    const { unknownResultVerdict } = await import('../../lib/exchanges/futuresExec');

    test(`★ ⑫-b ${label} — 잔량을 못 읽은 IOC를 "전량 종료"로 적지 않는다`, () => {
      eq(r.success, false, `잔량 미확인인데 종료 완료로 적혔다: ${r.message}`);
      eq(v.orderSends().length, 1, '다시 보내지 않는다');
      eq(unknownResultVerdict(r.message).unknown, true,
        `"결과 모름"으로 읽혀야 재전송이 열리지 않는다: ${r.message}`);
    });
  }
  // ══════════ ⑬ 101번째 포지션을 놓치지 않는다 ══════════
  //
  // Gate 문서(`GET /futures/{settle}/positions`)는 이 목록도 쪽으로
  // 나눈다고 적는다:
  //   · `limit` 기본 **100** — "Maximum number of records returned in a single list"
  //   · `offset` — "List offset, starting from 0"
  //   · `holding` — "Return only real positions - true, return all - false"
  //
  // 지금 코드는 셋 중 아무것도 보내지 않는다. 그러면 서버 기본값
  // **100건**만 온다. 그리고 `holding`을 안 보내므로 목록에는 **수량 0인
  // 계약까지** 섞여 들어온다 — 예전에 거래한 계약이 쌓이면 그 100칸이
  // 0짜리로 차고, **진짜 열린 포지션이 둘째 쪽으로 밀린다.**
  //
  // 밀린 포지션은 `closeAllPositionsGateFutures`에게 보이지 않는다.
  // 닫지 않은 채 '전체 종료 완료'가 적히는 또 하나의 문이다.
  {
    const v = new FakeVenue();
    v.on(POSITIONS, { json: () => {
      const c = v.calls[v.calls.length - 1];
      const offset = Number(c?.params?.offset ?? 0);
      // 첫 쪽은 수량 0짜리 100건(= 가득 참), 둘째 쪽에 진짜 포지션이 있다.
      if (offset === 0) {
        return Array.from({ length: 100 }, (_, i) => pos('0', { contract: `OLD${i}_USDT` }));
      }
      if (offset === 100) return [pos('5')];
      return [];
    } });
    const r: any = await on(v, () => getPositionsGateFutures(KEY, SECRET, true));

    test('★ ⑬ 첫 쪽이 가득 차면 다음 쪽을 읽는다 (101번째 포지션)', () => {
      assert(Array.isArray(r), String(r));
      eq(r.length, 1, '첫 쪽만 읽으면 열린 포지션이 0건으로 보인다');
      eq(r[0].contract, C);
    });
  }

  // ══════════ ⑭ 짧은 쪽에서 끝난다 (요청이 늘지 않는다) ══════════
  {
    const v = new FakeVenue().on(POSITIONS, { json: [pos('5')] });
    const r: any = await on(v, () => getPositionsGateFutures(KEY, SECRET, true));

    test('★ ⑭ 흔한 계정은 요청 한 번으로 끝난다', () => {
      eq(r.length, 1);
      eq(v.countOf(POSITIONS), 1, '짧은 쪽이면 더 묻지 않는다');
    });
  }

  // ══════════ ⑮ 끝까지 가득 차면 "이게 전부"라고 하지 않는다 ══════════
  {
    const v = new FakeVenue().on(POSITIONS, { json: () =>
      Array.from({ length: 100 }, (_, i) => pos('0', { contract: `OLD${i}_USDT` })) });
    const threw = await threwOn(v, () => getPositionsGateFutures(KEY, SECRET, true));

    test('★ ⑮ 쪽 상한까지 가득 차면 불완전한 목록을 돌려주지 않는다', () => {
      assert(threw, '다 읽지 못한 목록을 "열린 포지션 0건"으로 넘기면 전체 종료가 거짓이 된다');
      const n = v.countOf(POSITIONS);
      assert(n > 1 && n <= 40, `요청이 ${n}번 — 상한이 없거나 쪽을 안 넘긴다`);
    });
  }

  // ══════════ ⑯ 수동 종료 라우트 — 못 읽은 포지션을 "닫을 포지션이 없습니다"로 답하지 않는다 ══════════
  //
  // `/api/binance/futures/close-position`의 Gate 분기는 포지션을 먼저 읽고
  // `Number(pos?.size ?? 0)`으로 수량을 냈다. `getPositionGateFutures`는
  // 못 읽으면 **null**이다 — 그 null이 0이 되어 `ok: true · executed: true ·
  // '닫을 포지션이 없습니다'`(200)가 나갔다. 사람이 종료 버튼을 눌렀는데
  // 조회가 한 번 깨지면, 포지션은 열린 채로 "닫을 것이 없다"를 읽고 손을 뗀다.
  // `closePositionGateFutures`(⑧⑨)는 이미 막고 있었고 라우트만 남아 있었다.
  {
    const adminPath = require.resolve('../../lib/supabase/admin');
    const credsPath = require.resolve('../../lib/exchanges/loadCreds');
    const routePath = require.resolve('../../app/api/binance/futures/close-position/route');

    async function callRoute(v: FakeVenue, percent = 100, positionSide = 'LONG'): Promise<{ status: number; body: any }> {
      const old = {
        admin: require.cache[adminPath], creds: require.cache[credsPath], route: require.cache[routePath],
      };
      require.cache[adminPath] = { id: adminPath, filename: adminPath, loaded: true,
        exports: { getSupabaseAdmin: () => ({}), resolveUserId: async () => 'u-test' } } as any;
      require.cache[credsPath] = { id: credsPath, filename: credsPath, loaded: true,
        exports: { loadFuturesCreds: async () => ({
          ok: true, exchange: 'gate', key: KEY, secret: SECRET, testnet: true }) } } as any;
      delete require.cache[routePath];
      const req: any = {
        headers: { get: () => null },
        json: async () => ({ connectionId: 'c1', symbol: 'BTCUSDT', positionSide, percent }),
      };
      try {
        const mod = require(routePath);
        const res = await on(v, () => mod.POST(req));
        return { status: (res as any).status, body: await (res as any).json() };
      } finally {
        for (const [k, p] of [['admin', adminPath], ['creds', credsPath], ['route', routePath]] as const) {
          const prev = (old as any)[k];
          if (prev) require.cache[p] = prev; else delete require.cache[p];
        }
      }
    }

    const down = new FakeVenue().on(POSITIONS, { status: 500, json: { label: 'SERVER_ERROR' } });
    const rDown = await callRoute(down);
    test('★ ⑯-a Gate 포지션 조회 실패를 "닫을 포지션이 없습니다"·성공으로 답하지 않는다', () => {
      eq(rDown.body.ok, false, `ok=${rDown.body.ok} · ${rDown.body.message}`);
      eq(rDown.body.executed, false);
      assert(rDown.status >= 500, `status ${rDown.status}`);
      assert(!/닫을 포지션이 없습니다/.test(String(rDown.body.message)), String(rDown.body.message));
      eq(down.orderSends().length, 0, '모르는 상태에서 주문을 보내지 않는다');
    });

    const bad = new FakeVenue().on(POSITIONS, { json: pos('NaN') });
    const rBad = await callRoute(bad);
    test('★ ⑯-b 수량을 못 읽은 포지션도 "없음"이 아니다', () => {
      eq(rBad.body.ok, false, `ok=${rBad.body.ok} · ${rBad.body.message}`);
      assert(!/닫을 포지션이 없습니다/.test(String(rBad.body.message)), String(rBad.body.message));
      eq(bad.orderSends().length, 0);
    });

    const flat = new FakeVenue().on(POSITIONS, { json: pos('0') });
    const rFlat = await callRoute(flat);
    test('★ ⑯-c 진짜 0이면 "닫을 포지션이 없습니다"가 맞다 (⑯-a·b가 공허하지 않다)', () => {
      eq(rFlat.status, 200);
      eq(rFlat.body.ok, true);
      assert(/닫을 포지션이 없습니다/.test(String(rFlat.body.message)), String(rFlat.body.message));
      eq(flat.orderSends().length, 0);
    });

    // Number() coercions are not position evidence: whitespace, booleans and
    // arrays can otherwise become 0/1 before a close is even considered.
    for (const [label, value] of [
      ['space', ' '], ['newline', '\n'], ['false', false], ['true', true],
      ['empty array', []], ['zero array', ['0']], ['object', {}],
      ['missing', undefined], ['null', null], ['empty string', ''],
    ] as Array<[string, unknown]>) {
      const venue = new FakeVenue().on(POSITIONS, { json: pos(value) });
      const result = await callRoute(venue);
      test(`★ ⑯-d malformed size ${label} is neither flat nor permission to close`, () => {
        eq(result.status, 502, `status ${result.status} · ${result.body.message}`);
        eq(result.body.ok, false);
        eq(result.body.executed, false);
        eq(result.body.closedQty, 0);
        assert(/포지션을 읽지 못했습니다/.test(String(result.body.message)), String(result.body.message));
        eq(venue.orderSends().length, 0, '수량을 확인하지 못하면 종료 요청도 보내지 않는다');
      });
    }

    const numericFlat = new FakeVenue().on(POSITIONS, { json: pos(0) });
    const numericResult = await callRoute(numericFlat);
    test('★ ⑯-e numeric zero remains explicit flat evidence', () => {
      eq(numericResult.status, 200);
      eq(numericResult.body.ok, true);
      assert(/닫을 포지션이 없습니다/.test(String(numericResult.body.message)));
      eq(numericFlat.orderSends().length, 0);
    });

    // A 2xx IOC acknowledgement is not evidence that the requested contracts filled.
    // Run the real route and transport once; never resubmit an incomplete result.
    const partialCases: Array<{ name: string; order: Record<string, unknown>;
      qty: number | null; side?: 'SHORT' }> = [
      { name: 'unfilled', order: { left: -5 }, qty: 0 },
      { name: 'partial', order: { left: -2 }, qty: 3 },
      { name: 'full', order: { left: 0 }, qty: 5 },
      { name: 'missing left', order: { left: undefined }, qty: null },
      { name: 'null left', order: { left: null }, qty: null },
      { name: 'blank left', order: { left: ' ' }, qty: null },
      { name: 'false left', order: { left: false }, qty: null },
      { name: 'array left', order: { left: [] }, qty: null },
      { name: 'excess left', order: { left: -6 }, qty: null },
      { name: 'opposite left', order: { left: 2 }, qty: null },
      { name: 'fractional left', order: { left: -1.5 }, qty: null },
      { name: 'wrong size', order: { size: -4, left: 0 }, qty: null },
      { name: 'opposite size', order: { size: 5, left: 0 }, qty: null },
      { name: 'wrong contract', order: { contract: 'ETH_USDT', left: 0 }, qty: null },
      { name: 'open order', order: { status: 'open', left: -2 }, qty: null },
      { name: 'missing id', order: { id: undefined, left: 0 }, qty: null },
      { name: 'decimal strings', order: { size: '-5', left: '-2' }, qty: 3 },
      { name: 'short partial', order: { size: 5, left: 2 }, qty: 3, side: 'SHORT' },
    ];
    for (const c of partialCases) {
      const venue = new FakeVenue().on(POSITIONS, { json: pos(c.side ? '-10' : '10') })
        .on(ORDERS, { json: { id: 21, contract: C, size: -5,
          status: 'finished', finish_as: 'ioc', ...c.order } }, 'POST');
      const result = await callRoute(venue, 50, c.side || 'LONG');
      test(`★ ⑰ partial route reports actual IOC evidence: ${c.name}`, () => {
        eq(result.status, c.qty === 5 ? 200 : 502, String(result.body.message));
        eq(result.body.ok, c.qty === 5);
        eq(result.body.requestSubmitted, true);
        eq(result.body.executed, c.qty !== null && c.qty > 0);
        eq(result.body.closedQty, c.qty, 'requested quantity is not filled quantity');
        eq(result.body.requestedQty, 5);
        eq(result.body.fullClose, false);
        eq(result.body.fillStatus, c.qty === null ? 'UNCONFIRMED'
          : c.qty === 0 ? 'UNFILLED' : c.qty === 5 ? 'FILLED' : 'PARTIAL');
        eq(venue.orderSends().length, 1, 'one request only; no automatic retry');
        eq((result as any).body.exchange, 'gate');
        if (c.qty === null) assert(/미확인/.test(result.body.message));
        else assert(result.body.message.includes(`${c.qty}계약 체결`), result.body.message);
        if (c.qty !== 5) assert(!/5계약 종료/.test(result.body.message));
      });
    }

    const filled = new FakeVenue().on(POSITIONS, { json: pos('5') })
      .on(ORDERS, { json: { id: 18, contract: C, size: -5, left: 0,
        status: 'finished', finish_as: 'filled' } }, 'POST');
    const filledResult = await callRoute(filled);
    test('★ ⑯-f valid quantity still follows the existing confirmed fixture close', () => {
      eq(filledResult.status, 200, String(filledResult.body.message));
      eq(filledResult.body.ok, true);
      eq(filledResult.body.executed, true);
      eq(filledResult.body.closedQty, 5);
      eq(filled.orderSends().length, 1, '유효한 수량은 기존 경로로 한 번만 보낸다');
    });
  }
}
