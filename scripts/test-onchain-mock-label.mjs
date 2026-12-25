// 온체인 탭이 난수로 만든 수를 **「모의 데이터」라고 말하는가.**
//
// `/api/onchain`은 거래소 입출금·스테이블코인·고래·ETF·리스크 지수를 전부
// `getOnchainMock()`의 난수로 만든다. Binance 펀딩비 한 칸만 읽히면 응답
// `source`가 `'binance+mock'`이 되는데, 화면은 `source === 'mock'`일 때만
// 「모의 데이터」를 붙였다 — **화면에 뜨는 수는 그대로 난수인데 꼬리표만
// 사라졌다.** 펀딩비는 이 탭에 그려지지도 않는다.
//
// 판정은 `src/lib/ui/onchainSource.ts` 한 곳에 있다. 이 시험은
//   ① 실제 라우트가 펀딩비를 읽었을 때 `'binance+mock'`을 내는 것(전제)
//   ② 그 응답이 「모의」로 판정되는 것
//   ③ 화면이 그 판정을 쓰고, 옛 비교를 다시 들이지 않는 것
// 을 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = Module.createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req.startsWith('@/')) {
    const base = resolve(root, 'src', req.slice(2));
    for (const ext of ['.ts', '.tsx', '/index.ts', '']) {
      try { return origResolve.call(this, base + ext, ...rest); } catch {}
    }
  }
  return origResolve.call(this, req, ...rest);
};
for (const ext of ['.ts', '.tsx']) {
  Module._extensions[ext] = function (m, filename) {
    m._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      }, fileName: filename,
    }).outputText, filename);
  };
}

const ROUTE = resolve(root, 'src/app/api/onchain/route.ts');
const PAGE = resolve(root, 'src/components/IntelligencePage.tsx');
const HELPER = resolve(root, 'src/lib/ui/onchainSource.ts');

async function callRoute(fetchImpl) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const { GET } = require(ROUTE);
    const res = await GET(new Request('http://localhost/api/onchain'));
    return await res.json();
  } finally { globalThis.fetch = realFetch; }
}

const jsonRes = (body) => new Response(JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json' },
});

test('전제 — 펀딩비만 읽혀도 라우트는 source 를 binance+mock 으로 적는다', async () => {
  const body = await callRoute(async (url) => {
    const u = String(url);
    if (u.includes('premiumIndex')) return jsonRes({ lastFundingRate: '0.00031' });
    if (u.includes('openInterest')) return jsonRes({ openInterest: '81234.5' });
    throw new Error('unexpected ' + u);
  });
  assert.equal(body.source, 'binance+mock');
  // 화면에 그려지는 칸은 여전히 난수 모의값이다
  assert.ok(body.exchangeFlow && body.whales && body.etfFlow, '모의 칸이 응답에 없다');
});

test('★ binance+mock 응답은 「모의」로 판정된다', async () => {
  const { onchainIsSimulated } = require(HELPER);
  assert.equal(onchainIsSimulated('binance+mock'), true);
  assert.equal(onchainIsSimulated('mock'), true);
});

test('★ 모르는·빈 출처는 실데이터로 치지 않는다 (fail-closed)', () => {
  const { onchainIsSimulated } = require(HELPER);
  for (const s of [undefined, null, '', 'glassnode', 'live', 0, {}]) {
    assert.equal(onchainIsSimulated(s), true, `출처 ${JSON.stringify(s)} 를 실데이터로 읽었다`);
  }
});

test('★ 라우트가 공급원 전부를 못 읽어도(mock) 「모의」다', async () => {
  const body = await callRoute(async () => { throw new Error('offline'); });
  assert.equal(body.source, 'mock');
  const { onchainIsSimulated } = require(HELPER);
  assert.equal(onchainIsSimulated(body.source), true);
});

test('★ 온체인 탭은 정본 판정을 쓰고, source === \'mock\' 비교로 돌아가지 않는다', () => {
  const src = readFileSync(PAGE, 'utf8');
  assert.match(src, /onchainIsSimulated\(\s*data\.source\s*\)/, '화면이 정본 판정을 부르지 않는다');
  assert.doesNotMatch(src, /data\.source\s*===\s*'mock'/, '옛 비교가 남아 있다');
});
