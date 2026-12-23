// scripts/test-market-candles-symbol-url.mjs
//
// **종목 글자를 그대로 바깥 요청에 붙이면, 우리가 보낸 적 없는 요청이 간다.**
//
// `src/lib/marketCandles.ts` 는 시장별 캔들 조회를 한 곳으로 모은 정본이다.
// 그런데 같은 파일 안에서 **경로가 둘인데 한쪽만** 감싸고 있었다:
//
//   Yahoo  `/v8/finance/chart/${encodeURIComponent(symbol)}`   ← 감쌌다
//   Binance `?symbol=${symbol}&interval=...&limit=...`          ← 안 감쌌다
//
// 2026-12-18 실행 측정 (fetch 를 가로채 실제로 보낸 URL 을 읽었다):
//
//   asset "BTC#"  →  보낸 것   ?symbol=BTC#USDT&interval=1h&limit=200
//                    받는 쪽이 읽는 것   ?symbol=BTC      ← interval·limit 이 사라진다
//
// `#` 뒤는 조각(fragment)이라 서버에 가지 않는다. 그래서 Binance 는 필수
// 인자가 빠진 요청을 받고 400 을 주고, 이 코드는 400 을 `symbol_not_found`
// 로 옮겨 **"Binance에 BTC#USDT 페어가 없습니다"** 라고 적는다. 우리는 그
// 페어를 물어본 적이 없다 — 물어보지 못한 것을 "없다"고 단정한 것이다.
//
// 줄바꿈도 같다: URL 파서가 `\n` 을 지워 `BTCUSDT` 를 보내면서, 사유에는
// `BTC\nUSDT` 를 적는다. **보낸 것과 적은 것이 다르다.**
//
// 이 시험은 모듈을 실제로 불러 `fetch` 를 가로채고, **받는 쪽이 읽게 될
// 질의**(`new URL(...).searchParams`)를 본다. 문자열 모양이 아니라 동작을
// 본다 — 앵커 시험은 `if (false)` 로 죽여도 통과한다.
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const SRC = 'src/lib/marketCandles.ts';

function loadCandles() {
  const code = readFileSync(resolve(ROOT, SRC), 'utf8');
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    require, mod, mod.exports, resolve(ROOT, SRC), resolve(ROOT, 'src/lib'),
  );
  return mod.exports;
}

// fetch 를 가로채 보낸 URL 을 모은다. 거래소는 부르지 않는다.
async function capture(asset, market = 'crypto', timeframe = '1h', limit = 200) {
  const m = loadCandles();
  const sent = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (u) => {
    sent.push(String(u));
    return { ok: true, status: 200, json: async () => [] };
  };
  let result;
  try {
    result = await m.fetchCandles(asset, market, timeframe, limit);
  } finally {
    globalThis.fetch = prev;
  }
  return { sent, result };
}

test('정상 티커는 symbol·interval·limit 세 인자가 그대로 간다', async () => {
  const { sent } = await capture('BTC');
  assert.equal(sent.length, 1, '요청이 한 번 나가야 한다');
  const q = new URL(sent[0]).searchParams;
  assert.equal(q.get('symbol'), 'BTCUSDT');
  assert.equal(q.get('interval'), '1h');
  assert.equal(q.get('limit'), '200');
});

test('조각(#)이 섞여도 interval·limit 이 사라지지 않는다', async () => {
  const { sent } = await capture('BTC#');
  assert.equal(sent.length, 1);
  const u = new URL(sent[0]);
  assert.equal(u.hash, '', `조각이 남으면 뒤쪽 인자가 서버에 가지 않는다: ${sent[0]}`);
  const q = u.searchParams;
  assert.equal(q.get('interval'), '1h', '간격이 요청에서 빠졌다');
  assert.equal(q.get('limit'), '200', '개수가 요청에서 빠졌다');
  assert.equal(q.get('symbol'), 'BTC#USDT', '물어본 종목이 잘렸다');
});

test('보낸 종목과 사유에 적은 종목이 같다 (줄바꿈)', async () => {
  const { sent, result } = await capture('BTC\nUSD');
  assert.equal(sent.length, 1);
  const asked = new URL(sent[0]).searchParams.get('symbol');
  const said = String(result?.message ?? '');
  assert.ok(
    said.includes(asked),
    `사유는 ${JSON.stringify(said)} 인데 실제로 보낸 종목은 ${JSON.stringify(asked)} 다`,
  );
});

test('종목 글자가 다른 인자를 하나도 더 만들지 않는다', async () => {
  const { sent } = await capture('BTC&limit=5000&symbol=ETHUSD');
  assert.equal(sent.length, 1);
  const q = new URL(sent[0]).searchParams;
  assert.equal(q.getAll('symbol').length, 1, 'symbol 이 둘이 됐다');
  assert.equal(q.get('limit'), '200', 'limit 이 바깥 글자로 바뀔 수 있다');
  assert.equal([...q.keys()].length, 3, `인자는 symbol·interval·limit 셋뿐이어야 한다: ${sent[0]}`);
});

test('시간대 표는 밖에서 온 글자를 그대로 쓰지 않는다', async () => {
  const { sent, result } = await capture('BTC', 'crypto', '1h&limit=5000');
  assert.equal(sent.length, 0, '모르는 시간대로는 거래소를 부르지 않는다');
  assert.equal(result?.error, 'unsupported_timeframe');
});

test('Yahoo 경로는 이미 감싸고 있다 (회귀 방지)', async () => {
  const { sent } = await capture('AA#PL', 'stock', '1h', 200);
  assert.ok(sent.length >= 1, '주식 경로도 요청이 나가야 한다');
  const u = new URL(sent[0]);
  assert.equal(u.hash, '', `주식 경로에서 조각이 남았다: ${sent[0]}`);
  assert.ok(u.pathname.endsWith('AA%23PL'), `경로가 감싸이지 않았다: ${u.pathname}`);
});
