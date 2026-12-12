// scripts/test-tpsl-price-canon.mjs
//
// **손절·익절 가격을 읽는 규칙이 이 저장소에서 하나인가.**
//
// `src/lib/trading/tpslEdit.ts` 는 파일 주석에 "`readTpslEditValue` 가 본문
// 칸에 쓰는 것과 **같은 규칙**을 여기서도 쓴다 — 규칙이 칸마다 다르면
// 언젠가 갈린다" 고 적어 두었다. 그런데 두 함수가 각각 `Number(v)` 를
// 쓰고 있었고, `Number` 는 진법 표기를 수로 돌려준다. 그래서 같은 「가격」
// 질문에 이 파일과 `barPrice`(`trading/candleSeries.ts`)가 다르게 답했다.
//
// main 9568d19a 에서 `/api/paper/modify` 를 직접 돌려 잰 값 (LONG · 진입가 100):
//
//   `stopLoss: '16'`      → 200 · 저장된 stop_loss 16   ← 사용자가 적은 값
//   `stopLoss: '0x10'`    → 200 · 저장된 stop_loss 16   ← 적지 않은 값이 손절가가 된다
//   `stopLoss: '0b10000'` → 200 · 저장된 stop_loss 16
//   `stopLoss: '0o20'`    → 200 · 저장된 stop_loss 16
//   (같은 `'0x10'` 을 `barPrice` 는 null 로 거부한다)
//
// 이 시험은 **세 함수를 같은 입력으로 나란히 돌려** 답이 갈리면 빨강이 된다.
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
  const req = (n) =>
    n.startsWith('@/') ? load(pick(resolve(ROOT, 'src', n.slice(2))))
    : n.startsWith('.') ? load(pick(resolve(dirname(file), n)))
    : Module.createRequire(file)(n);
  new Function('require', 'module', 'exports', '__dirname', js)(req, { exports }, exports, dirname(file));
  return exports;
}
const tpsl = load(resolve(ROOT, 'src/lib/trading/tpslEdit.ts'));
const candles = load(resolve(ROOT, 'src/lib/trading/candleSeries.ts'));
const { tpslPriceOrNull, readTpslEditValue } = tpsl;
const { barPrice } = candles;

// BottomDock serializes this result before POST /api/paper/modify. A client
// conversion can erase the rejected spelling before the server sees it.
for (const field of ['stopLoss', 'takeProfit']) {
  for (const raw of ['0x10', '0X10', '0b10000', '0o20']) {
    test(`client ${field}: ${raw} cannot become a numeric request`, () => {
      const built = tpsl.tpslEditBody('P1',
        field === 'stopLoss' ? raw : '16',
        field === 'takeProfit' ? raw : '200');
      assert.equal(built.ok, false);
      assert.equal(built.body, null, 'do not send the other valid field either');
      assert.ok(built.message.includes(field === 'stopLoss' ? '손절' : '익절'));
    });
  }
  for (const raw of ['16', '1.6e1', ' 16 ', '+16']) {
    test(`client ${field}: decimal ${JSON.stringify(raw)} survives JSON`, () => {
      const built = tpsl.tpslEditBody('P1',
        field === 'stopLoss' ? raw : '',
        field === 'takeProfit' ? raw : '');
      assert.equal(built.ok, true);
      const body = JSON.parse(JSON.stringify(built.body));
      assert.deepEqual(body, { positionId: 'P1', [field]: 16 });
      assert.deepEqual(readTpslEditValue(body[field]), { kind: 'SET', price: 16 });
    });
  }
}
test('client blank field stays absent through JSON, while server CLEAR stays explicit', () => {
  const built = tpsl.tpslEditBody('P1', ' \t', '200');
  assert.equal(built.ok, true);
  const body = JSON.parse(JSON.stringify(built.body));
  assert.deepEqual(body, { positionId: 'P1', takeProfit: 200 });
  assert.equal(readTpslEditValue(body.stopLoss).kind, 'KEEP');
  assert.equal(readTpslEditValue(null).kind, 'CLEAR');
});

/** `readTpslEditValue` 가 수로 읽은 값. KEEP·CLEAR·INVALID 는 null */
const readPrice = (v) => {
  const r = readTpslEditValue(v);
  return r.kind === 'SET' ? r.price : null;
};

