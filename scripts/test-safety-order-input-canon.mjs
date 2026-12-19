// scripts/test-safety-order-input-canon.mjs
//
// **못 읽은 배율 하나가 안전 관문 세 개를 동시에 껐다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `/api/safety` 의 `action=validate-order` 는 본문을
// `parseFloat(body.leverage || '1')` 로 읽었다. `parseFloat(true)` 는
// **NaN** 이고, `validatePreOrder` 의 검사는 모두 `if (값 > 한도)` 모양이라
// NaN 이면 비교가 전부 false 가 되어 통과(`else`) 쪽으로 간다.
//
// 이 라우트를 실제로 돌려 잰 값 (maxLeverage 10 · maxPositionSizeKRW 500만):
//
//   leverage: true  → allowed=true
//                     "레버리지 NaNx"   pass
//                     "포지션 크기 OK"  pass
//                     "손절 조건 OK"    pass
//
// 마지막 줄이 가장 비싸다. 손절가를 요구하는 관문이 `leverage >= 5` 로
// 판단하므로 **배율을 못 읽으면 손절 없는 고배율 주문이 "손절 조건 OK"로
// 통과한다.** 감사 로그에도 NaN 은 `null` 로 적혀 「안 보냈다」와
// 구분되지 않았다.
//
// 배열도 수가 됐다. `parseFloat([50])` 은 `parseFloat("50")` 이라 50 이고
// `parseFloat("50abc")` 도 50 이다. `stopLoss: [9000000]` 은 실제 손절가가
// 되어 배율 7x 에서 「손절가 필수」 관문을 그냥 지났다.
//
// 여기서 보는 것은 **경계**다 — 라우트가 관문에 무엇을 넘기는가.
// 한도·정책 판단 자체는 `validatePreOrder` 한 곳에 그대로 있고 이 수정은
// 그것을 건드리지 않는다. 보내지 않은 칸(falsy)의 기존 기본값과 읽히는
// 값(음수·분수 포함)도 그대로 둔다 — 유효한 주문을 더 막지 않는다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/safety/route.ts';

function loadRoute() {
  const cache = new Map();
  // `@/lib/safety` 처럼 폴더를 가리키면 그 안의 index.ts 를 쓴다.
  const pick = base => (existsSync(base + '.ts') ? base + '.ts' : base + '/index.ts');
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name.startsWith('@/')) return load(pick(resolve(ROOT, 'src', name.slice(2))));
      if (name.startsWith('.')) return load(pick(resolve(dirname(file), name)));
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return {
    route:  load(resolve(ROOT, ROUTE)),
    // 라우트가 쓰는 것과 **같은 모듈 인스턴스**여야 기록을 읽을 수 있다.
    safety: load(resolve(ROOT, 'src/lib/safety/index.ts')),
  };
}

const { route: { POST, GET }, safety } = loadRoute();

let seq = 0;
const newUser = () => `t${process.pid}_${seq++}`;
const call = async (body, uid) => {
  const res = await POST({
    headers: { get: k => (k === 'x-user-id' ? (uid ?? null) : null) },
    json: async () => body,
  });
  return { status: res.status, json: await res.json() };
};

async function validate(extra, uid) {
  return call({
    action: 'validate-order', exchange: 'binance', symbol: 'BTCUSDT',
    side: 'buy', mode: 'real', ...extra,
  }, uid);
}
const record = (extra, uid) =>
  call({ action: 'record-result', symbol: 'BTCUSDT', ...extra }, uid);
const check = (json, code) => (json.checks || []).find(c => c.code === code);

// 한도는 DEFAULT_RISK_LIMITS: maxLeverage 10 · maxPositionSizeKRW 5,000,000.
const OK = { leverage: 3, quantity: 0.1, price: 10_000_000 };

// ── 대조군: 수정이 유효한 주문의 판정을 바꾸지 않는다 ──────────────

test('대조군 — 정상 값은 그대로 통과한다', async () => {
  const { status, json } = await validate(OK);
  assert.equal(status, 200);
  assert.equal(json.allowed, true);
  assert.equal(check(json, 'LEVERAGE_EXCEEDED').message, '레버리지 3x');
  assert.equal(check(json, 'POSITION_SIZE').pass, true);
});

