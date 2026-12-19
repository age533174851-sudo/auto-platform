// 실제 포지션 어댑터 → 생명주기 조회 → 진입/고아 보호 판정을 실행한다.
// 모든 응답과 인증 문자열은 합성이며 fetch는 허용한 GET에만 응답한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Module = require('module');
const ts = require('typescript');
Module._extensions['.ts'] = (mod, filename) => {
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  }).outputText, filename);
};
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  return resolve.call(this, request.startsWith('@/')
    ? path.join(ROOT, 'src', request.slice(2)) : request, parent, ...rest);
};

const { openPositionOf, entryGate } = require(path.join(ROOT, 'src/lib/engine/positionLifecycle.ts'));
const { readOpenPosition } = require(path.join(ROOT, 'src/lib/engine/venuePositionOps.ts'));
const { confirmedFlatPosition } = require(path.join(ROOT, 'src/lib/engine/protectionLedger.ts'));
const creds = { exchange: 'binance', apiKey: 'fixture-key', apiSecret: 'fixture-secret', testnet: true };
const row = extra => ({ symbol: 'BTCUSDT', positionAmt: '0.25', entryPrice: '100', markPrice: '100', ...extra });
const gate = read => entryGate({ read, desiredSide: 'LONG' });

async function throughVenue(body, status = 200) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    requests.push({ host: url.hostname, path: url.pathname, method });
    assert.equal(method, 'GET', '읽기 시험에서 변경 요청을 보냈다');
    assert.equal(url.origin, 'https://demo-fapi.binance.com');
    assert.equal(url.pathname, '/fapi/v2/positionRisk');
    return new Response(JSON.stringify(body), { status });
  };
  try {
    const read = await readOpenPosition(creds, 'BTCUSDT');
    assert.deepEqual(requests, [{ host: 'demo-fapi.binance.com', path: '/fapi/v2/positionRisk', method: 'GET' }]);
    return read;
  } finally { globalThis.fetch = original; }
}

for (const [name, symbol] of [
  ['누락', undefined], ['빈 문자열', ''], ['공백', '  '], ['숫자', 123],
  ['객체', {}], ['배열', []],
]) {
  test(`실제 Binance 조회: 종목 ${name} 양수 행은 신규 진입/고아 정리를 열지 않는다`, async () => {
    const read = await throughVenue([row({ symbol })]);
    assert.equal(read.ok, false);
    assert.equal(gate(read).code, 'POSITION_UNKNOWN');
    assert.equal(gate(read).ok, false);
    assert.equal(confirmedFlatPosition(read), false);
  });
}

for (const before of [true, false]) {
  test(`종목 미상 행이 확인된 0 ${before ? '앞' : '뒤'}에 있어도 부재 증거가 아니다`, async () => {
    const zero = row({ positionAmt: '0' }), unknown = row({ symbol: undefined });
    const read = await throughVenue(before ? [unknown, zero] : [zero, unknown]);
    assert.equal(gate(read).ok, false);
    assert.equal(confirmedFlatPosition(read), false);
  });
}

for (const before of [true, false]) {
  test(`확인된 BTC 보유는 종목 미상 행 ${before ? '앞' : '뒤'}에서도 보존한다`, async () => {
    const known = row({ positionAmt: '-0.25' }), unknown = row({ symbol: undefined });
    const read = await throughVenue(before ? [unknown, known] : [known, unknown]);
    assert.equal(read.ok, true);
    assert.equal(read.qty, 0.25);
    assert.equal(read.side, 'SHORT');
    assert.equal(gate(read).code, 'REVERSAL_REQUIRED');
  });
}

for (const field of ['positionAmt', 'amount', 'size', 'qty']) {
  for (const [name, value] of [
    ['빈 문자열', ''], ['공백', '  '], ['boolean', false], ['배열', []],
    ['양수 배열', [1]], ['진법', '0x0'], ['표현 범위 아래 양수', '1e-9999'],
  ]) {
    test(`공통 판독 ${field}/${name}: 수량 미확인은 피라미딩을 허용해도 진입하지 않는다`, () => {
      const read = openPositionOf({ success: true, positions: [{ symbol: 'BTCUSDT', side: 'LONG', [field]: value }] }, 'BTCUSDT');
      assert.equal(read.found, true);
      assert.equal(read.qty, null);
      assert.equal(entryGate({ read, desiredSide: 'LONG', pyramiding: true }).code, 'POSITION_AMBIGUOUS');
      assert.equal(confirmedFlatPosition(read), false);
    });
  }
}

for (const symbol of ['', '  ', 0]) {
  test(`대상 종목 ${JSON.stringify(symbol)}는 빈 목록도 진입 근거로 쓰지 않는다`, () => {
    const read = openPositionOf({ success: true, positions: [] }, symbol);
    assert.equal(read.ok, false);
    assert.equal(gate(read).ok, false);
    assert.equal(confirmedFlatPosition(read), false);
  });
}

test('실제 어댑터의 기존 불량 수량 방어는 유지한다', async () => {
  const read = await throughVenue([row({ positionAmt: '0junk' })]);
  assert.equal(read.found, true);
  assert.equal(read.qty, null);
  assert.equal(gate(read).code, 'POSITION_AMBIGUOUS');
});

for (const body of [[], [row({ positionAmt: '0' })], [row({ symbol: 'ETHUSDT' })]]) {
  test(`조회로 확인된 빈 BTC 보유는 유지한다: ${JSON.stringify(body)}`, async () => {
    const read = await throughVenue(body);
    assert.equal(read.ok, true);
    assert.equal(read.found, false);
    assert.equal(read.qty, 0);
    assert.equal(gate(read).code, 'PROCEED');
    assert.equal(confirmedFlatPosition(read), true);
  });
}

test('부호 있는 십진 지수 수량과 정상 피라미딩 정책은 유지한다', async () => {
  const read = await throughVenue([row({ positionAmt: '2.5e-3' })]);
  assert.equal(read.qty, 0.0025);
  assert.equal(read.side, 'LONG');
  assert.equal(gate(read).code, 'SAME_SIDE_BLOCKED');
  assert.equal(entryGate({ read, desiredSide: 'LONG', pyramiding: true }).code, 'PROCEED');
});

test('HTTP 조회 실패는 부재로 바꾸지 않는다', async () => {
  const read = await throughVenue({ code: -1000, msg: 'fixture unavailable' }, 503);
  assert.equal(read.ok, false);
  assert.equal(gate(read).code, 'POSITION_UNKNOWN');
});
