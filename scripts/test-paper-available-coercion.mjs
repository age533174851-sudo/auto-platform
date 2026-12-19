// 가용 잔고가 `Number()` 로 지어지던 자리 (src/lib/engine/paperAvailable.ts)
//
// 왜 `scripts/`에 있는가 — `src/lib/engine/paperAvailable.test.ts` 는 열린
// PR #379 가 잡고 있다. 그 파일을 건드리면 그쪽 수정을 덮는다.
// `node --test scripts/test-*.mjs` 는 글롭으로 찾으므로 등록 줄이 없다.
//
// 이 모듈의 머리말은 자기가 막겠다는 것을 두 번 적어 뒀다:
//   "못 읽은 것은 0이 아니므로, 한 줄이라도 못 읽으면 가용 잔고를 null 로"
//   "0을 돌려주면 안 된다 — 화면은 0을 '돈이 없다'로 읽고"
//
// 기준 SHA a8786a70 에서 직접 재면 둘 다 뚫린다 (`readNum` 의 `Number()`):
//
//   margin []  · ' \t'    used 0 · 미확인 0 → 가용 10000 · 경고 없음
//   margin [500] · '0x10' used 500 / 16  ← 지어낸 증거금
//   balance [10000] · '0x2710'           → 가용 9000  ← 지어낸 잔고
//   balance ' \t' · []                   → 가용 0     ← "돈이 없다"
//
// 이 값이 `SizingSlider` · `SpotSizeInput` 의 분모다 — 주문 수량이 여기서 나온다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');

/** import 가 없는 leaf 다 */
function load(rel) {
  const file = resolve(root, rel);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(require, module, module.exports);
  return module.exports;
}

const { usedMarginOf, availableBalance, availableView } = load('src/lib/engine/paperAvailable.ts');

/** 숫자가 아닌데 `Number()` 가 숫자로 만들어 주던 것들 */
const COERCED = [[], [500], '0x10', ' \t', '\n', '1e3x', '1,000'];

test('못 읽은 증거금을 0으로 세어 가용 잔고를 부풀리지 않는다', () => {
  for (const bad of COERCED) {
    const u = usedMarginOf([{ margin: bad }]);
    assert.equal(u.unreadable, 1, `margin=${JSON.stringify(bad)} 를 읽었다고 했다 (used ${u.used})`);
    const v = availableView(10000, [{ margin: bad }]);
    assert.equal(v.available, null, `margin=${JSON.stringify(bad)} 에서 가용 ${v.available} 를 적었다`);
    assert.ok(v.unknownReason, `margin=${JSON.stringify(bad)} 에 이유가 없다`);
  }
});

test('못 읽은 잔고를 0으로 적지 않는다 — 0은 "돈이 없다"는 뜻이다', () => {
  for (const bad of COERCED) {
    const v = availableView(bad, [{ margin: 1000 }]);
    assert.equal(v.available, null, `balance=${JSON.stringify(bad)} 에서 가용 ${v.available} 를 적었다`);
    assert.ok(/잔고를 읽지 못했습니다/.test(v.unknownReason ?? ''), `balance=${JSON.stringify(bad)}: ${v.unknownReason}`);
    assert.equal(availableBalance(bad, { used: 0, unreadable: 0 }), null);
  }
});

test('대조군: 정상 숫자와 10진 문자열은 그대로 읽는다', () => {
  assert.deepEqual(availableView(10000, [{ margin: 1000 }]),
    { available: 9000, usedMargin: 1000, unknownReason: null });
  assert.deepEqual(availableView('10000', [{ margin: '1000' }]),
    { available: 9000, usedMargin: 1000, unknownReason: null });
  assert.deepEqual(availableView(' 10000.5 ', [{ margin: 0 }]),
    { available: 10000.5, usedMargin: 0, unknownReason: null });
  // 지수 표기도 10진수다
  assert.equal(availableView('1e4', [{ margin: 0 }]).available, 10000);
});

test('대조군: 읽은 0 은 값이다 — 증거금 0 은 모름이 아니다', () => {
  const u = usedMarginOf([{ margin: 0 }, { margin: 0 }]);
  assert.equal(u.used, 0);
  assert.equal(u.unreadable, 0);
  assert.equal(availableView(10000, [{ margin: 0 }]).available, 10000);
});

test('대조군: 기존에 막던 것은 그대로 막는다', () => {
  for (const bad of [null, undefined, '', {}, 'abc', true, false, -5]) {
    assert.equal(usedMarginOf([{ margin: bad }]).unreadable, 1, `margin=${String(bad)}`);
  }
  // 목록 자체를 못 받은 것도 모름이다
  assert.equal(usedMarginOf(null).unreadable, 1);
  assert.equal(usedMarginOf(undefined).unreadable, 1);
  assert.equal(availableView(10000, null).available, null);
});

test('대조군: 여러 줄 중 하나만 못 읽어도 합계를 믿지 않는다', () => {
  const u = usedMarginOf([{ margin: 1000 }, { margin: [500] }, { margin: 2000 }]);
  assert.equal(u.unreadable, 1);
  assert.equal(u.used, 3000, '읽은 것만 더한다');
  const v = availableView(10000, [{ margin: 1000 }, { margin: [500] }, { margin: 2000 }]);
  assert.equal(v.available, null);
  assert.match(v.unknownReason ?? '', /1건/);
});

test('각 증거금이 유한해도 합산 범위를 넘으면 가용 0으로 확정하지 않는다', () => {
  for (const margin of [Number.MAX_VALUE, String(Number.MAX_VALUE)]) {
    const rows = [{ margin }, { margin }, { margin: 10 }];
    const used = usedMarginOf(rows);
    assert.ok(Number.isFinite(used.used), '읽어낸 부분 합계에 Infinity를 내보내지 않는다');
    assert.ok(used.unreadable > 0, '합산을 확인하지 못한 것도 소비자가 알아야 한다');
    assert.equal(availableBalance(10000, used), null);
    const view = availableView(10000, rows);
    assert.equal(view.available, null);
    assert.equal(view.usedMargin, null);
    assert.ok(view.unknownReason);
  }
  // 큰 금액 하나를 읽는 것과 합산이 범위를 넘는 것은 다르다.
  assert.deepEqual(usedMarginOf([{ margin: Number.MAX_VALUE }]),
    { used: Number.MAX_VALUE, unreadable: 0 });
  assert.equal(availableView(10000, [{ margin: Number.MAX_VALUE }]).available, 0);
});
