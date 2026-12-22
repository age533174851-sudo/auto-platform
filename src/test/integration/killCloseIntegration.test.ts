// src/test/integration/killCloseIntegration.test.ts
//
// **긴급 종료를 실제 실행 경로에서 돌린다.**
//
// 실제로 도는 것: `executeKillActions` → `runKillClose` 순서 →
//   `accountCloseModeGate`(실제 모드 조회) → `futuresListPositions` →
//   `futuresOpenOrdersAll` → `cancelExact` → `prepareSymbolClose`
//   (모드 관문·방향 검증·현재 노출 수량·멱등 키) → `sendSymbolClose` →
//   서명 생성 · 질의 조립 · 응답 파싱 · 잔여 재조회 · 보호 상태 판정
//
// 가짜로 바꾸는 것: `fetch` 한 겹 · Supabase 한 겹
//
// ★ 이 묶음이 증명하려는 **단 하나**: 닫을 수 없는 상황에서 기존
//   보호주문이 **취소되지 않는다.** 그래서 모든 시나리오가 DELETE
//   호출 수를 센다 — 0이어야 하는 자리에서 0인지.

import { test, eq, assert } from '../harness';
import { FakeVenue, FakeDb, withCryptoEnv } from './venueHarness';
// 정적 import — 러너가 이 사슬을 컴파일 대상에 넣어야 한다.
import { executeKillActions } from '../../lib/risk/killSwitch';
import { planKillClose } from '../../lib/risk/killClosePlan';

const DUAL = '/fapi/v1/positionSide/dual';
const POS = '/fapi/v2/positionRisk';
const OPEN = '/fapi/v1/openOrders';
const ORDER = '/fapi/v1/order';
const EXINFO = '/fapi/v1/exchangeInfo';

const KEY = 'K'.repeat(64);
const SECRET = 'S'.repeat(64);

interface VOpts {
  hedge?: boolean;
  /** 모드 조회가 실패한다 */
  modeFails?: boolean;
  /** positionRisk 응답 (전송 전) */
  positions?: any[];
  /** 전송 뒤에도 남아 있는가 */
  leftAfter?: boolean;
  /** 전송 뒤 positionRisk 응답을 직접 정한다 (`leftAfter`보다 우선) */
  positionsAfter?: any[];
  openOrders?: any[];
  /** 미체결 조회가 실패한다 */
  openOrdersFail?: boolean;
  /** 종료 주문 응답 */
  orderReply?: any;
  /** 취소(DELETE) 응답 */
  cancelReply?: any;
  /** 포지션 조회가 실패한다 */
  positionsFail?: boolean;
}

