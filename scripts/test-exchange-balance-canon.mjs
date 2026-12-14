// scripts/test-exchange-balance-canon.mjs
//
// **잔고가 있는 계좌가 화면에 「사용 가능 0」으로, 또는 아예 안 보이게
// 떴다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 거래소를 부르지 않는다 — `fetch` 를 가로채 응답을 만든다. 실주문 0.
//
// 이 저장소가 이름 붙인 고장 둘 중 두 번째("경로가 둘인데 한쪽만 고침")가
// Bybit 어댑터 **한 파일 안에서** 그대로 나왔다. 같은 응답을
// `testBybit` 은 「사용 가능 1200」으로, `getBalancesBybit` 은
// 「사용 가능 0」으로 적었다.
//
// 그리고 거르는 식이 `parseFloat(a)+parseFloat(b) > 0` 이라, 한 칸만
// 수가 아니어도 합이 NaN 이 되어 비교가 거짓이 됐다 — **보유 중인
// 자산이 목록에서 통째로 사라졌다.**
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');

/** 어댑터를 그 자리에서 컴파일해 돌린다. */
function load(file, cache = new Map()) {
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} };
  cache.set(file, module);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const local = name => {
    if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts', cache);
    if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts', cache);
    return require(name);
  };
  new Function('require', 'module', 'exports', js)(local, module, module.exports);
  return module.exports;
}

const adapter = (name) => load(resolve(ROOT, `src/lib/exchanges/${name}.ts`));
const types = () => load(resolve(ROOT, 'src/lib/exchanges/types.ts'));

/** 거래소 대신 이 응답을 돌려준다. 바깥으로 나가는 요청은 없다. */
async function withResponse(payload, fn) {
  const saved = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called++;
    return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
  };
  try { return { rows: await fn(), called }; }
  finally { globalThis.fetch = saved; }
}

const bybitBody = (coin) => ({ retCode: 0, result: { list: [{ coin }] } });
const okxBody = (details) => ({ code: '0', data: [{ details }] });

// ── Bybit ─────────────────────────────────────────────────────

test('Bybit: 같은 응답을 연결 시험과 잔고 조회가 같게 읽는다', async () => {
  const b = adapter('bybit');
  const row = { coin: 'USDT', equity: '1234.5', availableToWithdraw: '', availableToBorrow: '1200', locked: '34.5' };
  const got = await withResponse(bybitBody([row]), () => b.getBalancesBybit('k', 's'));
  const tested = await withResponse(bybitBody([row]), async () => (await b.testBybit('k', 's')).balances);
  assert.equal(got.rows.length, 1);
  assert.equal(tested.rows.length, 1);
  assert.deepEqual(
    { free: got.rows[0].free, locked: got.rows[0].locked, total: got.rows[0].total },
    { free: tested.rows[0].free, locked: tested.rows[0].locked, total: tested.rows[0].total },
    '같은 칸을 두 함수가 다르게 읽는다',
  );
  // 빈 문자열은 "0"이 아니다 — 다음 칸으로 넘어간다.
  assert.equal(got.rows[0].free, 1200);
});

test('Bybit: equity 가 없어도 줄이 사라지지 않는다', async () => {
  const b = adapter('bybit');
  const { rows } = await withResponse(
    bybitBody([{ coin: 'BTC', availableToWithdraw: '0.5', locked: '0' }]),
    () => b.getBalancesBybit('k', 's'));
  assert.equal(rows.length, 1, '보유 중인 자산이 목록에서 사라졌다');
  assert.equal(rows[0].free, 0.5);
  assert.equal(rows[0].total, 0.5, '합계를 읽을 수 있는데 모른다고 적었다');
});

test('Bybit: 못 읽은 칸을 0 으로 적지 않는다', async () => {
  const b = adapter('bybit');
  const { rows } = await withResponse(
    bybitBody([{ coin: 'ETH', equity: '2', availableToWithdraw: 'N/A', locked: '' }]),
    () => b.getBalancesBybit('k', 's'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].free, null);
  assert.equal(rows[0].locked, null);
  assert.equal(rows[0].total, 2);
});

