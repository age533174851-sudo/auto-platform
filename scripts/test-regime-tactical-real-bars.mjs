// 「시장 국면 필터」 · 「AI Tactical」 이 종목 이름으로 만든 사인파를
// 시장으로 쓰지 않는다. 못 읽었으면 국면·ER·변동성·비중을 적지 않는다.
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

const REGIME_SRC = readFileSync(resolve(root, 'src/components/RegimeFilterPanel.tsx'), 'utf8');
const TACTICAL_SRC = readFileSync(resolve(root, 'src/components/TacticalPanel.tsx'), 'utf8');

// ── 전제: 빈 배열을 넘기면 판정기가 「횡보」 라는 멀쩡한 답을 낸다 ──
//
// 이 시험이 있어야 "못 읽으면 null 을 그대로 두고 판정하지 않는다" 가
// 왜 필요한지가 고정된다. `?? []` 하나면 아래 값이 화면에 그대로 뜬다.
test('전제 — detectRegime([]) 은 「횡보」 와 ER 0 · 변동성 0 을 돌려준다', () => {
  const { detectRegime } = require('@/lib/autotrade/regime');
  const r = detectRegime([]);
  assert.equal(r.regime, 'RANGE');
  assert.match(r.label, /횡보/);
  assert.equal(r.efficiency, 0);
  assert.equal(r.volatility, 0);
  assert.ok(r.suitableStrategies.length > 0, '적합 전략 목록까지 채워진다');
});

test('전제 — computeTactical([], 0) 은 비중 숫자를 그대로 돌려준다', () => {
  const { computeTactical } = require('@/lib/autotrade/tactical');
  const t = computeTactical([], 0);
  assert.match(t.regimeLabel, /횡보/);
  assert.ok(t.weights.length > 0);
  assert.ok(t.weights.some(w => w.weightPct > 0), '0% 가 아니라 실제 배분이 나온다');
  assert.equal(t.weights.reduce((a, w) => a + w.weightPct, 0) > 0, true);
});

// ── 두 패널이 더는 글자 코드로 시세를 만들지 않는다 ──
for (const [name, src] of [['RegimeFilterPanel', REGIME_SRC], ['TacticalPanel', TACTICAL_SRC]]) {
  test(`${name} — 종목 이름의 글자 코드로 시계열을 만들지 않는다`, () => {
    const code = src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
    assert.ok(!/charCodeAt/.test(code), 'charCodeAt 이 코드에 남아 있다');
    assert.ok(!/demoPrices|usePrices/.test(code), '데모 시계열 생성기가 남아 있다');
    assert.ok(!/Math\.sin|Math\.cos/.test(code), '사인파 생성이 남아 있다');
  });

  test(`${name} — 봉은 공용 훅 useSymbolCloses 한 곳에서 읽는다`, () => {
    assert.match(src, /import \{ useSymbolCloses \} from '\.\/hooks\/useSymbolCloses'/);
    assert.match(src, /useSymbolCloses\(sel\)/, '고른 종목으로 부르지 않는다');
    assert.match(src, /closes: prices/, '훅의 closes 를 받지 않는다');
    assert.match(src, /reason: priceReason/, '못 읽은 이유를 받지 않는다');
  });

  test(`${name} — 못 읽은 봉을 빈 배열로 바꾸지 않는다`, () => {
    const code = src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
    assert.ok(!/prices\s*(\?\?|\|\|)\s*\[\]/.test(code), 'prices 를 빈 배열로 떨어뜨린다');
    assert.ok(!/closes\s*(\?\?|\|\|)\s*\[\]/.test(code), 'closes 를 빈 배열로 떨어뜨린다');
    assert.ok(!/prices\s*(\?\?|\|\|)\s*\[[^\]]/.test(code), 'prices 에 대체 시계열을 넣는다');
  });

  test(`${name} — prices 가 null 이면 판정기를 부르지 않는다`, () => {
    assert.match(src, /prices \?/, 'prices 유무로 갈라지는 삼항이 없다');
    assert.ok(/:\s*null\)/.test(src), 'null 을 돌려주는 가지가 없다');
  });
}