function venueFor(o: VOpts = {}): FakeVenue {
  const v = new FakeVenue();
  v.on(DUAL, o.modeFails
    ? { status: 500, json: { code: -1000, msg: 'down' } }
    : { json: { dualSidePosition: o.hedge === true } });
  v.on(EXINFO, { json: { symbols: [{
    symbol: 'BTCUSDT', filters: [
      { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
      { filterType: 'MIN_NOTIONAL', notional: '5' },
      { filterType: 'PRICE_FILTER', tickSize: '0.10' },
    ] }] } });
  // ★ 취소된 번호는 **목록에서 사라진다.** 사라지지 않으면 `cancelExact`가
  //   "아직 남았다"고 보고 최대 3회 재시도한다 — 그러면 취소 호출 수가
  //   실제 의미와 달라져 시험이 거짓 신호를 낸다.
  const deleted = new Set<string>();
  v.on(OPEN, o.openOrdersFail
    ? { status: 500, json: { code: -1000, msg: 'down' } }
    : { json: () => (o.openOrders ?? [
        { orderId: 111, symbol: 'BTCUSDT', type: 'STOP_MARKET' },
        { orderId: 999, symbol: 'SOLUSDT', type: 'STOP_MARKET' },
      ]).filter((x: any) => !deleted.has(String(x.orderId))) });
  v.on(ORDER, o.cancelReply ?? { json: (): any => {
    const last = [...v.calls].reverse().find(c => c.method === 'DELETE');
    const id = String(last?.params?.orderId ?? '');
    if (id) deleted.add(id);
    return { orderId: Number(id) || 0, status: 'CANCELED' };
  } }, 'DELETE');
  v.on(ORDER, { status: 400, json: { code: -2013, msg: 'Order does not exist.' } }, 'GET');
  v.on(ORDER, o.orderReply ?? {
    json: { orderId: 7777, symbol: 'BTCUSDT', status: 'FILLED',
      executedQty: '0.010', avgPrice: '100000' } }, 'POST');
  v.on(POS, o.positionsFail
    ? { status: 500, json: { code: -1000, msg: 'down' } }
    : { json: () => {
        const sent = v.orderSends().length > 0;
        if (sent && o.positionsAfter) return o.positionsAfter;
        const open = !sent || o.leftAfter === true;
        const rows = o.positions ?? [{ symbol: 'BTCUSDT', positionAmt: '0.010',
          entryPrice: '100000', markPrice: '100000', leverage: '10',
          marginType: 'isolated', liquidationPrice: '90000', unRealizedProfit: '0' }];
        return open ? rows : rows.map((r: any) => ({ ...r, positionAmt: '0' }));
      } });
  return v;
}

async function exec(venue: FakeVenue, actionMode: string, over: any = {}) {
  const restore = venue.install();
  const unenv = withCryptoEnv();
  const db = new FakeDb();
  try {
    const r = await executeKillActions(db as any, 'u1', 'conn-1', {
      key: KEY, secret: SECRET, testnet: true, exchange: 'binance',
      actionMode, ...over,
    });
    return { r, db };
  } finally { restore(); unenv(); }
}

/** 취소(DELETE) 호출 수 — 0이어야 하는 자리에서 0인지 센다 */
const cancels = (v: FakeVenue) => v.countOf(ORDER, 'DELETE');

// ══════════ 웹훅: 킬스위치가 켜져도 청산 신호는 통과한다 ══════════
//
// `/api/webhook/tradingview`는 같은 질문 — "이 신호가 청산인가" — 을
// **두 곳에서 따로** 답하고 있었다.
//
//   · 킬스위치 판정:   `!body.reduceOnly`               (truthy)
//   · 주문 분류(isExit): reduceOnly === true || orderType close* || action close*/exit*
//
// 그래서 `orderType: 'closeLong'` 신호(트레이딩뷰 청산 알림의 기본 모양,
// reduceOnly 칸 없음)는 킬스위치가 켜진 계좌에서 **신규 진입으로 취급돼
// 버려졌다** — 바로 그 순간이 포지션을 닫아야 하는 때인데.
// 거꾸로 `reduceOnly: "false"`(문자열)는 킬스위치 판정에선 청산, 주문
// 분류에선 진입이었다.
//
// 거래소는 부르지 않는다. 킬스위치 판정 **바로 다음** 단계(중복 차단)를
// 가짜로 바꿔 "중복"을 돌려주게 해 두고, 응답이 킬스위치 거절인지
// 중복 응답인지로 **킬스위치 문을 지났는지**만 본다.
async function runWebhookKillSwitchExitTests() {
  const WH_SECRET = 'wh-code-test-0123456789';
  const USER_SECRET = 'tvw_user-secret-test-0123456789';
  const routePath = require.resolve('../../app/api/webhook/tradingview/route');
  const stubs: Record<string, any> = {
    [require.resolve('../../lib/safety')]: {
      validatePreOrder: async () => ({ allowed: true, blockers: [], warnings: [] }),
      isDuplicateWebhook: () => false,
      logAudit: () => {},
      getKillSwitchState: () => ({ active: false, reason: null }),
    },
    [require.resolve('../../lib/risk/idempotency')]: {
      signalKeySet: () => ['k'],
      claimSignal: async () => ({ duplicate: true, reason: 'PAST_KILL_SWITCH' }),
      cleanupDedup: async () => ({ ok: true }),
    },
    [require.resolve('../../lib/notify/telegram')]: {
      sendTelegramAlert: async () => ({ ok: true }),
      sendTelegram: async () => ({ ok: true }),
      fmtError: (m: string) => m,
    },
  };
  const { hashSecret } = require('../../lib/security/webhookAuth');

  /** 테이블 세 개만 아는 가짜 Supabase. 킬스위치 표는 실제 판정기가 읽는다 */
  function fakeSb(ks: { active?: boolean; readError?: string }) {
    return {
      from(table: string) {
        const q: any = {
          select: () => q, eq: () => q, limit: () => q, update: () => q,
          single: async () => table === 'exchange_connections'
            ? { data: { id: 'c-1', user_id: 'u-1', exchange_id: 'binance', is_testnet: true, has_withdrawal: false }, error: null }
            : { data: null, error: null },
          maybeSingle: async () => {
            if (table === 'webhook_secrets') {
              return { data: { user_id: 'u-1', secret_hash: hashSecret(USER_SECRET), revoked_at: null }, error: null };
            }
            if (table === 'kill_switch_state') {
              return ks.readError
                ? { data: null, error: { message: ks.readError } }
                : { data: { active: !!ks.active, trigger_reason: 'test' }, error: null };
            }
            return { data: null, error: null };
          },
          then: (res: any) => res({ data: null, error: null }),
        };
        return q;
      },
    };
  }

  async function post(body: Record<string, any>, ks: { active?: boolean; readError?: string }) {
    const adminPath = require.resolve('../../lib/supabase/admin');
    const saved: Record<string, any> = {};
    const all = { ...stubs, [adminPath]: { getSupabaseAdmin: () => fakeSb(ks) } };
    for (const [k, exp] of Object.entries(all)) {
      saved[k] = require.cache[k];
      require.cache[k] = { id: k, filename: k, loaded: true, exports: exp } as any;
    }
    const prevEnv = process.env.TRADINGVIEW_WEBHOOK_SECRET;
    process.env.TRADINGVIEW_WEBHOOK_SECRET = WH_SECRET;
    delete require.cache[routePath];
    try {
      const { POST } = require(routePath);
      const r = await POST({ json: async () => ({
        code: WH_SECRET, secret: USER_SECRET, mode: 'testnet', userId: 'u-1',
        connectionId: 'c-1', symbol: 'BTCUSDT', id: `t-${Math.random()}`, ...body,
      }) } as any);
      return await r.json();
    } finally {
      delete require.cache[routePath];
      for (const [k, prev] of Object.entries(saved)) {
        if (prev) require.cache[k] = prev; else delete require.cache[k];
      }
      if (prevEnv === undefined) delete process.env.TRADINGVIEW_WEBHOOK_SECRET;
      else process.env.TRADINGVIEW_WEBHOOK_SECRET = prevEnv;
    }
  }

  const passedKill = (j: any) => j?.duplicate === true && /PAST_KILL_SWITCH/.test(String(j?.message));
  const blockedKill = (j: any) => j?.blocked === true && j?.dropped === true && /킬스위치/.test(String(j?.message));

  // 대조군 — 시험 장치가 킬스위치를 실제로 켜고 있다는 증거
  const openActive = await post({ orderType: 'openLong', side: 'buy' }, { active: true });
  test('웹훅 대조: 킬스위치 켜짐 + openLong → 버린다', () => {
    assert(blockedKill(openActive), `막지 않았다: ${JSON.stringify(openActive)}`);
  });
  const openOff = await post({ orderType: 'openLong', side: 'buy' }, { active: false });
  test('웹훅 대조: 킬스위치 꺼짐 + openLong → 킬스위치 문을 지난다', () => {
    assert(passedKill(openOff), `지나지 못했다: ${JSON.stringify(openOff)}`);
  });

  const closeActive = await post({ orderType: 'closeLong', side: 'sell' }, { active: true });
  test('★ 웹훅: 킬스위치 켜짐 + closeLong(reduceOnly 칸 없음) → 청산은 버리지 않는다', () => {
    assert(passedKill(closeActive), `청산 신호를 버렸다: ${JSON.stringify(closeActive)}`);
  });
  const exitAction = await post({ action: 'exit', side: 'sell' }, { active: true });
  test('★ 웹훅: 킬스위치 켜짐 + action=exit → 청산은 버리지 않는다', () => {
    assert(passedKill(exitAction), `청산 신호를 버렸다: ${JSON.stringify(exitAction)}`);
  });
  const closeUnknown = await post({ orderType: 'closeShort', side: 'buy' }, { readError: 'db down' });
  test('★ 웹훅: 킬스위치 못 읽음 + closeShort → 청산은 막지 않는다', () => {
    assert(passedKill(closeUnknown), `청산 신호를 막았다: ${JSON.stringify(closeUnknown)}`);
  });
  const openUnknown = await post({ orderType: 'openLong', side: 'buy' }, { readError: 'db down' });
  test('웹훅: 킬스위치 못 읽음 + openLong → 진입은 막는다', () => {
    assert(!passedKill(openUnknown) && /확인하지 못해/.test(String(openUnknown?.message)),
      `진입이 지나갔다: ${JSON.stringify(openUnknown)}`);
  });
  const strFalse = await post({ orderType: 'openLong', side: 'buy', reduceOnly: 'false' }, { active: true });
  test('★ 웹훅: 킬스위치 켜짐 + reduceOnly "false"(문자열) 진입 → 버린다', () => {
    assert(blockedKill(strFalse), `문자열 "false"가 킬스위치를 지나갔다: ${JSON.stringify(strFalse)}`);
  });
}

export async function runKillCloseIntegrationTests() {
  console.log('[통합 — 긴급 종료 안전성 (fetch·DB만 가짜)]');

  await runWebhookKillSwitchExitTests();

  // ══════════ ① 단방향 정상 — 대상만 취소하고 닫는다 ══════════
  {
    const v = venueFor();
    const { r } = await exec(v, 'ABCD');

    test('① 단방향: 대상 심볼 주문만 취소하고 축소 전용으로 닫는다', () => {
      assert(v.calls.length > 0, '거래소 호출이 하나도 없다 — 경로가 안 돌았다');
      eq(r.safety?.mayClose, true);
      eq(r.safety?.planCode, 'PROCEED');
      eq(v.orderSends().length, 1, '종료 주문 1건');
      eq(cancels(v), 1, '취소 1건 (대상 심볼만)');
      eq(r.close?.success, true);
      eq(r.safety?.protectionCode, 'CLOSED');
      eq(r.safety?.unprotected, false);
    });

    test('★ ① 종료 주문에 멱등 식별자가 실린다', () => {
      const send = v.orderSends()[0];
      const cid = send.params.newClientOrderId;
      assert(!!cid, '멱등 키가 없다 — 거래소가 중복을 알아볼 수 없다');
      assert(cid.startsWith('k5t'), `긴급 종료 접두사여야 한다 — ${cid}`);
      eq(send.params.reduceOnly, 'true');
      eq(send.params.side, 'SELL', 'LONG을 닫으려면 SELL');
    });

    test('★ ① 계좌 전체 취소 엔드포인트를 부르지 않는다', () => {
      eq(v.countOf('/fapi/v1/allOpenOrders'), 0,
        '★ 계좌 전체 취소는 다른 전략의 보호주문까지 지운다');
    });

    test('★ ① 모드 조회가 취소보다 먼저 일어난다', () => {
      const iDual = v.calls.findIndex(c => c.path.includes(DUAL));
      const iDel = v.calls.findIndex(c => c.method === 'DELETE');
      assert(iDual >= 0, '모드를 읽지 않았다');
      assert(iDel < 0 || iDual < iDel, '★ 모드 확인이 취소보다 앞이어야 한다');
    });
  }

  // ══════════ ② 양방향 — 취소 0건 · 주문 0건 ══════════
  {
    const v = venueFor({ hedge: true });
    const { r } = await exec(v, 'ABCD');

    test('★★ ② 양방향 계좌: 보호주문을 취소하지 않고 주문도 보내지 않는다', () => {
      eq(cancels(v), 0, '★ 닫지도 못하면서 보호만 벗기면 안 된다');
      eq(v.orderSends().length, 0);
      eq(r.safety?.mayClose, false);
      eq(r.safety?.mayCancel, false);
      eq(r.safety?.planCode, 'BLOCKED_HEDGE');
      eq(r.safety?.manualInterventionRequired, true);
      eq(r.safety?.unprotected, false, '보호주문이 그대로 남아 있다');
    });
  }

  // ══════════ ③ 모드 UNKNOWN — 취소 0건 · 주문 0건 ══════════
  {
    const v = venueFor({ modeFails: true });
    const { r } = await exec(v, 'ABCD');

    test('★★ ③ 모드를 못 읽으면 취소 0건 · 주문 0건', () => {
      eq(cancels(v), 0);
      eq(v.orderSends().length, 0);
      eq(r.safety?.planCode, 'BLOCKED_MODE_UNKNOWN');
      eq(r.safety?.manualInterventionRequired, true);
    });
  }

  // ══════════ ④ 포지션을 못 읽음 ══════════
  {
    const v = venueFor({ positionsFail: true });
    const { r } = await exec(v, 'ABCD');

    test('★ ④ 포지션을 못 읽으면 flat이 아니다 — 취소 0건 · 주문 0건', () => {
      eq(cancels(v), 0);
      eq(v.orderSends().length, 0);
      eq(r.safety?.planCode, 'BLOCKED_POSITIONS_UNREAD');
    });
  }

  // ══════════ ⑤ 미체결을 못 읽음 — 전체 취소로 대신하지 않는다 ══════════
  {
    const v = venueFor({ openOrdersFail: true });
    const { r } = await exec(v, 'ABCD');

    test('★ ⑤ 미체결을 못 읽으면 취소를 건너뛰고 종료만 한다', () => {
      eq(cancels(v), 0, '★ 임의 전체 취소 금지');
      eq(v.orderSends().length, 1, '종료는 위험을 줄이는 방향');
      eq(r.safety?.planCode, 'BLOCKED_ORDERS_UNREAD');
      eq(r.safety?.manualInterventionRequired, true);
    });
  }

  // ══════════ ⑥ SHORT 포지션 — 절댓값에 속지 않는다 ══════════
  {
    const v = venueFor({ positions: [{ symbol: 'BTCUSDT', positionAmt: '-0.010',
      entryPrice: '100000', markPrice: '100000', leverage: '10',
      marginType: 'isolated', liquidationPrice: '110000', unRealizedProfit: '0' }] });
    const { r } = await exec(v, 'ABCD');

    test('★ ⑥ SHORT 포지션이 실제로 닫힌다 (BUY로 나간다)', () => {
      eq(v.orderSends().length, 1);
      eq(v.orderSends()[0].params.side, 'BUY', '★ SHORT를 닫으려면 BUY');
      eq(r.safety?.mayClose, true);
      eq(r.close?.success, true);
    });
  }

  // ══════════ ⑦ 울타리 상실 — 취소 0건 · 주문 0건 ══════════
  {
    const v = venueFor();
    const { r } = await exec(v, 'ABCD', { stillMine: async () => false });

    test('★★ ⑦ 쓰기 직전 울타리를 잃으면 취소 0건 · 주문 0건', () => {
      eq(cancels(v), 0, '★ 임차를 잃은 실행자가 남의 보호주문을 지우면 안 된다');
      eq(v.orderSends().length, 0);
      eq(r.safety?.ordersSent, 0);
    });
  }

  {
    const v = venueFor();
    const { r } = await exec(v, 'ABCD', {
      stillMine: async () => { throw new Error('db down'); } });

    test('★ ⑦-b 울타리 조회가 던지면 쓰지 않는다 (fail-closed)', () => {
      eq(cancels(v), 0);
      eq(v.orderSends().length, 0);
      void r;
    });
  }

  // ══════════ ⑦-c 선점했지만 상대가 이미 닫았다 ══════════
  //
  //   선점만으로 **이미 전송 중인 주문**은 취소되지 않는다. 그래서 상대가
  //   먼저 닫아 버린 상태로 우리가 도착할 수 있다. 그때 우리는 **새 주문을
  //   보내지 않고**, 닫힌 것을 실패로 적지도 않아야 한다.
  {
    const v = venueFor({ positions: [{ symbol: 'BTCUSDT', positionAmt: '0',
      entryPrice: '0', markPrice: '100000', leverage: '10',
      marginType: 'isolated', liquidationPrice: '0', unRealizedProfit: '0' }] });
    const { r } = await exec(v, 'ABCD');

    test('★ ⑦-c 상대가 이미 닫았으면 주문 0건이고 실패가 아니다', () => {
      eq(v.orderSends().length, 0, '★ 이미 닫힌 자리에 보내면 반대 포지션이 된다');
      eq(cancels(v), 0, '닫을 것이 없으면 취소도 하지 않는다');
      eq(r.safety?.planCode, 'NOTHING_TO_DO');
      eq(r.safety?.manualInterventionRequired, false);
    });
  }

  // ══════════ ⑦-d 상대의 주문이 전송 중이다 (같은 멱등 키) ══════════
  //
  //   선점 직후, 상대가 **같은 종료 의도**로 이미 보낸 주문이 거래소에
  //   있을 수 있다. 그때 우리 주문은 중복 식별자로 거부된다 — 그것은
  //   실패가 아니라 "누가 이미 보냈다"는 뜻이고, 결과는 재조회가 정한다.
  {
    const v = venueFor({
      orderReply: { status: 400,
        json: { code: -4116, msg: 'Duplicate client order id.' } },
      // 상대의 주문이 체결돼 잔여 0
      leftAfter: false,
    });
    const { r } = await exec(v, 'ABCD');

    test('★ ⑦-d 같은 멱등 키의 중복 거부는 실패로 적지 않는다', () => {
      eq(v.orderSends().length, 1, '★ 중복 응답 뒤에 또 보내지 않는다');
      eq(r.close?.success, true, '재조회로 잔여 0을 확인했다');
      eq(r.safety?.protectionCode, 'CLOSED');
      eq(r.safety?.unprotected, false);
    });
  }
  {
    // 같은 상황에서 잔여가 남아 있으면 **모른다**로 적는다
    const v = venueFor({
      orderReply: { status: 400,
        json: { code: -4116, msg: 'Duplicate client order id.' } },
      leftAfter: true,
    });
    const { r } = await exec(v, 'ABCD');

    test('★ ⑦-d2 중복 거부 + 잔여 있으면 닫혔다고 적지 않는다', () => {
      eq(r.close?.success, false);
      eq(r.safety?.protectionCode, 'UNPROTECTED_EXPOSURE',
        '★ 취소는 했고 포지션은 남았다');
      eq(r.safety?.unprotected, true);
      eq(r.safety?.manualInterventionRequired, true);
    });
  }

  // ══════════ ⑧ 주문 타임아웃 — 재전송하지 않는다 ══════════
  {
    const v = venueFor({ orderReply: { timeout: true }, leftAfter: true });
    const { r } = await exec(v, 'ABCD');

    test('★ ⑧ 전송이 모호하면 곧바로 재전송하지 않는다', () => {
      eq(v.orderSends().length, 1, '★ 중복 전송 0');
      eq(r.close?.success, false);
      eq(r.safety?.protectionCode, 'UNPROTECTED_EXPOSURE',
        '★ 취소했는데 포지션이 남았다');
      eq(r.safety?.unprotected, true);
      eq(r.safety?.manualInterventionRequired, true);
    });
  }

  // ══════════ ⑨ 거부 + 잔여 — 무방비 노출로 적는다 ══════════
  {
    const v = venueFor({
      orderReply: { status: 400, json: { code: -2010, msg: 'rejected' } },
      leftAfter: true,
    });
    const { r } = await exec(v, 'ABCD');

    test('★★ ⑨ 보호주문을 취소한 뒤 종료가 실패하면 무방비로 적는다', () => {
      assert(cancels(v) >= 1, '취소는 보냈다');
      eq(r.safety?.protectionCode, 'UNPROTECTED_EXPOSURE');
      eq(r.safety?.unprotected, true);
      eq(r.close?.success, false, '★ 실패를 성공으로 적지 않는다');
    });

    test('★ ⑨ 거부 뒤 재시도 전에 거래소에 먼저 묻는다', () => {
      assert(v.countOf(ORDER, 'GET') >= 1,
        '★ 재시도 전 조회가 없으면 중복 주문이 나간다');
    });
  }

  // ══════════ ⑨-b 수량을 못 읽은 줄이 남았는데 "전부 닫혔다"로 적었다 ══════════
  //
  //   계획(`planKillClose`)은 수량을 못 읽은 줄을 **플랫이라고 말할 수
  //   없다**며 `unusableTargets`로 세고 닫지 않는다. 그런데 종료 뒤
  //   잔여를 세는 `readLeftover`는 같은 줄을 `Number(null) === 0`으로
  //   읽어 **잔여에서 뺐다.** 읽을 수 있던 BTC만 닫히면 잔여 0 →
  //   `CLOSED_VERIFIED` · "포지션 0을 거래소에서 확인했습니다" — ETH
  //   포지션은 거래소에 그대로 열려 있는데.
  {
    const ETH_UNREADABLE = { symbol: 'ETHUSDT', positionAmt: 'garbage',
      entryPrice: '3000', markPrice: '3000', leverage: '10',
      marginType: 'isolated', liquidationPrice: '2700', unRealizedProfit: '0' };
    const BTC = { symbol: 'BTCUSDT', positionAmt: '0.010',
      entryPrice: '100000', markPrice: '100000', leverage: '10',
      marginType: 'isolated', liquidationPrice: '90000', unRealizedProfit: '0' };
    const v = venueFor({
      positions: [BTC, ETH_UNREADABLE],
      positionsAfter: [{ ...BTC, positionAmt: '0' }, ETH_UNREADABLE],
    });
    const { r } = await exec(v, 'ABCD');

    test('★★ ⑨-b 수량을 못 읽은 포지션이 남았으면 닫혔다고 적지 않는다', () => {
      eq(r.safety?.planCode, 'PROCEED_PARTIAL', '읽을 수 있는 BTC만 닫는 계획');
      eq(r.safety?.unusableTargets, 1, 'ETH 줄은 수량을 못 읽었다');
      eq(v.orderSends().length, 1, 'BTC 종료 1건만 — 모르는 수량으로 보내지 않는다');
      eq(r.close?.success, false, '★ ETH가 남았는데 성공으로 적었다');
      eq(r.close?.remaining, 1, '★ 못 읽은 줄은 잔여 0이 아니다');
      assert(r.safety?.protectionCode !== 'CLOSED',
        `★ "포지션 0을 확인했다"고 적었다 (${r.safety?.protectionCode})`);
      eq(r.safety?.manualInterventionRequired, true);
    });
  }

  // ══════════ ⑩ 닫지 않는 단계(C만) — 보호주문을 남긴다 ══════════
  {
    const v = venueFor({ openOrders: [
      { orderId: 111, symbol: 'BTCUSDT', type: 'STOP_MARKET' },  // 포지션 있음
      { orderId: 222, symbol: 'ETHUSDT', type: 'LIMIT' },        // 포지션 없음
    ] });
    const { r } = await exec(v, 'ABC');

    test('★★ ⑩ 닫지 않는 단계는 포지션이 있는 심볼의 주문을 취소하지 않는다', () => {
      eq(v.orderSends().length, 0, '이 단계는 포지션을 닫지 않는다');
      eq(r.safety?.retainedProtective, 1, '★ BTCUSDT 주문은 보호일 수 있어 남긴다');
      eq(r.safety?.cancelScope, 1, 'ETHUSDT 대기 주문만 취소');
      const deleted = v.calls.filter(c => c.method === 'DELETE');
      eq(deleted.length, 1);
      eq(deleted[0].params.orderId, '222', '★ 지운 것은 포지션 없는 심볼의 것뿐');
    });
  }

  // ══════════ ⑪ 재시작 — 같은 노출이면 같은 식별자 ══════════
  {
    const a = venueFor(); await exec(a, 'ABCD');
    const b = venueFor(); await exec(b, 'ABCD');

    test('★ ⑪ 재시작해도 같은 노출이면 같은 멱등 식별자다', () => {
      eq(a.orderSends()[0].params.newClientOrderId,
        b.orderSends()[0].params.newClientOrderId);
    });
  }

  // ══════════ ⑫ 부분 체결 뒤 다음 회차 ══════════
  {
    const first = venueFor({ leftAfter: true });
    await exec(first, 'ABCD');
    const second = venueFor({ positions: [{ symbol: 'BTCUSDT', positionAmt: '0.004',
      entryPrice: '100000', markPrice: '100000', leverage: '10',
      marginType: 'isolated', liquidationPrice: '90000', unRealizedProfit: '0' }] });
    const { r } = await exec(second, 'ABCD');

    test('★ ⑫ 부분 체결 뒤 다음 회차는 지금 관측한 노출로 닫는다', () => {
      eq(second.orderSends()[0].params.quantity, '0.004',
        '★ 진입 수량이 아니라 지금 노출');
      eq(r.close?.success, true);
      assert(first.orderSends()[0].params.newClientOrderId
        !== second.orderSends()[0].params.newClientOrderId,
        '★ 다른 수량은 다른 의도 — 정당한 재시도가 막히지 않는다');
    });
  }

  // ══════════ ⑬ 판정 정본이 실제로 이 경로를 통제하는가 ══════════
  test('★ ⑬ 판정 정본이 막으면 어떤 입력으로도 취소가 열리지 않는다', () => {
    for (const mv of [
      null,
      { ok: false, code: 'UNKNOWN', mode: null, message: '' },
      { ok: false, code: 'HEDGE_UNVERIFIED', mode: 'HEDGE' as const, message: '' },
    ]) {
      const p = planKillClose({
        modeVerdict: mv as any,
        positions: { ok: true, rows: [{ symbol: 'BTCUSDT', amount: 1, side: 'LONG' }] },
        openOrders: { ok: true, rows: [{ id: '1', symbol: 'BTCUSDT' }] },
      });
      eq(p.mayCancel, false);
      eq(p.cancelIds.length, 0);
    }
  });

  await runCancelProtectionCountTests();
  await runEquityReadTests();
}

// ══════════ 전량 청산 뒤 보호주문 정리 — 거절된 취소를 "취소됨"으로 세지 않는다 ══════════
//
// 실제로 도는 것: `futuresCancelProtection` → `getFuturesOpenOrders` →
//   `cancelFuturesOrder` → 서명 생성 · 응답 파싱. 가짜는 `fetch` 한 겹.
//
// `cancelFuturesOrder`는 **던지지 않는다** — 거래소 거절을 받으면
// `{ success: false }`를 돌려준다. 그런데 정리 루프는
// `try { await cancel(); n++ } catch {}`였다. catch는 한 번도 발동하지
// 않으므로 **거절된 취소가 전부 "취소됨"으로 세어졌다.** 결과는
// `cancelled: 1 · " · 남은 보호 주문 1건 취소"` — 평탄해진 포지션 위에
// 손절이 무장된 채 남아 있는데(트리거에 닿으면 반대 포지션이 열린다)
// 화면은 "정리했다"고 말한다.
const CP_STOP = {
  orderId: 8801, symbol: 'BTCUSDT', type: 'STOP_MARKET', side: 'SELL',
  stopPrice: '99000', closePosition: true, reduceOnly: false,
  origQty: '0', price: '0', workingType: 'MARK_PRICE', status: 'NEW',
};
const CP_TP = { ...CP_STOP, orderId: 8802, type: 'TAKE_PROFIT_MARKET', stopPrice: '120000' };

async function runCancelProtectionCountTests() {
  const { futuresCancelProtection } = await import('../../lib/exchanges/futuresAdapter');
  const run = async (v: FakeVenue) => {
    const restore = v.install();
    try { return await futuresCancelProtection('binance', KEY, SECRET, true, 'BTCUSDT'); }
    finally { restore(); }
  };

  // ── ⑭ 거래소가 취소를 거절하면 0건이다 ──
  {
    const v = new FakeVenue()
      .on(OPEN, { json: [CP_STOP] })
      .on(ORDER, { status: 500, json: { code: -1000, msg: 'Internal error' } }, 'DELETE');
    const r = await run(v);
    test('★ ⑭ 거절된 취소를 "취소됨"으로 세지 않는다', () => {
      eq(v.countOf(ORDER, 'DELETE'), 1, '취소 시도는 실제로 나가야 한다');
      eq(r.cancelled, 0, '거래소가 거절했는데 1건 취소로 적었다');
      assert(r.note.includes('⚠'),
        `남은 손절을 사람에게 알리지 않았다: ${JSON.stringify(r.note)}`);
      assert(!/^ · 남은 보호 주문 \d+건 취소$/.test(r.note), '성공 문구가 나갔다');
    });
  }

  // ── ⑮ 둘 중 하나만 거절되면 "1건만"이다 ──
  {
    const v = new FakeVenue()
      .on(OPEN, { json: [CP_STOP, CP_TP] })
      .onParams(ORDER, 'DELETE', { orderId: '8801' },
        { json: { orderId: 8801, status: 'CANCELED' } })
      .onParams(ORDER, 'DELETE', { orderId: '8802' },
        { status: 400, json: { code: -1003, msg: 'Too many requests' } });
    const r = await run(v);
    test('★ ⑮ 일부만 취소되면 실제로 취소된 수만 센다', () => {
      eq(v.countOf(ORDER, 'DELETE'), 2);
      eq(r.cancelled, 1);
      assert(r.note.includes('⚠') && r.note.includes('2건 중 1건'),
        `부분 실패 문구가 아니다: ${JSON.stringify(r.note)}`);
    });
  }

  // ── ⑯ 받아들여진 취소는 그대로 센다 (⑭가 공허하지 않다) ──
  {
    const v = new FakeVenue()
      .on(OPEN, { json: [CP_STOP] })
      .on(ORDER, { json: { orderId: 8801, status: 'CANCELED' } }, 'DELETE');
    const r = await run(v);
    test('★ ⑯ 받아들여진 취소는 1건으로 센다', () => {
      eq(r.cancelled, 1);
      eq(r.note, ' · 남은 보호 주문 1건 취소');
    });
  }
}

// ── 킬스위치가 읽는 총자산 — 못 읽은 잔고 칸을 0으로 적지 않는다 ──
//
// `/api/risk/kill-switch/status` 는 `futuresEquityUsd` 가 `equity: null` 을
// 돌려줄 때만 평가를 멈춘다. 그런데 바이낸스 잔고 칸이 숫자가 아니면
// (`getFuturesBalance` 의 `parseFloat` → NaN) `Number(NaN || 0)` 이 **0** 이
// 되어 유한한 값으로 나갔다. Gate 의 `total: null`·`''` 도 `Number()` 가 0 으로
// 바꿨다. 그 0 은 낙폭 -100% 로 평가되어 멀쩡한 계좌에서 킬스위치를
// 발동시키고, 행동 조합에 D 가 있으면 포지션을 전부 닫는다.
async function runEquityReadTests() {
  const { futuresEquityUsd } = await import('../../lib/exchanges/futuresAdapter');
  const BAL = '/fapi/v2/balance';
  const GACCT = '/api/v4/futures/usdt/accounts';
  // 결과를 먼저 받고 나서 판정한다 — `test` 안에서 기다리면 fetch 가
  // 이미 원래대로 돌아간 뒤에 돈다.
  const run = async (v: FakeVenue, ex: 'binance' | 'gate') => {
    const restore = v.install();
    try { return await futuresEquityUsd(ex, KEY, SECRET, true); }
    finally { restore(); }
  };
  const bin = (rows: any[]) => run(new FakeVenue().on(BAL, { json: rows }), 'binance');
  const gate = (acct: any) => run(new FakeVenue().on(GACCT, { json: acct }), 'gate');
  const usdt = (over: any) => ({
    asset: 'USDT', balance: '1000', availableBalance: '900', crossUnPnl: '-25', ...over,
  });

  {
    const r = await bin([usdt({})]);
    test('총자산 ① 정상 바이낸스 잔고는 잔고 + 미실현이다', () => {
      eq(r.equity, 975);
      eq(r.error, null);
    });
  }

  for (const [label, over] of [
    ['balance 칸 없음', { balance: undefined }],
    ['balance 가 글자', { balance: 'abc' }],
    ['balance 가 null', { balance: null }],
    ['미실현이 글자', { crossUnPnl: 'n/a' }],
  ] as const) {
    const r = await bin([usdt(over)]);
    test(`★ 총자산 ② 바이낸스 ${label} → 0 이 아니라 모름(null)`, () => {
      eq(r.equity, null, `못 읽은 잔고를 ${r.equity} 로 적었다 — 킬스위치가 -100% 로 평가한다`);
      assert(!!r.error, '이유가 비어 있다');
    });
  }

  {
    const r = await bin([
      { asset: 'BNB', balance: '2', availableBalance: '2', crossUnPnl: '0' },
      { asset: 'BUSD', balance: 'x', availableBalance: '5', crossUnPnl: '0' },
    ]);
    test('★ 총자산 ③ USDT 줄이 없고 다른 줄 하나가 못 읽히면 합계도 모름', () => {
      eq(r.equity, null, `합계를 ${r.equity} 로 적었다`);
    });
  }

  {
    const r = await bin([usdt({ balance: '0', availableBalance: '0', crossUnPnl: '0' })]);
    test('총자산 ④ 정상 0 잔고는 확인된 0 이다 (0 을 모름으로 바꾸지 않는다)', () => {
      eq(r.equity, 0);
      eq(r.error, null);
    });
  }

  for (const [label, over] of [
    ['잔고 숫자 뒤 글자', { balance: '1000junk' }],
    ['잔고 16진 표기', { balance: '0x10' }],
    ['잔고 배열', { balance: [1000] }],
    ['미실현 없음', { crossUnPnl: undefined }],
    ['미실현 null', { crossUnPnl: null }],
    ['미실현 빈 글자', { crossUnPnl: '' }],
    ['미실현 false', { crossUnPnl: false }],
    ['미실현 16진 표기', { crossUnPnl: '0x10' }],
    ['미실현 숫자 뒤 글자', { crossUnPnl: '-25junk' }],
  ] as const) {
    const r = await bin([usdt(over)]);
    test(`총자산 원응답 ${label} → 모름`, () => {
      eq(r.equity, null);
      assert(!!r.error);
    });
  }

  {
    const v = new FakeVenue().on(BAL, { json: [usdt({
      balance: '0', availableBalance: '0', crossUnPnl: '0',
    })] });
    const restore = v.install();
    let r: any;
    try {
      const { getFuturesBalance } = await import('../../lib/exchanges/binanceFutures');
      r = await getFuturesBalance(KEY, SECRET, true);
    } finally { restore(); }
    test('총자산 엄격한 뷰는 기존 balances의 0행 제외 계약을 보존한다', () => {
      eq(r.success, true);
      eq(r.balances.length, 0);
      eq(r.equityBalances.length, 1);
      eq(r.equityBalances[0].balance, 0);
      eq(r.equityBalances[0].unrealizedPnl, 0);
    });
  }

  for (const rows of [
    [usdt({ balance: '0', availableBalance: '0', crossUnPnl: '0' }), usdt({})],
    [usdt({}), usdt({ balance: '0', availableBalance: '0', crossUnPnl: '0' })],
    [usdt({}), usdt({ balance: 'n/a' })],
  ]) {
    const r = await bin(rows);
    test('총자산 중복 USDT 행은 첫 값으로 평가하지 않는다', () => {
      eq(r.equity, null);
      assert(!!r.error);
    });
  }

  {
    const r = await gate({ total: '512.5', currency: 'USDT' });
    test('총자산 ⑤ 정상 Gate total 은 그대로다', () => {
      eq(r.equity, 512.5);
      eq(r.error, null);
    });
  }

  for (const [label, total] of [['null', null], ['빈 글자', ''], ['공백', ' '], ['참', true]] as const) {
    const r = await gate({ total, currency: 'USDT' });
    test(`★ 총자산 ⑥ Gate total 이 ${label} → 0 이 아니라 모름(null)`, () => {
      eq(r.equity, null, `못 읽은 total 을 ${r.equity} 로 적었다`);
      assert(!!r.error, '이유가 비어 있다');
    });
  }
}