test('대조군 — 한도를 넘는 배율은 그대로 막힌다', async () => {
  const { json } = await validate({ ...OK, leverage: 50 });
  assert.equal(json.allowed, false);
  assert.equal(check(json, 'LEVERAGE_EXCEEDED').pass, false);
  assert.match(check(json, 'LEVERAGE_EXCEEDED').message, /50x > 최대 10x/);
});

test('대조군 — 한도를 넘는 포지션 크기는 그대로 막힌다', async () => {
  const { json } = await validate({ ...OK, quantity: 1 });
  assert.equal(json.allowed, false);
  assert.equal(check(json, 'POSITION_SIZE').pass, false);
  assert.match(check(json, 'POSITION_SIZE').message, /₩10,000,000/);
});

test('대조군 — 배율 5x 이상 손절 없음은 그대로 막힌다', async () => {
  const { json } = await validate({ ...OK, leverage: 7 });
  assert.equal(json.allowed, false);
  assert.equal(check(json, 'NO_STOP_LOSS').pass, false);
});

// ── 결함: 못 읽은 배율이 관문 세 개를 껐다 ─────────────────────────

test('★ leverage: true 가 배율·크기·손절필수 세 관문을 동시에 끄던 것', async () => {
  const { status, json } = await validate({ ...OK, leverage: true });
  assert.equal(status, 400, JSON.stringify(json));
  assert.equal(json.error, 'leverage_unreadable');
  assert.match(json.message, /배율/);
  assert.equal(json.allowed, undefined, '거절한 요청에 판정을 적지 않는다');
  assert.equal(json.checks, undefined);
});

test('★ 수가 아닌 배율 전부 — NaN 을 관문에 넘기지 않는다', async () => {
  for (const v of [true, {}, 'abc', [], 'NaN', 'Infinity', '1,0']) {
    const { status, json } = await validate({ ...OK, leverage: v });
    const label = `leverage: ${JSON.stringify(v)}`;
    if (v === '' || v === false) continue;
    assert.equal(status, 400, `${label}: ${JSON.stringify(json)}`);
    assert.equal(json.error, 'leverage_unreadable', label);
  }
});

test('★ 배열·꼬리글자가 실제 배율이 되던 것 (parseFloat([50]) === 50)', async () => {
  for (const v of [[50], [[50]], ['50'], '50abc', '50 x']) {
    const { status, json } = await validate({ ...OK, leverage: v });
    assert.equal(status, 400, `leverage: ${JSON.stringify(v)} → ${JSON.stringify(json)}`);
    assert.equal(json.error, 'leverage_unreadable');
  }
});

test('★ 못 읽은 수량·가격이 "포지션 크기 OK"가 되던 것', async () => {
  for (const [key, v] of [['quantity', true], ['quantity', 'abc'], ['quantity', {}],
                          ['quantity', [1]], ['price', true], ['price', 'abc'],
                          ['price', {}], ['price', [10_000_000]]]) {
    const { status, json } = await validate({ ...OK, [key]: v });
    const label = `${key}: ${JSON.stringify(v)}`;
    assert.equal(status, 400, `${label} → ${JSON.stringify(json)}`);
    assert.equal(json.error, `${key}_unreadable`, label);
  }
});

test('★ stopLoss: [9000000] 이 「손절가 필수」 관문을 지나던 것', async () => {
  for (const v of [[9_000_000], true, 'abc', {}, '9000000원']) {
    const { status, json } = await validate({ ...OK, leverage: 7, stopLoss: v });
    assert.equal(status, 400, `stopLoss: ${JSON.stringify(v)} → ${JSON.stringify(json)}`);
    assert.equal(json.error, 'stopLoss_unreadable');
  }
});

test('★ 못 읽은 익절가도 같은 경계를 쓴다', async () => {
  for (const v of [[12_000_000], true, 'abc', {}]) {
    const { status, json } = await validate({ ...OK, takeProfit: v });
    assert.equal(status, 400, `takeProfit: ${JSON.stringify(v)}`);
    assert.equal(json.error, 'takeProfit_unreadable');
  }
});

// ── 거짓 차단 0: 보내지 않은 칸과 읽히는 값은 그대로다 ─────────────