test('Bybit: 확인된 0 은 목록에서 뺀다', async () => {
  const b = adapter('bybit');
  const { rows } = await withResponse(
    bybitBody([{ coin: 'XRP', equity: '0', availableToWithdraw: '0', locked: '0' },
               { coin: 'USDT', equity: '10', availableToWithdraw: '10', locked: '0' }]),
    () => b.getBalancesBybit('k', 's'));
  assert.deepEqual(rows.map(r => r.currency), ['USDT']);
});

// ── OKX ───────────────────────────────────────────────────────

test('OKX: availBal 이 없으면 「사용 가능 0」이 아니라 모르는 것이다', async () => {
  const o = adapter('okx');
  const { rows } = await withResponse(
    okxBody([{ ccy: 'USDT', eq: '500', frozenBal: '10' }]),
    () => o.getBalancesOKX('k', 's', 'p'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].free, null);
  assert.equal(rows[0].locked, 10);
  assert.equal(rows[0].total, 500);
});

test('OKX: 연결 시험과 잔고 조회가 같게 읽는다', async () => {
  const o = adapter('okx');
  const row = { ccy: 'BTC', eq: '0.25', availBal: '', frozenBal: '0' };
  const a = await withResponse(okxBody([row]), () => o.getBalancesOKX('k', 's', 'p'));
  const b = await withResponse(okxBody([row]), async () => (await o.testOKX('k', 's', 'p')).balances);
  assert.deepEqual(a.rows, b.rows);
  assert.equal(a.rows[0].free, null);
});

// ── Upbit ─────────────────────────────────────────────────────

test('Upbit: 한 칸을 못 읽었다고 줄이 통째로 사라지지 않는다', async () => {
  const u = adapter('upbit');
  const { rows } = await withResponse([
    { currency: 'KRW', balance: 'abc', locked: '1000', avg_buy_price: '0' },
    { currency: 'BTC', balance: '0.5', locked: 'xyz', avg_buy_price: '90000000' },
  ], () => u.getBalancesUpbit('k', 's'));
  assert.deepEqual(rows.map(r => r.currency), ['KRW', 'BTC'], '보유 자산이 목록에서 사라졌다');
  assert.equal(rows[0].free, null);
  assert.equal(rows[0].locked, 1000);
  assert.equal(rows[0].total, null, '한쪽을 못 읽었는데 합계를 적었다');
  assert.equal(rows[1].free, 0.5);
  assert.equal(rows[1].locked, null);
  assert.equal(rows[1].total, null);
});

test('Upbit: 평가액은 양쪽을 다 읽었을 때만 적는다', async () => {
  const u = adapter('upbit');
  const { rows } = await withResponse([
    { currency: 'BTC', balance: '0.5', locked: '0', avg_buy_price: '100000000' },
    { currency: 'ETH', balance: '2', locked: '0', avg_buy_price: '' },
    { currency: 'XRP', balance: '3', locked: 'nope', avg_buy_price: '700' },
  ], () => u.getBalancesUpbit('k', 's'));
  assert.equal(rows[0].valueKRW, 50000000);
  assert.equal(rows[1].valueKRW, undefined, '매수평균가를 못 읽었는데 평가액을 적었다');
  assert.equal(rows[2].valueKRW, undefined, '합계를 모르는데 평가액을 적었다');
});

test('Upbit: 읽은 칸이 0 이어도 못 읽은 칸이 있으면 빼지 않는다', async () => {
  const u = adapter('upbit');
  // 이 경계가 핵심이다: `(free ?? 0) + (locked ?? 0) > 0` 으로 거르면
  // 이 줄이 사라진다 — 잠긴 수량을 못 읽었을 뿐 잔고가 0 이라는 증거는 없다.
  const { rows } = await withResponse([
    { currency: 'ADA', balance: '0', locked: 'oops', avg_buy_price: '0' },
  ], () => u.getBalancesUpbit('k', 's'));
  assert.deepEqual(rows.map(r => r.currency), ['ADA'], '못 읽은 칸이 있는 줄을 「비었다」로 빼버렸다');
  assert.equal(rows[0].free, 0);
  assert.equal(rows[0].locked, null);
  assert.equal(rows[0].total, null);
});

