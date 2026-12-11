// scripts/test-tpsl-number-canon.mjs
//
// **TP/SL 라우트가 보호를 걸지 않고도 "설정 완료"라고 답했다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 이 라우트를 그대로 실행해서 본 것. 거래소만 가로챘고 `checkTakeProfit` ·
// `checkStopLoss` · `checkTrailing` · `portionQty` 는 진짜 함수가 돈다.
// 보유 2.0 · 기준가(마크) 50000 · 청산가 40000 · LONG:
//
//   ── 보호 범위가 조용히 줄던 것 ──
//   portionPct: true   → 보호 수량 **0.02** (포지션의 1%). 98%가 무보호인데
//                        응답은 `ok: true` · "설정 완료 (0.02)"
//   portionPct: [50]   → 1 (50%)        portionPct: [[25]] → 0.5 (25%)
//   trailing.callbackRate: true → **콜백 1%**        [3] → 3%
//
//   ── 더 나쁜 것: 아예 보내지 않고 성공이라고 답했다 ──
//   slPrice: 'abc' · 0 · -5 · [] · false · ''  → 손절 주문 **0건**, `ok: true`
//   tpPrice: 'abc' · 0 · false                 → 익절 주문 **0건**, `ok: true`
//   tpPrice 52000 + slPrice 'abc'  → **익절만 걸리고** `ok: true` · "설정 완료"
//
// 왜 통과했나: `if (slPrice != null && Number(slPrice) > 0)` 가 false 면
// 주문을 보내지 않고 지나갔고, 성공 판정은 `out.sl != null && !out.sl.success`
// 였다 — **보내지 않아 null 로 남은 것은 실패로 세지 않았다.**
//
// 이 라우트 아래쪽 주석이 그것을 금지한다: *"손절 실패를 성공에 섞지 않는다.
// 익절만 걸리고 손절이 실패했는데 ok:true를 주면, 사용자는 보호가 걸렸다고
// 믿는다."* 실패는 막았는데 **아예 보내지 않은 것**은 막지 않았다 — 이
// 저장소가 이름 붙인 고장 ①"만들어 놓고 배선을 안 함"이다.
//
// 그래서 이 시험이 보는 것은 응답 코드가 아니라 **거래소로 나간 주문**이다.
// `ok: true` 와 "주문이 실제로 나갔다"는 다른 사실이고, 그 둘이 갈라진 것이
// 이 결함의 전부다.
//
// 순수 판정(`checkStopLoss` 등)은 `tpslPlan` 쪽 시험이 덮는다. 여기서 보는
// 것은 **배선**이다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/binance/futures/tpsl/route.ts';

const HELD = 2;        // 보유 수량 (LONG)
const MARK = 50000;    // 기준가
const LIQ = 40000;     // 청산가

/** 이번 호출에서 거래소로 실제로 나간 것 */
function recorder() {
  const seen = { tp: [], sl: [], trail: [], cancels: 0 };
  const exchange = {
    cancelOpenTPSL: async () => { seen.cancels += 1; return { success: true, cancelled: 0, message: 'ok' }; },
    placeFuturesTPSL: async (_k, _s, args) => {
      (args.type === 'STOP_MARKET' ? seen.sl : seen.tp).push(args);
      return { success: true, orderId: 1, message: 'ok' };
    },
    placeFuturesTrailingStop: async (_k, _s, args) => {
      seen.trail.push(args);
      return { success: true, orderId: 2, message: 'ok' };
    },
  };
  return { seen, exchange };
}

/**
 * 라우트를 그 자리에서 컴파일해 돌린다.
 *
 * 가로채는 것은 **거래소·DB·자격증명**뿐이다. 수를 읽고 판정하는 코드는
 * 전부 실제 모듈이 돈다 — 그래야 이 시험이 배선을 본다.
 */
function loadRoute(exchange) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
      },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name === '@/lib/supabase/admin') {
        return { getSupabaseAdmin: () => ({}), resolveUserId: async () => 'u1' };
      }
      if (name === '@/lib/exchanges/loadCreds') {
        return {
          loadFuturesCreds: async () => ({
            ok: true, exchange: 'binance', key: 'k', secret: 's', testnet: true,
          }),
        };
      }
      if (name === '@/lib/exchanges/futuresAdapter') {
        return {
          futuresPositionRisk: async () => ({
            risk: { positionAmt: HELD, markPrice: MARK, liquidationPrice: LIQ },
          }),
        };
      }
      if (name === '@/lib/exchanges/binanceFutures') return exchange;
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

