// 「AI 레버리지 자동조절」 카드가 **실제 봉으로만** 판단하는지.
//
// 왜 이 자리가 위험한가
// ─────────────────────
// 카드는 배율·시장등급·국면·ATR·예상 MDD·청산까지 여유를 큼직하게 적는다.
// 그런데 입력이 `demoPrices(symbol)` 이었다 — 종목 이름의 글자 코드로 만든
// 사인파다. main 9ba32c72 에서 그 함수를 그대로 돌려 잰 값:
//
//   BTC   1.5× · 보통   · 횡보     · ATR 0.7% · 예상MDD -13% · 청산여유 ~66.7%
//   ETH     1× · 불확실 · 하락 추세 · ATR 1.0% · 예상MDD -10% · 청산여유 ~100%
//   SOL   1.5× · 보통   · 횡보     · ATR 0.6%
//   XRP   1.5× · 보통   · 횡보     · ATR 0.7%
//   DOGE    3× · 좋음   · 상승 추세 · ATR 0.6% · 예상MDD -20% · 청산여유 ~33.3%
//   BTC·CTB·TCB 는 글자합이 217 로 같다 → 셋 다 1.5× ATR 0.7% 횡보
//   demoPrices('BTC') 처음 5개: 99.75 98.69 99.00 100.04 99.67
//     (실제 BTC 는 85,000 대다)
//
// 즉 화면의 "시장" 은 **종목 이름의 함수**였고 어디에도 예시 표기가 없었다.
//
// 그래서 봉을 받아서 쓰되, **못 받으면 숫자를 적지 않는다.** 빈 배열로
// 대신하지도 않는다 — 아래 `전제` 시험이 그 이유를 직접 보여준다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('module');
const root = resolve(import.meta.dirname, '..');

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (req.startsWith('@/')) req = join(root, 'src', req.slice(2));
  return origResolve.call(this, req, parent, ...rest);
};
for (const ext of ['.ts', '.tsx']) {
  Module._extensions[ext] = function (mod, filename) {
    mod._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
      fileName: filename,
    }).outputText, filename);
  };
}
const R = (p) => require(resolve(root, 'src', p));

const { closesFromCandles } = R('lib/markets/candleCloses.ts');
const { computeAdaptiveLeverage } = R('lib/autotrade/adaptiveLeverage.ts');
const { computeATRPct } = R('lib/autotrade/dynamicSizing.ts');

const PANEL = resolve(root, 'src/components/AdaptiveLeveragePanel.tsx');
const panelSrc = readFileSync(PANEL, 'utf8');
const HOOK = resolve(root, 'src/components/hooks/useSymbolCloses.ts');
const hookSrc = readFileSync(HOOK, 'utf8');
const SIZING = resolve(root, 'src/components/DynamicSizingPanel.tsx');
const sizingSrc = readFileSync(SIZING, 'utf8');
const ALLOC = resolve(root, 'src/components/AllocationPanel.tsx');
const allocSrc = readFileSync(ALLOC, 'utf8');
const CMTE = resolve(root, 'src/components/CommitteePanel.tsx');
const cmteSrc = readFileSync(CMTE, 'utf8');
/** 봉을 읽는 판정이 **한 곳** 이어야 하는 카드들 */
const WIRED_PANELS = [
  ['AdaptiveLeveragePanel', panelSrc],
  ['DynamicSizingPanel', sizingSrc],
  ['AllocationPanel', allocSrc],
  ['CommitteePanel', cmteSrc],
];

/**
 * **같은 가족이 아닌 카드.** `ChandelierPanel` 도 `Math.sin` 으로 가격을
 * 만들지만, 그 입력은 종목 이름이 아니라 **사용자가 버튼으로 고른 시나리오**
 * (`+30% 추세`·`+80% 추세`·`+120% 추세`)다. 종목 선택기도 `symbols` prop 도
 * 없다. 고른 가정이 화면에 그대로 적혀 있으므로 지어낸 것을 측정값처럼
 * 적는 자리가 아니다 — r373 에서 내가 이 카드까지 같은 가족으로 센 것은
 * 범위를 넓게 잡은 것이었고, 여기서 바로잡는다.
 */