// ── 실제 렌더: 봉을 못 읽은 상태(훅 초기값 null)에서 무엇을 적나 ──
//
// SSR 에서는 훅의 useEffect 가 돌지 않으므로 `closes` 가 `null` 그대로다.
// 즉 아래 마크업은 **봉을 못 읽은 화면 그 자체**다.
function render(mod, props) {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const C = require(mod).default;
  return renderToStaticMarkup(React.createElement(C, props));
}

test('시장 국면 필터 — 봉을 못 읽으면 국면·ER·변동성을 적지 않는다', () => {
  const html = render('../src/components/RegimeFilterPanel.tsx', {
    strategies: [{ id: 's1', name: '내 EMA 추세', type: 'ema_cross', asset: 'BTC' }],
  });
  assert.match(html, /국면을 판정하지 않았습니다/);
  assert.match(html, /횡보라는 뜻도 아닙니다/);
  assert.ok(!/횡보 \(박스권\)/.test(html), '「횡보 (박스권)」 을 적었다');
  assert.ok(!/추세 강도 \(ER\)/.test(html), 'ER 막대를 그렸다');
  assert.ok(!/이 국면에 적합한 전략/.test(html), '적합 전략 목록을 적었다');
  assert.ok(!/전략 적합도/.test(html), '전략 적합도 점수를 적었다');
  assert.ok(!/\b85\b/.test(html), '적합도 점수 85 를 적었다');
});

test('AI Tactical — 봉을 못 읽으면 bias·공격성·비중을 적지 않는다', () => {
  const html = render('../src/components/TacticalPanel.tsx', { symbols: ['BTC', 'ETH'] });
  assert.match(html, /전략 비중을 계산하지 않았습니다/);
  assert.match(html, /횡보 기본 배분이라는 뜻도 아닙니다/);
  // 「위원회 bias」 · 「공격성」 은 카드 하단 상시 안내문과 이 패치의 안내문에도
  // 나오는 말이라 그 글자만으로는 가를 수 없다. 계산된 값에만 있는 것으로 센다.
  assert.ok(!/Mean Reversion/.test(html), '전략 비중 줄을 그렸다');
  assert.ok(!/Scalping/.test(html), '전략 비중 줄을 그렸다');
  assert.ok(!/Grid/.test(html), '전략 비중 줄을 그렸다');
  assert.ok(!/45%/.test(html), '비중 45% 를 적었다');
  assert.ok(!/국면 기본 배분 유지/.test(html), '배분 근거를 적었다');
  assert.ok(!/위원회 최종|bias <|>\+12</.test(html), 'bias 수치를 적었다');
});

test('두 패널 — 못 읽은 이유를 화면에 그대로 적는다', () => {
  for (const [mod, props] of [
    ['../src/components/RegimeFilterPanel.tsx', { strategies: [] }],
    ['../src/components/TacticalPanel.tsx', { symbols: ['BTC'] }],
  ]) {
    const html = render(mod, props);
    assert.match(html, /봉을 불러오는 중입니다/, `${mod}: 훅이 준 이유를 안 적는다`);
  }
});

// ── 경계: ChandelierPanel 은 이 가족이 아니다 (r376 정정 유지) ──
test('경계 — ChandelierPanel 은 사용자가 고른 시나리오라 이 가족이 아니다', () => {
  const src = readFileSync(resolve(root, 'src/components/ChandelierPanel.tsx'), 'utf8');
  assert.ok(!/charCodeAt/.test(src), '종목 글자 코드를 쓰면 이 가족이다 — 같이 고쳐야 한다');
  assert.match(src, /function trendPrices\(scale: number/, '시나리오 배율 입력이 아니다');
});