test('보내지 않은 칸(falsy)의 기존 기본값을 바꾸지 않는다', async () => {
  for (const v of [null, undefined, '', 0, false]) {
    const { status, json } = await validate({ ...OK, leverage: v });
    const label = `leverage: ${String(v)}`;
    assert.equal(status, 200, `${label} → ${JSON.stringify(json)}`);
    assert.equal(check(json, 'LEVERAGE_EXCEEDED').message, '레버리지 1x', label);
  }
});

test('수량·가격을 안 보내면 기존처럼 0 으로 검사한다', async () => {
  const { status, json } = await validate({ leverage: 3 });
  assert.equal(status, 200);
  assert.equal(check(json, 'POSITION_SIZE').pass, true);
  assert.equal(json.allowed, true);
});

test('읽히는 값은 음수·분수·지수도 그대로 관문에 넘긴다', async () => {
  const cases = [
    [-5,      '레버리지 -5x'],
    [0.5,     '레버리지 0.5x'],
    ['3',     '레버리지 3x'],
    ['3.0',   '레버리지 3x'],
    ['.5',    '레버리지 0.5x'],
    ['1e1',   '레버리지 10x'],
    [' 3 ',   '레버리지 3x'],
  ];
  for (const [v, message] of cases) {
    const { status, json } = await validate({ ...OK, leverage: v });
    const label = `leverage: ${JSON.stringify(v)}`;
    assert.equal(status, 200, `${label} → ${JSON.stringify(json)}`);
    assert.equal(check(json, 'LEVERAGE_EXCEEDED').message, message, label);
  }
});

test('읽히는 손절가는 그대로 「손절가 필수」 관문을 만족시킨다', async () => {
  const { status, json } = await validate({ ...OK, leverage: 7, stopLoss: 9_000_000 });
  assert.equal(status, 200);
  assert.equal(check(json, 'NO_STOP_LOSS').pass, true);
});

// ── 한도·정책은 이 자리에서 바꾸지 않는다 ───────────────────────────

test('한도 판단은 validatePreOrder 한 곳에 그대로 둔다', async () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  // 주석에는 **예전 코드와 한도 수치가 인용돼 있다.** 보는 것은 실제로
  // 도는 줄이므로 주석 줄을 먼저 떼고 센다 — 주석을 매치하는 앵커는
  // 고쳐도 영원히 빨갛고, 그러면 앵커를 지우고 싶어진다.
  const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.ok(code.includes('positionAmountOrNull'), '수 읽기 정본을 쓴다');
  const left = code.match(/parseFloat\(/g) || [];
  assert.deepEqual(left, [], `본문을 parseFloat 로 읽는 자리가 남았다: ${left.length}곳`);
  // 한도 상수를 이 라우트가 따로 들고 있지 않다 — 판단은 한 곳에 둔다.
  assert.ok(!/maxLeverage\s*[:=]/.test(code), '라우트가 한도를 따로 정하지 않는다');
  assert.ok(!/maxPositionSize/.test(code), '라우트가 한도를 따로 정하지 않는다');
});

