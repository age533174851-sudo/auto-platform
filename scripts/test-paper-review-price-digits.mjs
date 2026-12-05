// 모의 주문·청산 확인 창이 **저가 코인의 가격을 0.00으로 적지 않는다**.
//
// 두 창은 되돌릴 수 없는 동작 바로 앞에서 읽는 화면이다. 예전에는 가격 칸을
// `toFixed(2)`로 적어서, 0.00001234에 들어간 포지션의 진입가·손절가가 전부
// `0.00`으로 보였다 — "값이 0"으로 읽히고, 진입가와 손절가가 같은 글자가
// 된다. 0.1234/0.1150처럼 소수 둘째 자리 아래에서 갈리는 값도 구분되지 않았다.
//
// 자릿수 판단은 `lib/trading/marketStats.ts`의 `fmtStatPrice` 한 곳에 있다
// (24h 통계 줄이 이미 쓰는 것). 이 시험은 **실제 두 창 파일을 컴파일해
// 렌더링**한다 — 소스 문자열을 세는 것이 아니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('node:module');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// `@/` 별칭을 src로 돌린다. 확장자 없는 경로는 .ts → .tsx 순으로 찾는다.
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request.startsWith('@/')) {
    const base = resolve(root, 'src', request.slice(2));
    for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
      if (existsSync(base + ext)) return base + ext;
    }
  }
  return origResolve.call(this, request, parent, ...rest);
};
const compile = (module, file) => module._compile(ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    esModuleInterop: true, jsx: ts.JsxEmit.React,
  },
  fileName: file,
}).outputText, file);
require.extensions['.ts'] = compile;
require.extensions['.tsx'] = compile;

const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { PaperOrderReviewSheet } =
  require('../src/components/trading/markets/PaperOrderReviewSheet.tsx');
const { PaperCloseReviewSheet } =
  require('../src/components/trading/markets/PaperCloseReviewSheet.tsx');

const verdict = { off: false, action: 'SEND', reason: null };
const noop = () => {};

/** data-testid="<id>" 칸의 글자 */
function cell(html, id) {
  const m = html.match(new RegExp(`data-testid="${id}"[^>]*>([^<]*)<`));
  assert.ok(m, `${id} 칸이 없습니다`);
  return m[1];
}

function renderOrder(rows) {
  return renderToStaticMarkup(React.createElement(PaperOrderReviewSheet, {
    scope: 'PAPER',
    review: {
      phase: 'REVIEW', ticket: { market: 'USDM', symbol: '1000PEPEUSDT', side: 'LONG' },
      verdict, rows, message: null, cancel: noop, confirm: noop,
    },
  }));
}

function renderClose(rows) {
  return renderToStaticMarkup(React.createElement(PaperCloseReviewSheet, {
    scope: 'PAPER',
    review: {
      phase: 'REVIEW', ticket: { positionId: 'p1' }, position: { symbol: 'PEPEUSDT' },
      verdict, rows, message: null, cancel: noop, confirm: noop,
    },
  }));
}

test('주문 확인 창: 저가 코인 기준가·청산가가 0.00이 아니다', () => {
  const html = renderOrder([
    { key: 'REFERENCE_PRICE', label: '미리보기 기준가', value: { kind: 'PRICE', amount: 0.00001234 } },
    { key: 'LIQUIDATION_PRICE', label: '청산가', value: { kind: 'PRICE', amount: 0.00000987 } },
  ]);
  assert.equal(cell(html, 'review-value-REFERENCE_PRICE'), '0.00001234');
  assert.equal(cell(html, 'review-value-LIQUIDATION_PRICE'), '0.00000987');
});

test('청산 확인 창: 진입가와 손절가가 같은 글자로 뭉개지지 않는다', () => {
  const html = renderClose([
    { key: 'ENTRY_PRICE', label: '진입가', value: { kind: 'PRICE', amount: 0.1234 } },
    { key: 'STOP_LOSS', label: '손절가', value: { kind: 'PRICE', amount: 0.1150 } },
    { key: 'TAKE_PROFIT', label: '익절가', value: { kind: 'PRICE', amount: 0.00001234 } },
  ]);
  const entry = cell(html, 'close-value-ENTRY_PRICE');
  const stop = cell(html, 'close-value-STOP_LOSS');
  assert.notEqual(entry, stop, `진입가 ${entry} · 손절가 ${stop}`);
  assert.equal(entry, '0.12340');
  assert.equal(stop, '0.11500');
  assert.equal(cell(html, 'close-value-TAKE_PROFIT'), '0.00001234');
});

test('큰 가격은 그대로 두 자리다 (BTC가 소수 여덟 자리로 늘어나지 않는다)', () => {
  const o = renderOrder([{ key: 'REFERENCE_PRICE', label: '기준가', value: { kind: 'PRICE', amount: 65000.5 } }]);
  assert.equal(cell(o, 'review-value-REFERENCE_PRICE'), '65,000.50');
  const c = renderClose([{ key: 'ENTRY_PRICE', label: '진입가', value: { kind: 'PRICE', amount: 65000.5 } }]);
  assert.equal(cell(c, 'close-value-ENTRY_PRICE'), '65,000.50');
});

test('못 읽은 값은 여전히 — 이고 0이 아니다', () => {
  const html = renderClose([
    { key: 'STOP_LOSS', label: '손절가', value: { kind: 'UNKNOWN', reason: '이 포지션에 손절가가 없습니다' } },
  ]);
  assert.equal(cell(html, 'close-value-STOP_LOSS'), '—');
});