async function post(extra) {
  const { seen, exchange } = recorder();
  const body = { connectionId: 'c1', symbol: 'BTCUSDT', positionSide: 'LONG', ...extra };
  const { POST } = loadRoute(exchange);
  const res = await POST({
    json: async () => body,
    headers: { get: () => null },
    url: 'http://x/api/binance/futures/tpsl',
    method: 'POST',
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, seen };
}

/** 거래소로 보호주문이 하나도 안 나갔다 */
function assertNothingSent(r, label) {
  assert.equal(r.seen.tp.length, 0, `${label}: 익절이 나갔다`);
  assert.equal(r.seen.sl.length, 0, `${label}: 손절이 나갔다`);
  assert.equal(r.seen.trail.length, 0, `${label}: 트레일링이 나갔다`);
}

/** 막혔다면 `ok`도 "설정 완료"도 없어야 한다 */
function assertNotClaimedDone(r, label) {
  assert.notEqual(r.json.ok, true, `${label}: ok:true 를 적었다`);
  assert.notEqual(r.json.executed, true, `${label}: executed:true 를 적었다`);
  // 거절 **문구 안에** 「설정 완료」라는 말이 들어갈 수 있다("…로 적지
  // 않습니다"). 보는 것은 **완료라고 적었는가**이므로 문장 머리만 본다.
  assert.ok(!/^설정 완료/.test(r.json.message || ''), `${label}: "설정 완료"를 적었다`);
}

// ── 대조군: 멀쩡한 값은 그대로 걸린다 ───────────────────

test('대조군 — 손절 49000 은 그 가격으로 전량 걸린다', async () => {
  const r = await post({ slPrice: 49000 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.sl.length, 1);
  assert.equal(r.seen.sl[0].stopPrice, 49000);
  assert.equal(r.seen.sl[0].quantity, undefined);   // 전량
  assert.equal(r.json.ok, true);
});

test('대조군 — 익절 52000', async () => {
  const r = await post({ tpPrice: 52000 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.tp[0].stopPrice, 52000);
  assert.equal(r.seen.tp[0].type, 'TAKE_PROFIT_MARKET');
});

test('대조군 — portionPct 50 은 보유 2.0 의 절반인 1 로 걸린다', async () => {
  const r = await post({ slPrice: 49000, portionPct: 50 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.sl[0].quantity, 1);
  assert.equal(r.json.portionQty, 1);
});

test("대조군 — portionPct '1e2' 는 100 이므로 전량이다", async () => {
  const r = await post({ slPrice: 49000, portionPct: '1e2' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.portionQty, null);
  assert.equal(r.seen.sl[0].quantity, undefined);
});

test('대조군 — 트레일링 콜백 2%', async () => {
  const r = await post({ trailing: { callbackRate: 2 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.trail[0].callbackRate, 2);
  assert.equal(r.seen.trail[0].activationPrice, null);
});

test('대조군 — 트레일링 발동가 51000 은 그대로 넘어간다', async () => {
  const r = await post({ trailing: { callbackRate: 2, activationPrice: 51000 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.trail[0].activationPrice, 51000);
});

// ── 보내지 않고 "설정 완료"라고 답하던 것 ───────────────

test('★ slPrice 를 못 읽으면 손절 0건에 ok:true 였다', async () => {
  for (const v of ['abc', 0, -5, [], false, true, [48000], {}]) {
    const r = await post({ slPrice: v });
    const label = `slPrice ${JSON.stringify(v)}`;
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'sl_price_unreadable', label);
    assertNothingSent(r, label);
    assertNotClaimedDone(r, label);
  }
});

test('★ tpPrice 를 못 읽으면 익절 0건에 ok:true 였다', async () => {
  for (const v of ['abc', 0, -5, [], false, true, [53000], {}]) {
    const r = await post({ tpPrice: v });
    const label = `tpPrice ${JSON.stringify(v)}`;
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'tp_price_unreadable', label);
    assertNothingSent(r, label);
    assertNotClaimedDone(r, label);
  }
});

test('★ 가장 나쁜 조합 — 익절만 걸리고 손절은 안 걸렸는데 "설정 완료"', async () => {
  const r = await post({ tpPrice: 52000, slPrice: 'abc' });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'sl_price_unreadable');
  // 손절을 못 걸 것이면 **익절도 보내지 않는다** — 반쪽 보호를 만들지 않는다
  assertNothingSent(r, 'tp ok + sl unreadable');
  assertNotClaimedDone(r, 'tp ok + sl unreadable');
});

test('★ 손절 0 도 같다 — 0 은 "손절 없음"이 아니라 못 읽은 값이다', async () => {
  const r = await post({ tpPrice: 52000, slPrice: 0 });
  assert.equal(r.json.error, 'sl_price_unreadable');
  assertNothingSent(r, 'tp ok + sl 0');
});

test('못 읽었다는 사유가 응답에 적힌다 — "설정 완료"로 적지 않는다는 말까지', async () => {
  const r = await post({ slPrice: 'abc' });
  assert.match(r.json.message, /읽지 못/);
  assert.match(r.json.message, /설정 완료/);   // "…로 적지 않습니다" 라는 설명
  assert.ok(!/^설정 완료/.test(r.json.message), r.json.message);
});

// ── `''` 는 「안 보냈다」다 ──────────────────────────────
//
// ⚠ 앞 커밋의 관문은 `''` 를 **「보냈는데 못 읽음」**으로 읽어서 400 을
// 돌려줬다. 그것이 틀렸다. 같은 파일이 `portionPct` 와
// `trailing.activationPrice` 에서는 `''` 를 **미전달**로 읽는다 — 한 파일
// 안에서 같은 값이 두 가지를 뜻하면 언젠가 갈리고, 실제로 갈렸다:
// "익절만 걸겠다"는 뜻으로 `slPrice: ''` 를 같이 보낸 요청이 **전부**
// 거절됐다(익절 0건 · 손절 0건).

test("★ 익절만 걸려고 slPrice: '' 를 같이 보낸 요청을 거절하던 것", async () => {
  const r = await post({ tpPrice: 52000, slPrice: '' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.tp.length, 1, '익절이 나가야 한다');
  assert.equal(r.seen.tp[0].stopPrice, 52000);
  assert.equal(r.seen.sl.length, 0, '손절은 요청하지 않았다');
  assert.equal(r.json.ok, true);
});

test("★ 손절만 걸려고 tpPrice: '' 를 같이 보낸 요청도 같다", async () => {
  const r = await post({ slPrice: 49000, tpPrice: '' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.seen.sl.length, 1);
  assert.equal(r.seen.sl[0].stopPrice, 49000);
  assert.equal(r.seen.tp.length, 0);
});

test("`''` 하나만 오면 걸 것이 없다 — 조용히 ok:true 로 나가지 않는다", async () => {
  for (const extra of [{ slPrice: '' }, { tpPrice: '' }, { tpPrice: '', slPrice: '' }]) {
    const r = await post(extra);
    const label = JSON.stringify(extra);
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'no_tp_sl', label);
    assertNothingSent(r, label);
    assertNotClaimedDone(r, label);
  }
});

test("`''` 판정이 한 곳에서 만들어진다 — 두 벌로 만들지 않는다", () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  assert.match(src, /const tpGiven = tpPrice != null && tpPrice !== '';/);
  assert.match(src, /const slGiven = slPrice != null && slPrice !== '';/);
  assert.match(src, /const tpAsked = tpGiven;/);
  assert.match(src, /const slAsked = slGiven;/);
  assert.match(src, /if \(!tpGiven && !slGiven && !trailing\)/);
});

// ── 보호 범위가 조용히 줄던 것 ──────────────────────────

test('★ portionPct: true 가 포지션의 1%(0.02)만 보호하던 것', async () => {
  const r = await post({ slPrice: 49000, portionPct: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'portion_unreadable');
  assertNothingSent(r, 'portionPct true');
  assertNotClaimedDone(r, 'portionPct true');
});

test('★ portionPct: [50] · [[25]] 가 그대로 비율이 되던 것', async () => {
  for (const v of [[50], [[25]], ['50']]) {
    const r = await post({ slPrice: 49000, portionPct: v });
    const label = `portionPct ${JSON.stringify(v)}`;
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'portion_unreadable', label);
    assertNothingSent(r, label);
  }
});

test("portionPct 'abc' · [] · false 도 못 읽은 것으로 막힌다", async () => {
  for (const v of ['abc', [], false, {}]) {
    const r = await post({ slPrice: 49000, portionPct: v });
    assert.equal(r.json.error, 'portion_unreadable', JSON.stringify(v));
  }
});

test('읽을 수 있는데 범위를 벗어난 비율은 기존 관문이 막는다', async () => {
  for (const v of [0, -10, 101, 1000]) {
    const r = await post({ slPrice: 49000, portionPct: v });
    assert.equal(r.status, 400, `portionPct ${v}`);
    assert.equal(r.json.error, 'invalid_portion', `portionPct ${v}: ${JSON.stringify(r.json)}`);
    assertNothingSent(r, `portionPct ${v}`);
  }
});

test("portionPct '' 는 전량이다 — 기존 동작을 바꾸지 않는다", async () => {
  const r = await post({ slPrice: 49000, portionPct: '' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.portionQty, null);
});

// ── 트레일링 ────────────────────────────────────────────

test('★ trailing.callbackRate: true 가 콜백 1% 가 되던 것', async () => {
  const r = await post({ trailing: { callbackRate: true } });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.error, 'callback_unreadable');
  assertNothingSent(r, 'callbackRate true');
  assertNotClaimedDone(r, 'callbackRate true');
});

test('★ trailing.callbackRate: [3] 가 3% 가 되던 것', async () => {
  const r = await post({ trailing: { callbackRate: [3] } });
  assert.equal(r.json.error, 'callback_unreadable');
  assertNothingSent(r, 'callbackRate [3]');
});

test("callbackRate 'abc' · [] 도 못 읽은 것으로 막힌다", async () => {
  for (const v of ['abc', [], {}, false]) {
    const r = await post({ trailing: { callbackRate: v } });
    assert.equal(r.json.error, 'callback_unreadable', JSON.stringify(v));
  }
});

test('읽을 수 있는데 범위를 벗어난 콜백은 기존 관문이 막는다', async () => {
  for (const v of [0, 0.01, 50]) {
    const r = await post({ trailing: { callbackRate: v } });
    assert.equal(r.status, 400, `cb ${v}`);
    assert.equal(r.json.error, 'plan_rejected', `cb ${v}: ${JSON.stringify(r.json)}`);
  }
});

test('★ activationPrice 를 못 읽으면 지어낸 가격으로 추적을 시작하지 않는다', async () => {
  for (const v of [true, [51000], 'abc', {}]) {
    const r = await post({ trailing: { callbackRate: 2, activationPrice: v } });
    const label = `activationPrice ${JSON.stringify(v)}`;
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.error, 'activation_unreadable', label);
    assertNothingSent(r, label);
  }
});

test("activationPrice 미전달·'' 는 null 이다 — 기존 동작", async () => {
  for (const extra of [{}, { activationPrice: '' }, { activationPrice: null }]) {
    const r = await post({ trailing: { callbackRate: 2, ...extra } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.seen.trail[0].activationPrice, null);
  }
});

// ── 기존 방향·청산가 관문은 그대로 ──────────────────────

test('방향이 거꾸로인 손절·익절은 기존 관문이 그대로 막는다', async () => {
  const up = await post({ slPrice: 51000 });
  assert.equal(up.json.error, 'plan_rejected');
  assert.match(up.json.message, /위입니다/);
  const dn = await post({ tpPrice: 49000 });
  assert.equal(dn.json.error, 'plan_rejected');
  assert.match(dn.json.message, /아래입니다/);
});

test('청산가 너머 손절은 기존 관문이 그대로 막는다', async () => {
  const r = await post({ slPrice: 39000 });
  assert.equal(r.json.error, 'plan_rejected');
  assert.match(r.json.message, /청산/);
  assertNothingSent(r, 'sl beyond liq');
});

test('TP·SL·트레일링 모두 없으면 기존 관문이 막는다', async () => {
  const r = await post({});
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'no_tp_sl');
  assertNothingSent(r, 'no_tp_sl');
});

// ── 정본을 쓰는지 ───────────────────────────────────────

test('이 라우트는 수 읽기 정본을 쓰고, 본문을 Number() 로 직접 읽지 않는다', () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  assert.match(src, /positionAmountOrNull/);
  const raw = src.match(/Number\((?:body[?.]|tpPrice|slPrice|trailing\.)/g) || [];
  assert.deepEqual(raw, [], `본문을 Number() 로 읽는 자리가 남았다: ${raw.join(', ')}`);
});

test('성공 판정이 "요청했는데 보내지 않은 것"도 센다 — 갈래가 둘이라 값으로 센다', () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  for (const anchor of ['slMissing', 'tpMissing', 'trailMissing']) {
    assert.ok(src.includes(anchor), `${anchor} 가 없다`);
  }
  assert.match(src, /const ok = [^;]*!slMissing/s);
});
