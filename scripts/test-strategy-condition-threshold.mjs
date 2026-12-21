// scripts/test-strategy-condition-threshold.mjs
//
// **사용자가 적은 기준값으로 조건이 판정되는가.**
//
// `evaluateCondition` 은 `typeof value === 'number'` 만 보고 그 밖을 지표별
// 기본 임계값으로 갈아치웠다. 그래서 글자로 저장된 `'70'` 이 사라지고
// 조건이 다른 조건으로 돌았다 — 기준 SHA `fc9af2df` 에서 평가기를 직접
// 돌려 잰 값(RSI 52.6 · 거래량 4.17배):
//
//   `{ RSI, '>=', 70 }`   → `>= 70` FAIL      ← 사용자가 적은 조건
//   `{ RSI, '>=', '70' }` → `>= 30` **PASS**  ← 진입이 열렸다
//   `{ Volume, '>=', '9' }` → `평균 대비 >= 2` **PASS**
//   `{ ATR, '>=', '99' }`   → `>= 0` **PASS** (항상 통과)
//
// 이 시험은 **평가기를 실제로 돌린다** — 기준값을 읽는 분기 8곳 전부에
// 같은 질문을 한다. 한 곳만 고쳐지면 여기서 빨강이 된다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import Module from 'node:module';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const cache = new Map();
const pick = (b) => (existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts');

function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  cache.set(file, exports);
  const req = (name) => {
    if (name.startsWith('@/')) return load(pick(resolve(ROOT, 'src', name.slice(2))));
    if (name.startsWith('.')) return load(pick(resolve(dirname(file), name)));
    return Module.createRequire(file)(name);
  };
  new Function('require', 'module', 'exports', '__dirname', js)(req, { exports }, exports, dirname(file));
  return exports;
}

const eng = load(resolve(ROOT, 'src/lib/autotrade/engine.ts'));

/** RSI 52.6 · 거래량 4.17배 · ATR 과 연속봉이 전부 나오는 봉 220개 */
function snapMid() {
  const c = [], h = [], l = [], v = [];
  let q = 100;
  for (let i = 0; i < 220; i++) {
    q = q + (i % 2 === 0 ? 0.5 : -0.45);
    c.push(q); h.push(q + 0.4); l.push(q - 0.4); v.push(1000);
  }
  v[v.length - 1] = 5000;
  return eng.snapshotFromCandles({ closes: c, volumes: v, highs: h, lows: l });
}
const snap = snapMid();
const ev = (indicator, operator, value) => eng.evaluateCondition({ indicator, operator, value }, snap);

// ── 1. 글자로 온 기준값은 같은 수와 **같은 판정**이다 ──
// 지표별 기본값으로 갈아치우면 여기서 갈린다.
for (const [indicator, operator, n] of [
  ['RSI', '>=', 70], ['RSI', '<=', 20],
  ['MACD', '>=', 7], ['Stochastic', '>=', 95],
  ['ATR', '>=', 99], ['Volume', '>=', 9], ['PriceChange', '>=', 30],
  ['ATR', 'volatility_spike', 99], ['PriceChange', 'streak_up', 99],
]) {
  test(`${indicator} ${operator} — 글자 '${n}' 이 수 ${n} 과 같은 판정`, () => {
    const a = ev(indicator, operator, n);
    const b = ev(indicator, operator, String(n));
    assert.equal(b.verdict, a.verdict);
    assert.equal(b.pass, a.pass);
    assert.equal(b.expected, a.expected);
  });
}

test("RSI — 사용자가 적은 '70' 이 기본값 30 으로 갈아치워지지 않는다", () => {
  const r = ev('RSI', '>=', '70');
  assert.equal(r.expected, '>= 70');
  assert.equal(r.pass, false, 'RSI 52.6 은 70 이상이 아니다');
});

test("Volume — 사용자가 적은 '9' 가 기본값 2 로 갈아치워지지 않는다", () => {
  const r = ev('Volume', '>=', '9');
  assert.equal(r.expected, '평균 대비 >= 9');
  assert.equal(r.pass, false, '거래량 4.17배는 9배 이상이 아니다');
});

test("ATR — 사용자가 적은 '99' 가 0 으로 갈아치워져 항상 통과하지 않는다", () => {
  const r = ev('ATR', '>=', '99');
  assert.equal(r.expected, '>= 99');
  assert.equal(r.pass, false);
});

// ── 2. 사람이 적는 글자 꼴 ──
for (const raw of ['70', ' 70 ', '70%', '70.0', '+70']) {
  test(`RSI — '${raw}' 를 70 으로 읽는다`, () => {
    assert.equal(ev('RSI', '>=', raw).expected, '>= 70');
  });
}