const SCENARIO_CARD = resolve(root, 'src/components/ChandelierPanel.tsx');
const stripped = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');

const bars = (closes) => ({ ok: true, bars: { closes }, symbol: 'BTCUSDT', interval: '1h' });
const real = Array.from({ length: 300 }, (_, i) => 84000 + Math.round(Math.cos(i / 7) * 900));

// ── 전제: 왜 빈 배열로 대신하면 안 되는가 ────────────────────────────
test('전제: 빈 봉을 지표에 넣으면 "변동성 안정 ATR 0.0%" 이라는 단정이 나온다', () => {
  assert.equal(computeATRPct([]), 0, 'computeATRPct([]) 가 0 이 아니면 이 전제가 바뀌었다');
  const r = computeAdaptiveLeverage({ prices: [], committeeBias: 60, consensus: 80, maxLeverage: 5 });
  assert.equal(r.atrPct, 0);
  assert.ok(r.reasons.some(x => x.includes('변동성 안정')),
    `빈 봉인데 "변동성 안정" 을 적지 않으면 전제가 바뀌었다: ${r.reasons.join(' / ')}`);
  assert.ok(r.leverage > 0, '빈 봉으로도 배율이 나온다 — 그래서 빈 배열을 넘기면 안 된다');
});

// ── 정본: 못 읽은 봉은 `null` 이다 ───────────────────────────────────
test('라우트가 실패를 적어 주면 그 사유를 그대로 옮긴다', () => {
  const r = closesFromCandles({ ok: false, error: 'bars_unavailable', message: '봉을 받지 못했습니다 (rate limit) — 봉이 없다는 뜻이 아닙니다' });
  assert.equal(r.closes, null);
  assert.match(r.reason, /봉을 받지 못했습니다 \(rate limit\)/);
});

test('사유가 없으면 일반 문구로라도 "못 받았다" 를 적는다', () => {
  for (const p of [{ ok: false }, { ok: false, message: '   ' }, { ok: 'true' }, { ok: 1 }]) {
    const r = closesFromCandles(p);
    assert.equal(r.closes, null, JSON.stringify(p));
    assert.notEqual(r.reason, '');
  }
});

test('응답 자체가 객체가 아니면 모름이다', () => {
  for (const p of [null, undefined, 'bars', 42, true, []]) {
    const r = closesFromCandles(p);
    assert.equal(r.closes, null, JSON.stringify(p ?? String(p)));
    assert.notEqual(r.reason, '');
  }
});

test('ok 인데 bars·closes 가 없으면 "봉 0개" 로 적지 않는다', () => {
  for (const p of [{ ok: true }, { ok: true, bars: null }, { ok: true, bars: 7 },
                   { ok: true, bars: {} }, { ok: true, bars: { closes: null } },
                   { ok: true, bars: { closes: '85000' } }]) {
    const r = closesFromCandles(p);
    assert.equal(r.closes, null, JSON.stringify(p));
    assert.match(r.reason, /봉이 없다는 뜻이 아닙니다/);
  }
});

test('종가 한 칸이라도 수가 아니면 그 창 전체를 쓰지 않는다', () => {
  const broken = [...real];
  broken[150] = 'abc';
  const r = closesFromCandles(bars(broken), { min: 40 });
  assert.equal(r.closes, null, '깨진 칸을 빼고 계산하면 봉 간격이 달라진 창이 된다');
  assert.match(r.reason, /종가를 읽지 못한 봉이 1개/);
});

test('0·음수·NaN·Infinity·boolean·16진 글자는 종가가 아니다', () => {
  for (const bad of [0, -1, NaN, Infinity, -Infinity, true, false, '0x3e8', '', ' ', null, {}, []]) {
    const one = [...real]; one[0] = bad;
    const r = closesFromCandles(bars(one), { min: 40 });
    assert.equal(r.closes, null, `종가 ${JSON.stringify(bad) ?? String(bad)} 를 읽었다`);
  }
});