test('Upbit: 확인된 0 은 목록에서 뺀다', async () => {
  const u = adapter('upbit');
  const { rows } = await withResponse([
    { currency: 'DOGE', balance: '0', locked: '0', avg_buy_price: '0' },
    { currency: 'KRW', balance: '5000', locked: '0', avg_buy_price: '0' },
  ], () => u.getBalancesUpbit('k', 's'));
  assert.deepEqual(rows.map(r => r.currency), ['KRW']);
});

// ── Bithumb ───────────────────────────────────────────────────

test('Bithumb: 가용 잔고를 합계로 적지 않는다', async () => {
  const bt = adapter('bithumb');
  const { rows } = await withResponse(
    { status: '0000', data: { available_krw: '1000000', in_use_krw: 'N/A' } },
    () => bt.getBalancesBithumb('k', 's'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].free, 1000000);
  assert.equal(rows[0].locked, null, '수가 아닌 칸을 「잠금 0」으로 적었다');
  assert.equal(rows[0].total, null, '잠긴 돈을 모르는데 가용 잔고를 합계로 적었다');
});

test('Bithumb: total_krw 를 읽을 수 있으면 그것을 쓴다', async () => {
  const bt = adapter('bithumb');
  const { rows } = await withResponse(
    { status: '0000', data: { available_krw: '900000', in_use_krw: '100000', total_krw: '1000000' } },
    () => bt.getBalancesBithumb('k', 's'));
  assert.equal(rows[0].total, 1000000);
  assert.equal(rows[0].locked, 100000);
});

test('Bithumb: 잔고 칸이 아예 없으면 줄을 만들지 않는다', async () => {
  const bt = adapter('bithumb');
  const { rows } = await withResponse({ status: '0000', data: {} },
    () => bt.getBalancesBithumb('k', 's'));
  assert.deepEqual(rows, []);
});

test('Bithumb: 연결 시험과 잔고 조회가 같게 읽는다', async () => {
  const bt = adapter('bithumb');
  const body = { status: '0000', data: { available_krw: '1000000', in_use_krw: 'N/A' } };
  const a = await withResponse(body, () => bt.getBalancesBithumb('k', 's'));
  const b = await withResponse(body, async () => (await bt.testBithumb('k', 's')).balances);
  assert.deepEqual(a.rows, b.rows);
});

// ── 정본 두 함수 ───────────────────────────────────────────────

test('합계는 양쪽을 다 읽었을 때만 나온다', () => {
  const { exchangeBalanceTotal } = types();
  assert.equal(exchangeBalanceTotal(1, 2), 3);
  assert.equal(exchangeBalanceTotal(0, 0), 0);
  assert.equal(exchangeBalanceTotal(null, 2), null);
  assert.equal(exchangeBalanceTotal(1, null), null);
  assert.equal(exchangeBalanceTotal(null, null), null);
});

test('못 읽은 칸이 있는 줄은 「비었다」가 아니다', () => {
  const { exchangeBalanceIsConfirmedEmpty } = types();
  assert.equal(exchangeBalanceIsConfirmedEmpty({ currency: 'A', free: 0, locked: 0, total: 0 }), true);
  assert.equal(exchangeBalanceIsConfirmedEmpty({ currency: 'A', free: null, locked: 0, total: 0 }), false);
  assert.equal(exchangeBalanceIsConfirmedEmpty({ currency: 'A', free: 0, locked: null, total: 0 }), false);
  assert.equal(exchangeBalanceIsConfirmedEmpty({ currency: 'A', free: 0, locked: 0, total: null }), false);
  assert.equal(exchangeBalanceIsConfirmedEmpty({ currency: 'A', free: 1, locked: 0, total: 1 }), false);
});

// ── 화면 ──────────────────────────────────────────────────────

