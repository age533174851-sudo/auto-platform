// scripts/test-funding-next-time-canon.mjs
//
// **다음 펀딩 시각을 두 공급자가 서로 다르게 손으로 읽는다.**
//
// `FundingRate.nextFunding` 의 타입은 `Date | null` 이다 — `null` 이
// "모른다"는 뜻이다. 그런데 두 읽기 경로가 갈려 있다:
//
//   Binance (src/lib/funding/index.ts:61)
//     nextFunding: d.nextFundingTime ? new Date(d.nextFundingTime) : null
//   Bybit   (src/lib/funding/index.ts:83)
//     nextFunding: item.nextFundingTime ? new Date(parseInt(item.nextFundingTime)) : null
//
// 둘 다 **Invalid Date 객체**를 만들 수 있다. Invalid Date 는 `null` 이
// 아니라서 "모른다"로 읽히지 않고, 그대로 흘러가 `.toISOString()` 에서
// `RangeError` 를 던지거나 화면에 "Invalid Date" 로 적힌다.
//
// `parseInt` 쪽은 한 가지가 더 있다. 진법을 안 줘서
//   parseInt('1e9')  === 1       → 1970-01-01T00:00:00.001Z
//   parseInt('0x10') === 16      → 1970-01-01T00:00:00.016Z
// 가 된다. **멀쩡해 보이는 틀린 날짜**라 아무도 눈치채지 못한다.
//
// 저장소에는 이미 이 판단의 정본이 있다 — `src/lib/news/collect.ts` 의
// `toIso()`. 유닉스 초/밀리초를 자릿수로 가려내고, 수가 아니면 `null` 을
// 주고, 절대 던지지 않는다. 두 자리가 그것을 쓰지 않고 다시 짰을 뿐이다.
//
// 이 시험은 두 export 함수를 **실제로 불러** `fetch` 를 가로채고, 돌아온
// `nextFunding` 이 (a) 유효한 Date 이거나 (b) null 인지만 본다. Invalid
// Date 도, 1970 날짜도 아니어야 한다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');

/** TS 모듈을 컴파일해 실제로 불러온다 (상대 import 는 같은 방식으로 해결) */
const cache = new Map();
function loadTs(rel) {
  if (cache.has(rel)) return cache.get(rel);
  const file = resolve(ROOT, rel);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  cache.set(rel, mod.exports);
  const dir = file.replace(/\/[^/]+$/, '');
  const req = (spec) => {
    if (spec.startsWith('.')) {
      const p = resolve(dir, spec).replace(ROOT + '/', '');
      return loadTs(p.endsWith('.ts') ? p : p + '.ts');
    }
    return require(spec);
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    req, mod, mod.exports, file, dir,
  );
  cache.set(rel, mod.exports);
  return mod.exports;
}

const funding = loadTs('src/lib/funding/index.ts');

/** 한 번만 응답하는 fetch 스텁 */
async function withPayload(payload, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => payload });
  try { return await fn(); } finally { globalThis.fetch = prev; }
}

/** nextFunding 이 계약을 지키는가: 유효한 Date 이거나 null */
function assertContract(got, label) {
  if (got === null) return;                       // "모른다" — 허용
  assert.ok(got instanceof Date, `${label}: Date 도 null 도 아니다 (${got})`);
  assert.ok(
    !Number.isNaN(got.getTime()),
    `${label}: **Invalid Date** 가 그대로 나왔다 — null 이어야 한다`,
  );
  // 1970 근처는 유닉스 시각으로 읽지 못한 것이다 (진법·지수 표기 사고)
  assert.ok(
    got.getTime() > 946_684_800_000,              // 2000-01-01 이후
    `${label}: **1970년 날짜**가 나왔다 (${got.toISOString()}) — 못 읽은 것이다`,
  );
}

// ── Bybit: parseInt 진법 없음 ────────────────────────────────────
for (const [raw, why] of [
  ['1e9',  "parseInt('1e9') 는 1 이다"],
  ['0x10', "parseInt('0x10') 는 16 이다"],
  ['abc',  '수가 아니다'],
  ['  ',   '공백뿐이다'],
]) {
  test(`Bybit 다음 펀딩 시각 — ${raw.trim() || '(공백)'}: ${why}`, async () => {
    const got = await withPayload(
      { result: { list: [{ symbol: 'BTCUSDT', fundingRate: '0.0001', nextFundingTime: raw }] } },
      () => funding.fetchBybitFunding('BTC'),
    );
    assert.ok(got, '행 자체는 돌아와야 한다');
    assertContract(got.nextFunding, `Bybit nextFundingTime=${JSON.stringify(raw)}`);
  });
}

test('Bybit 다음 펀딩 시각 — 제대로 된 밀리초는 그대로 읽는다 (회귀)', async () => {
  const ms = 1_800_000_000_000;
  const got = await withPayload(
    { result: { list: [{ symbol: 'BTCUSDT', fundingRate: '0.0001', nextFundingTime: String(ms) }] } },
    () => funding.fetchBybitFunding('BTC'),
  );
  assert.equal(got.nextFunding.getTime(), ms);
});

// ── Binance: parseInt 없이 new Date(문자열) ──────────────────────
for (const [raw, why] of [
  ['1e9',  "new Date('1e9') 는 Invalid Date 다"],
  ['abc',  '수가 아니다'],
  ['0x10', '진법 글자다'],
]) {
  test(`Binance 다음 펀딩 시각 — ${raw}: ${why}`, async () => {
    const got = await withPayload(
      { symbol: 'BTCUSDT', lastFundingRate: '0.0001', nextFundingTime: raw },
      () => funding.fetchBinanceFunding('BTC'),
    );
    assert.ok(got, '행 자체는 돌아와야 한다');
    assertContract(got.nextFunding, `Binance nextFundingTime=${JSON.stringify(raw)}`);
  });
}

test('Binance 다음 펀딩 시각 — 숫자 밀리초는 그대로 읽는다 (회귀)', async () => {
  const ms = 1_800_000_000_000;
  const got = await withPayload(
    { symbol: 'BTCUSDT', lastFundingRate: '0.0001', nextFundingTime: ms },
    () => funding.fetchBinanceFunding('BTC'),
  );
  assert.equal(got.nextFunding.getTime(), ms);
});

test('두 공급자가 같은 값을 같게 읽는다 — 판단이 한 곳이어야 한다', async () => {
  const ms = 1_800_000_000_000;
  const a = await withPayload(
    { symbol: 'BTCUSDT', lastFundingRate: '0.0001', nextFundingTime: String(ms) },
    () => funding.fetchBinanceFunding('BTC'),
  );
  const b = await withPayload(
    { result: { list: [{ symbol: 'BTCUSDT', fundingRate: '0.0001', nextFundingTime: String(ms) }] } },
    () => funding.fetchBybitFunding('BTC'),
  );
  assert.equal(
    String(a.nextFunding), String(b.nextFunding),
    '같은 문자열 밀리초를 두 경로가 다르게 읽는다',
  );
});

test('값이 없으면 null 이다 (회귀)', async () => {
  const a = await withPayload(
    { symbol: 'BTCUSDT', lastFundingRate: '0.0001' },
    () => funding.fetchBinanceFunding('BTC'),
  );
  assert.equal(a.nextFunding, null);
});