test('봉이 모자라면 모자란 창으로 지표를 내지 않는다', () => {
  const few = real.slice(0, 39);
  const r = closesFromCandles(bars(few), { min: 40 });
  assert.equal(r.closes, null);
  assert.match(r.reason, /봉이 39개뿐이라/);
  const ok = closesFromCandles(bars(real.slice(0, 40)), { min: 40 });
  assert.equal(ok.closes?.length, 40, '경계에서 막으면 안 된다');
  assert.equal(ok.reason, '');
});

test('제대로 받은 봉은 그대로 쓴다 — 숫자 글자도 받는다', () => {
  const r = closesFromCandles(bars(real), { min: 40 });
  assert.equal(r.reason, '');
  assert.equal(r.closes.length, real.length);
  assert.equal(r.closes[0], real[0]);
  const asText = closesFromCandles(bars(real.map(String)), { min: 40 });
  assert.equal(asText.reason, '');
  assert.deepEqual(asText.closes, real);
});

test('실제 봉이면 배율·ATR 이 그 봉에서 나온다', () => {
  const r = closesFromCandles(bars(real), { min: 40 });
  const lev = computeAdaptiveLeverage({ prices: r.closes, committeeBias: 60, consensus: 80, maxLeverage: 5 });
  assert.ok(Number.isFinite(lev.leverage));
  assert.ok(Number.isFinite(lev.atrPct));
  // 봉을 바꾸면 판단도 바뀌어야 한다 — 예전 카드는 바뀌지 않았다
  const calm = Array.from({ length: 300 }, () => 84000);
  const levCalm = computeAdaptiveLeverage({ prices: calm, committeeBias: 60, consensus: 80, maxLeverage: 5 });
  assert.notEqual(lev.atrPct.toFixed(2), levCalm.atrPct.toFixed(2),
    '다른 봉인데 ATR 이 같으면 봉을 안 보고 있는 것이다');
});