test('거절 응답에 캐시를 남기지 않는다', async () => {
  const body = { action: 'validate-order', ...OK, leverage: true };
  const res = await POST({ headers: { get: () => null }, json: async () => body });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

// ── 같은 파일의 두 번째 자리: 손실 금액 ─────────────────────────────
//
// `record-result` 는 `lossAmount > 0` 뒤에 `parseFloat(lossAmount)` 를 썼다.
// `true > 0` 은 `1 > 0` 이라 **통과하고** `parseFloat(true)` 는 NaN 이므로
// 일일 손실 합계가 NaN 이 됐다. 한 번 NaN 이 되면 한도 관문이 영구히
// 통과한다 — 아래 마지막 시험이 그 전이를 직접 재는 자리다.

test('대조군 — 정상 손실 금액은 그대로 일일 손실에 더한다', async () => {
  const uid = newUser();
  const { status, json } = await record({ isWin: false, lossAmount: 50_000 }, uid);
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(safety.getDailyLoss(uid), 50_000);
});

test('대조군 — 글자로 온 손실 금액도 그대로 더한다', async () => {
  const uid = newUser();
  await record({ isWin: false, lossAmount: '50000' }, uid);
  assert.equal(safety.getDailyLoss(uid), 50_000);
});

test('★ lossAmount: true 가 일일 손실을 NaN 으로 만들던 것', async () => {
  const uid = newUser();
  const { status, json } = await record({ isWin: false, lossAmount: true }, uid);
  assert.equal(status, 400, JSON.stringify(json));
  assert.equal(json.error, 'loss_amount_unreadable');
  assert.equal(safety.getDailyLoss(uid), 0, 'NaN 을 적지 않는다');
  assert.ok(!Number.isNaN(safety.getDailyLoss(uid)));
  assert.equal(safety.getConsecutiveLoss(uid), 0, '거절한 회차는 승패도 적지 않는다');
});

test('★ 배열이 실제 손실 금액이 되던 것 (parseFloat([50000]) === 50000)', async () => {
  for (const v of [[50_000], [[50_000]], ['50000'], {}, 'abc', '50000원']) {
    const uid = newUser();
    const { status, json } = await record({ isWin: false, lossAmount: v }, uid);
    const label = `lossAmount: ${JSON.stringify(v)}`;
    assert.equal(status, 400, `${label} → ${JSON.stringify(json)}`);
    assert.equal(json.error, 'loss_amount_unreadable', label);
    assert.equal(safety.getDailyLoss(uid), 0, label);
  }
});

test('★ NaN 이 된 일일 손실이 한도 관문을 영구히 끄던 것', async () => {
  // 한도는 maxDailyLossKRW 500,000.
  const hit = newUser();
  await record({ isWin: false, lossAmount: 600_000 }, hit);
  const over = await validate({ leverage: 3, quantity: 0.1, price: 10_000_000 }, hit);
  assert.equal(over.json.allowed, false, '정상 60만원 손실은 한도를 넘어 막힌다');
  assert.equal(check(over.json, 'DAILY_LOSS_EXCEEDED').pass, false);
  assert.match(check(over.json, 'DAILY_LOSS_EXCEEDED').message, /₩600,000/);

  const bad = newUser();
  await record({ isWin: false, lossAmount: true }, bad);
  const after = await validate({ leverage: 3, quantity: 0.1, price: 10_000_000 }, bad);
  const c = check(after.json, 'DAILY_LOSS_EXCEEDED');
  assert.ok(!/NaN/.test(c.message), `한도 관문에 NaN 을 적었다: "${c.message}"`);
  assert.equal(c.message, '일일 손실 한도 내 (0%)');
});

test('쓰지 않는 칸으로 막지 않는다 — 이긴 회차의 손실 금액', async () => {
  for (const v of [true, [50_000], 'abc', {}, '50000원']) {
    const uid = newUser();
    const { status, json } = await record({ isWin: true, lossAmount: v }, uid);
    const label = `isWin: true · lossAmount: ${JSON.stringify(v)}`;
    assert.equal(status, 200, `${label} → ${JSON.stringify(json)}`);
    assert.equal(json.ok, true, label);
    assert.equal(safety.getConsecutiveLoss(uid), 0, label);
    assert.equal(safety.getDailyLoss(uid), 0, label);
  }
});

test('손실 금액을 안 보내면 기존처럼 승패만 적는다', async () => {
  const uid = newUser();
  const { status } = await record({ isWin: false }, uid);
  assert.equal(status, 200);
  assert.equal(safety.getDailyLoss(uid), 0);
  assert.equal(safety.getConsecutiveLoss(uid), 1);
});

test('이 라우트의 네 자리가 같은 정본 하나를 쓴다', async () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  // POST 의 수 읽기 두 자리 + GET `?action=audit` 의 개수 한 자리
  // + POST `action=set-cooldown` 의 쿨다운 분 한 자리 = 4.
  // **수가 늘어난 것은 관문이 늘어난 것이다.** 줄면 그 자리가 정본을 떠난 것이고,
  // 그때는 이 수를 내리지 말고 떠난 자리를 되돌린다.
  assert.equal((code.match(/positionAmountOrNull\(/g) || []).length, 4);
  assert.ok(code.includes('const usesLoss = !isWin;'), '손실 금액을 소비 분기에 묶는다');
});

// 승패 분기도 입력 계약이다. 실제 safety 모듈의 격리 메모리만 사용한다.
// 문자열 "false"를 승리로 접어 연속 손실 잠금을 해제하지 않아야 한다.
for (const isWin of ['false', 'true', 0, 1, null, undefined, [], [false], {}, '', 'loss', 'win']) {
  test(`승패 ${JSON.stringify(isWin)} — 판정 불명·재시도가 손실 기록을 바꾸지 않는다`, async () => {
    const uid = newUser();
    for (let i = 0; i < 3; i++) await record({ isWin: false, lossAmount: 50_000 }, uid);
    const before = await validate(OK, uid);
    assert.equal(check(before.json, 'CONSECUTIVE_LOSS').pass, false);
    const auditBefore = safety.getAuditLog(uid).length;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await record({ isWin, lossAmount: 600_000 }, uid);
      const state = { daily: safety.getDailyLoss(uid), streak: safety.getConsecutiveLoss(uid),
        audits: safety.getAuditLog(uid).length };
      assert.equal(result.status, 400, JSON.stringify({ result, state }));
      assert.equal(result.json.error, 'is_win_unreadable');
      assert.equal(state.daily, 150_000);
      assert.equal(state.streak, 3);
      assert.equal(state.audits, auditBefore, '거절한 결과를 성공 감사 기록으로 남기지 않는다');
    }
    const after = await validate(OK, uid);
    assert.equal(check(after.json, 'CONSECUTIVE_LOSS').pass, false);
    assert.equal(after.json.allowed, false);
  });
}

test('실제 boolean 승리는 기존처럼 연속 손실만 초기화한다', async () => {
  const uid = newUser();
  for (let i = 0; i < 3; i++) await record({ isWin: false, lossAmount: 50_000 }, uid);
  const result = await record({ isWin: true, lossAmount: 'unused' }, uid);
  assert.equal(result.status, 200);
  assert.equal(safety.getConsecutiveLoss(uid), 0);
  assert.equal(safety.getDailyLoss(uid), 150_000);
  const after = await validate(OK, uid);
  assert.equal(check(after.json, 'CONSECUTIVE_LOSS').pass, true);
});

test('실제 boolean 손실은 기존처럼 손실 금액과 연속 횟수를 더한다', async () => {
  const uid = newUser();
  for (let i = 0; i < 2; i++) await record({ isWin: false, lossAmount: 50_000 }, uid);
  const result = await record({ isWin: false, lossAmount: 50_000 }, uid);
  assert.equal(result.status, 200);
  assert.equal(safety.getConsecutiveLoss(uid), 3);
  assert.equal(safety.getDailyLoss(uid), 150_000);
  const after = await validate(OK, uid);
  assert.equal(check(after.json, 'CONSECUTIVE_LOSS').pass, false);
});

// ─────────────────────────────────────────────────────────────
// GET ?action=audit — 개수를 못 읽으면 「0건」으로 적지 않는다
//
// `Math.min(100, parseInt('abc'))` 는 **NaN** 이고, `getAuditLog` 의
// `filtered.slice(0, NaN)` 은 **빈 배열**이다. 기준 SHA ee08802a 의 라우트와
// `getAuditLog` 를 그대로 불러 잰 값 (저장된 감사 사건 3건):
//
//     ?limit=20    -> limit 20   count 3
//     ?limit=abc   -> limit NaN  count 0   ← 사건이 있는데 「0건」
//     ?limit=true  -> 같다
//     ?limit=-5    -> limit -5   count 0   ← 같다
//     ?limit=0x10  -> limit 16   (16진수를 읽는다)
//     ?limit=1e1   -> limit 1    ('e' 앞에서 끊는다 — 10 이 아니다)
//
// 감사 로그의 「0건」은 **「사건이 없었다」로 읽힌다.** 안전 판단의 기록이
// 비어 보이는 것은 통과가 아니다.
const auditGet = async (qs, uid) => {
  const res = await GET({
    url: `https://x.test/api/safety?action=audit${qs ? '&' + qs : ''}`,
    headers: { get: k => (k === 'x-user-id' ? (uid ?? null) : null) },
  });
  return { status: res.status, json: await res.json() };
};

/** 이 시험 전용 사용자에게 감사 사건 n건을 실제로 적는다. */
function seedAudit(uid, n) {
  for (let i = 0; i < n; i++) {
    safety.logAudit({
      userId: uid, action: 'ORDER_BLOCKED', resource: `BTCUSDT#${i}`,
      detail: { i }, result: 'blocked',
    });
  }
}

test('audit GET: 개수를 못 읽으면 400 이고 「0건」을 적지 않는다', async () => {
  const uid = newUser();
  seedAudit(uid, 3);
  for (const raw of ['abc', 'true', '0x10', '20개', '0b11']) {
    const { status, json } = await auditGet(`limit=${encodeURIComponent(raw)}`, uid);
    assert.equal(status, 400, `limit=${raw}`);
    assert.equal(json.error, 'limit_unreadable', `limit=${raw}`);
    // 「0건」이 실려 나가지 않는다
    assert.equal(json.count, undefined, `limit=${raw}`);
    assert.equal(json.events, undefined, `limit=${raw}`);
    assert.match(json.message, /감사 로그를 읽지 않았습니다/);
  }
});

test('audit GET: 범위를 벗어난 개수도 400 이다', async () => {
  const uid = newUser();
  seedAudit(uid, 3);
  for (const raw of ['0', '-5', '101', '2.5', '1000']) {
    const { status, json } = await auditGet(`limit=${encodeURIComponent(raw)}`, uid);
    assert.equal(status, 400, `limit=${raw}`);
    assert.equal(json.error, 'limit_out_of_range', `limit=${raw}`);
    assert.equal(json.count, undefined, `limit=${raw}`);
  }
});

test('audit GET: 화면이 보내는 값과 안 적은 값은 그대로 돈다 (대조군)', async () => {
  const uid = newUser();
  seedAudit(uid, 3);
  // SafetyDashboard 는 `?action=audit&limit=20` 을 보낸다.
  const twenty = await auditGet('limit=20', uid);
  assert.equal(twenty.status, 200);
  assert.equal(twenty.json.count, 3);
  assert.equal(twenty.json.events.length, 3);
  // 안 적으면 기본 50 으로 돈다 — 못 읽은 것이 아니다
  for (const qs of ['', 'limit=', 'limit=%20']) {
    const r = await auditGet(qs, uid);
    assert.equal(r.status, 200, `qs=${qs}`);
    assert.equal(r.json.count, 3, `qs=${qs}`);
  }
  // 공백만 다른 값은 그 수로 읽는다
  const padded = await auditGet('limit=%202%20', uid);
  assert.equal(padded.status, 200);
  assert.equal(padded.json.count, 2);
  // '1e1' 은 정본이 **10 으로** 읽는다. 옛 `parseInt('1e1')` 은 'e' 앞에서
  // 끊어 **1** 이었고, 그래서 10건을 요청한 화면이 1건만 받았다.
  const exp = await auditGet('limit=1e1', uid);
  assert.equal(exp.status, 200);
  assert.equal(exp.json.count, 3);
});

test('audit GET: 사건이 정말 없으면 0건이 맞다 (0 을 모두 막지는 않는다)', async () => {
  const uid = newUser();          // 아무것도 적지 않은 사용자
  const { status, json } = await auditGet('limit=20', uid);
  assert.equal(status, 200);
  assert.equal(json.count, 0);
  assert.deepEqual(json.events, []);
});

test('★ audit 관문의 조건이 살아 있다 (본문만 앵커로 잡으면 if(false) 로 죽는다)', () => {
  const code = readFileSync(resolve(ROOT, ROUTE), 'utf8')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.match(code, /const n = positionAmountOrNull\(rawLimit\);/);
  assert.match(code, /if \(n == null \|\| !Number\.isInteger\(n\) \|\| n < 1 \|\| n > 100\) \{/);
  assert.match(code, /if \(rawLimit != null && rawLimit\.trim\(\) !== ''\) \{/);
  // 옛 읽기가 돌아오지 않는다
  assert.doesNotMatch(code, /parseInt\(searchParams\.get\('limit'\)/);
});