// 자릿쉼표는 **지운다** — 정본 `conditionThreshold` 가 사람이 적는 꼴로
// 받아들이는 것이다 (`1,000` 은 1000). 실행으로 확인한 값이다.
test("RSI — 자릿쉼표 '7,0' 은 70 이다", () => {
  assert.equal(ev('RSI', '>=', '7,0').expected, '>= 70');
});
test("PriceChange — 자릿쉼표 '1,000' 은 1000 이다", () => {
  assert.equal(ev('PriceChange', '>=', '1,000').expected, '>= 1000');
});

// ── 3. 수로 못 읽은 기준값은 **기본값으로 바뀌지 않고 미지원** ──
// 봉이 쌓여도 안 맞으므로 DATA_MISSING 이 아니다.
for (const [label, bad] of [
  ['true', true], ['false', false], ['배열', [70]], ['객체', {}],
  ['글자 abc', 'abc'], ['NaN', NaN], ['16진 0x46', '0x46'],
  ['지수 7e1', '7e1'], ['공백만', '   '],
  ['단위 70kg', '70kg'], ['범위 1-2', '1-2'], ['소수점만 7.', '7.'],
  ['빈칸 섞임 70 70', '70 70'], ['부호 둘 --7', '--7'],
]) {
  test(`RSI — ${label} 은 UNSUPPORTED (기본값 30 으로 돌지 않는다)`, () => {
    const r = ev('RSI', '>=', bad);
    assert.equal(r.verdict, 'UNSUPPORTED');
    assert.equal(r.pass, false);
    assert.match(String(r.note), /수로 읽지 못했습니다/);
  });
}

// 기준값을 읽는 분기 **전부**가 같게 막는다. 한 곳만 고쳐지면 빨강이다.
for (const [indicator, operator] of [
  ['RSI', '>='], ['MACD', '>='], ['Stochastic', '>='], ['ATR', '>='],
  ['ATR', 'volatility_spike'], ['Volume', '>='],
  ['PriceChange', '>='], ['PriceChange', 'streak_up'],
]) {
  test(`${indicator} ${operator} — 못 읽은 기준값을 UNSUPPORTED 로 막는다`, () => {
    assert.equal(ev(indicator, operator, 'abc').verdict, 'UNSUPPORTED');
  });
}

// ── 4. 안 적은 것은 못 읽은 것이 아니다 — 기본값으로 도는 것이 정상 ──
test('RSI — 기준값 미전달은 기본값 30 (기존 동작)', () => {
  const r = ev('RSI', '>=', undefined);
  assert.equal(r.expected, '>= 30');
  assert.notEqual(r.verdict, 'UNSUPPORTED');
});
test("RSI — 빈 문자열도 기본값 30 (빌더가 비운 칸)", () => {
  assert.equal(ev('RSI', '>=', '').expected, '>= 30');
});
test('RSI — null 도 기본값 30 (jsonb 의 명시적 null, 기존 동작 유지)', () => {
  assert.equal(ev('RSI', '>=', null).expected, '>= 30');
});
test('Volume — 미전달은 기본값 2 (기존 동작)', () => {
  assert.equal(ev('Volume', '>=', undefined).expected, '평균 대비 >= 2');
});

// ── 5. 기준값을 **쓰지 않는** 분기는 못 읽은 값으로 막지 않는다 ──
// 쓰지 않는 칸으로 멀쩡한 전략을 세우면 그것은 거짓 차단이다.
for (const [indicator, operator] of [
  ['MA_Cross', 'golden_cross'], ['MA_Cross', 'dead_cross'],
  ['Volume', 'volume_surge'],
]) {
  test(`${indicator} ${operator} — 쓰지 않는 기준값 'abc' 로 막지 않는다`, () => {
    const withBad = ev(indicator, operator, 'abc');
    const without = ev(indicator, operator, undefined);
    assert.equal(withBad.verdict, without.verdict);
    assert.equal(withBad.pass, without.pass);
  });
}

// ── 6. 0 과 음수는 값이다 ──
test('PriceChange — 글자 \'-3\' 은 -3 이다 (0 으로도 기본값으로도 바뀌지 않는다)', () => {
  assert.equal(ev('PriceChange', '>=', '-3').expected, '>= -3');
});
test("MACD — 글자 '0' 은 0 이다", () => {
  assert.equal(ev('MACD', '>=', '0').expected, '히스토그램 >= 0');
});

// ── 7. 소스 앵커 — 평가기가 정본을 쓰는지 ──
test('engine.ts 가 기준값 정본을 import 한다', () => {
  const src = readFileSync(resolve(ROOT, 'src/lib/autotrade/engine.ts'), 'utf8');
  const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.match(code, /conditionThreshold/, '정본을 부르지 않는다');
  assert.doesNotMatch(
    code,
    /typeof value === 'number' && Number\.isFinite\(value\) \? value :/,
    '기준값을 지표 기본값으로 갈아치우는 옛 읽기가 남아 있다',
  );
});