test('화면은 못 읽은 수량에 숫자를 적지 않는다 (실제 식을 그대로 돌린다)', () => {
  const src = readFileSync(resolve(ROOT, 'src/components/ExchangeConnectPage.tsx'), 'utf8');
  const m = src.match(/\{b\.total == null \? '확인 불가' : ([^}]+?)\}<\/div>/);
  assert.ok(m, '수량 칸의 null 분기를 찾지 못했다');
  const expr = `b.total == null ? '확인 불가' : ${m[1]}`;
  const render = new Function('b', `return (${expr});`);
  assert.equal(render({ total: null }), '확인 불가');
  assert.equal(render({ total: 1234.5 }), '1235');
  assert.equal(render({ total: 12.5 }), '12.50');
  assert.equal(render({ total: 0.5 }), '0.500000');
  // 0 은 확인된 0 이므로 숫자로 적는다 — 「확인 불가」가 아니다.
  assert.equal(render({ total: 0 }), '0.000000');
});

test('화면은 못 읽은 잠금 수량에 숫자를 적지 않는다 (실제 식을 그대로 돌린다)', () => {
  const src = readFileSync(resolve(ROOT, 'src/components/ExchangeConnectPage.tsx'), 'utf8');
  // 분기 전체를 소스에서 꺼내 그대로 돌린다 — 분기가 죽어 있으면 여기서 걸린다.
  const m = src.match(/b\.locked == null\s*\?\s*<div[^>]*>([^<]+)<\/div>\s*:\s*(b\.locked > 0) &&/);
  assert.ok(m, '잠금 칸의 null 분기를 찾지 못했다');
  assert.match(m[1], /확인 불가/, 'null 일 때 「확인 불가」라고 적지 않는다');
  const shows = new Function('b', `return (b.locked == null ? 'UNKNOWN' : (${m[2]}) ? 'NUMBER' : 'HIDDEN');`);
  assert.equal(shows({ locked: null }), 'UNKNOWN');
  assert.equal(shows({ locked: 34.5 }), 'NUMBER');
  assert.equal(shows({ locked: 0 }), 'HIDDEN', '확인된 0 은 잠금줄을 띄우지 않는다');
});


test('finite positive balance parts with overflowing sum remain unknown', () => {
  assert.equal(types().exchangeBalanceTotal(1e308, 1e308), null);
});

test('finite negative balance parts with overflowing sum remain unknown', () => {
  assert.equal(types().exchangeBalanceTotal(-1e308, -1e308), null);
});

test('nonfinite balance parts cannot form a known total', () => {
  for (const invalid of [NaN, Infinity, -Infinity]) {
    assert.equal(types().exchangeBalanceTotal(invalid, 1), null);
    assert.equal(types().exchangeBalanceTotal(1, invalid), null);
  }
});

test('large representable balance totals and confirmed zero remain known', () => {
  const total = types().exchangeBalanceTotal;
  assert.equal(total(1e308, 0), 1e308);
  assert.equal(total(1e308, -1e308), 0);
  assert.equal(total(0, 0), 0);
  assert.equal(total(12.5, 2.5), 15);
});

test('Upbit keeps the asset row but does not price an overflowing fallback total', async () => {
  const { rows } = await withResponse([{ currency: 'BTC', balance: '1e308', locked: '1e308', avg_buy_price: '100' }], () => adapter('upbit').getBalancesUpbit('k', 's'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].free, 1e308);
  assert.equal(rows[0].locked, 1e308);
  assert.equal(rows[0].total, null);
  assert.equal(rows[0].valueKRW, undefined);
});

test('Bithumb does not invent a total when fallback addition overflows', async () => {
  const { rows } = await withResponse({ status: '0000', data: { available_krw: '1e308', in_use_krw: '1e308' } }, () => adapter('bithumb').getBalancesBithumb('k', 's'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total, null);
});

test('Bybit does not invent a total when fallback addition overflows', async () => {
  const { rows } = await withResponse(bybitBody([{ coin: 'BTC', availableToWithdraw: '1e308', locked: '1e308' }]), () => adapter('bybit').getBalancesBybit('k', 's'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total, null);
});

test('OKX does not invent a total when fallback addition overflows', async () => {
  const { rows } = await withResponse(okxBody([{ ccy: 'BTC', availBal: '1e308', frozenBal: '1e308' }]), () => adapter('okx').getBalancesOKX('k', 's', 'p'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total, null);
});