// ── 배선: 카드가 가격을 지어내지 않는다 ──────────────────────────────
for (const [name, src] of WIRED_PANELS) {
  test(`${name}: 소스에 가격을 만들어 내는 식이 없다`, () => {
    assert.ok(!/function\s+demoPrices/.test(src), 'demoPrices 가 남아 있다');
    const code = stripped(src);
    assert.ok(!/Math\.sin|Math\.cos|Math\.random/.test(code),
      '가격을 생성하는 식이 남아 있다');
    assert.ok(!/charCodeAt/.test(code), '종목 이름으로 수를 만드는 식이 남아 있다');
  });

  test(`${name}: 봉을 공용 훅 한 곳에서 읽는다`, () => {
    assert.ok(src.includes("from './hooks/useSymbolCloses'"), '공용 훅을 import 하지 않는다');
    assert.ok(/useSymbolCloses\(/.test(src), '공용 훅을 부르지 않는다');
    // 카드가 자기 fetch 를 다시 갖지 않는다 — 가지면 "못 받았을 때" 판정이 또 갈린다
    assert.ok(!/\/api\/market\/candles/.test(stripped(src)),
      '카드가 봉 라우트를 직접 부른다 — 판정이 두 곳이 된다');
  });

  test(`${name}: 못 읽었으면 숫자를 적지 않는 가지가 있다`, () => {
    const code = stripped(src);
    assert.match(code, /(result|plan|alloc) == null( \|\| (committee|dm) == null)? \?/, '모름 가지가 없다');
    // 카드마다 적는 말이 다르다(계산하지 않았습니다 · 소집하지 않았습니다).
    // 공통인 것은 **하지 않았다고 적는다**는 점이다.
    assert.match(src, /하지 않았습니다/, '모름 문구가 없다');
    assert.match(src, /뜻도 아닙니다/, '모름을 0 으로 오해하지 말라는 문장이 없다');
    assert.ok(/priceReason/.test(code), '못 읽은 이유를 적지 않는다');
  });
}

test('공용 훅이 정본을 쓰고 봉 라우트를 부른다', () => {
  assert.ok(hookSrc.includes("from '@/lib/markets/candleCloses'"), '정본을 import 하지 않는다');
  assert.ok(/closesFromCandles\(/.test(hookSrc), '정본을 부르지 않는다');
  assert.ok(/\/api\/market\/candles\?symbol=/.test(hookSrc), '봉 라우트를 부르지 않는다');
  const code = stripped(hookSrc);
  assert.ok(!/read\.closes\s*(\?\?|\|\|)/.test(code), '못 읽은 봉에 기본값을 붙이고 있다');
  assert.ok(/setCloses\(read\.closes\);/.test(code), '정본이 돌려준 값을 그대로 넣지 않는다');
});

test('DynamicSizingPanel: 변동성 시뮬 슬라이더를 없앴다', () => {
  // 지어낸 잡음의 진폭을 키우는 손잡이다. 실제 봉에서는 뜻이 없고,
  // 남겨 두면 사용자가 실제 변동성을 조절하는 것으로 오해한다.
  const code = stripped(sizingSrc);
  // 주석은 "없앴다" 고 적을 수 있어야 하므로 코드에서만 센다.
  assert.ok(!/volMult/.test(code), 'volMult 가 코드에 남아 있다');
  assert.ok(!/변동성 시뮬/.test(code), '변동성 시뮬 슬라이더가 남아 있다');
  assert.ok(!/setVolMult/.test(sizingSrc), 'setVolMult 가 남아 있다');
});

test('공용 훅: 종목을 바꾸면 이전 종목의 봉을 지운다', () => {
  // 되돌림은 **불러오기 전에** 일어나야 한다. 없으면 BTC 를 골랐는데 ETH 의
  // 배율이 잠깐 보이고, 그 사이에 사용자가 읽는다.
  //
  // `catch` 안에도 `setPrices(null)` 이 있으므로 "어딘가에 있다" 로는
  // 못 센다 — **불러오기 전 되돌림 짝**을 그대로 찾는다.
  assert.match(
    hookSrc,
    /setCloses\(null\);\s*\n\s*setReason\('봉을 불러오는 중입니다'\);/,
    '종목 전환 때 이전 봉을 지우고 "불러오는 중" 으로 되돌리지 않는다');
});

test('공용 훅: 못 읽은 봉을 빈 배열로 접지 않는다', () => {
  // `read.closes ?? []` 한 글자면 위의 모든 관문이 무력해진다 — 빈 배열은
  // `null` 이 아니라서 모름 가지를 지나가고, 지표는 0 을 돌려준다.
  const code = stripped(hookSrc);
  assert.ok(!/setCloses\(\s*\[\s*\]\s*\)/.test(code), '빈 배열을 봉으로 넣는 자리가 있다');
  for (const [name, src] of WIRED_PANELS) {
    assert.ok(!/\?\?\s*\[\s*\]/.test(stripped(src)), `${name} 이 빈 배열 기본값을 붙인다`);
  }
});

test('경계 — 시나리오 카드는 같은 가족이 아니다 (종목 이름으로 가격을 만들지 않는다)', () => {
  // 이 경계가 없으면 "Math.sin 이 있으면 결함" 이라는 너무 넓은 규칙이
  // 굳어져, 사용자가 고른 가정을 보여 주는 카드까지 「모름」 으로 바꾸게 된다.
  const src = readFileSync(SCENARIO_CARD, 'utf8');
  const code = stripped(src);
  assert.ok(!/charCodeAt/.test(code), '종목 이름으로 수를 만들고 있다 — 같은 가족이다');
  assert.ok(!/symbols/.test(code), '종목 선택기가 있다 — 같은 가족이다');
  assert.ok(/SCENARIOS/.test(code), '고른 시나리오가 화면에 없다');
  assert.ok(/\+30% 추세|\+80% 추세/.test(src), '시나리오 라벨이 화면에 적혀 있지 않다');
});