// ── 1. 진법 표기는 가격이 아니다 ──
// 사용자가 손절 칸에 적을 꼴이 아니고, 거래소도 이렇게 주지 않는다.
for (const [label, raw] of [
  ['16진 0x10', '0x10'], ['16진 대문자 0X10', '0X10'],
  ['2진 0b10000', '0b10000'], ['8진 0o20', '0o20'],
]) {
  test(`${label} 은 가격이 아니다 — tpslPriceOrNull`, () => {
    assert.equal(tpslPriceOrNull(raw), null);
  });
  test(`${label} 은 가격이 아니다 — readTpslEditValue`, () => {
    assert.equal(readTpslEditValue(raw).kind, 'INVALID');
  });
}

// ── 2. 정상 입력은 그대로 통과한다 (거짓 차단을 만들지 않는다) ──
for (const [raw, want] of [
  [16, 16], ['16', 16], ['16.5', 16.5], ['1.6e1', 16], ['1.6E1', 16],
  [' 16 ', 16], ['+16', 16], ['.5', 0.5], ['60000', 60000], [60000.25, 60000.25],
]) {
  test(`${JSON.stringify(raw)} 는 ${want} 로 읽는다`, () => {
    assert.equal(tpslPriceOrNull(raw), want);
    assert.equal(readPrice(raw), want);
  });
}

// ── 3. 0 · 음수 · 수가 아닌 것은 거절한다 (기존 계약) ──
for (const [label, raw] of [
  ['0', 0], ['"0"', '0'], ['"0.00000000"', '0.00000000'], ['"-0"', '-0'],
  ['-5', -5], ['"-5"', '-5'], ['글자 abc', 'abc'], ['true', true],
  ['false', false], ['배열 [16]', [16]], ['객체 {}', {}],
  ['NaN', NaN], ['Infinity', Infinity], ['"Infinity"', 'Infinity'],
  ['공백만', '   '], ['쉼표 1,6', '1,6'], ['퍼센트 16%', '16%'],
]) {
  test(`${label} 은 가격으로 읽지 않는다`, () => {
    assert.equal(tpslPriceOrNull(raw), null);
    assert.equal(readPrice(raw), null);
  });
}

// ── 4. 두 함수가 **같은 규칙**이다 (파일 주석이 약속한 것) ──
// 하나만 고쳐지면 여기서 빨강이 된다.
const SAME = [
  16, '16', '16.5', '1.6e1', ' 16 ', '+16', '.5', 60000,
  0, '0', '-0', -5, '-5', 'abc', true, false, [16], {}, NaN, Infinity,
  '0x10', '0X10', '0b10000', '0o20', '   ', '1,6', '16%', '99.',
];
for (const raw of SAME) {
  test(`같은 규칙: ${JSON.stringify(raw)} — tpslPriceOrNull 과 readTpslEditValue`, () => {
    assert.equal(readPrice(raw), tpslPriceOrNull(raw));
  });
}

// ── 5. 「가격」 묶음이 하나다 — barPrice 와 같은 답을 낸다 ──
// 차트가 거부하는 값이 손절가가 되는 길을 막는다.
for (const raw of SAME) {
  test(`가격 묶음 일치: ${JSON.stringify(raw)} — barPrice 와 tpslPriceOrNull`, () => {
    assert.equal(tpslPriceOrNull(raw), barPrice(raw));
  });
}

// ── 6. KEEP · CLEAR 는 그대로다 (바꾸지 않았다) ──
test('미전달은 KEEP — 그 칸을 건드리지 않는다', () => {
  assert.equal(readTpslEditValue(undefined).kind, 'KEEP');
});
test('null 은 CLEAR — 손절을 지운다', () => {
  assert.equal(readTpslEditValue(null).kind, 'CLEAR');
});
test('빈 문자열도 CLEAR', () => {
  assert.equal(readTpslEditValue('').kind, 'CLEAR');
});

// ── 7. 소스 앵커 — 수 읽기가 한 곳인가 ──
test('tpslEdit.ts 가 수 읽기 정본을 쓰고 Number() 를 직접 쓰지 않는다', () => {
  const src = readFileSync(resolve(ROOT, 'src/lib/trading/tpslEdit.ts'), 'utf8');
  const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.match(code, /positionAmountOrNull/, '정본을 부르지 않는다');
  assert.doesNotMatch(code, /Number\(\s*v\s*\)/, '수를 직접 읽는 자리가 남아 있다');
});
