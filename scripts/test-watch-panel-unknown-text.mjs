// scripts/test-watch-panel-unknown-text.mjs
//
// **감시줄이 못 읽은 값을 0으로 적지 않는다.**
//
// `fmtPrice`는 이미 `null`을 `'—'`로 적는데, WatchPanel 이 `?? 0`을 붙여
// 그것을 덮고 있었다. 실측한 문장:
//
//   손절선 0.00 · 최고 0.00 · −null%     ← 세 값을 전부 모를 때
//   0.00 이상일 때                       ← 예약 트리거를 모를 때
//
// "손절선 0.00"은 손절이 0원에 걸려 있다로, "0.00 이상일 때"는 지금 당장
// 발동한다로 읽힌다. `direction`이 null 일 때 '이하'를 지어내는 것도 같다.
//
// 이 시험은 **화면이 찍는 문장을 소스에서 뽑아 실제 `fmtPrice`로 평가**한다.
// 문구를 바꾸는 것은 자유지만 "모름"이 "0"이 되는 순간 빨개진다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import ts from 'typescript';

const require_ = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '..');
const PANEL = resolve(root, 'src/components/terminal/WatchPanel.tsx');

const cache = new Map();
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const out = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React } }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const req = (p) => {
    if (p.startsWith('@/')) return load(resolve(root, 'src', p.slice(2) + '.ts'));
    if (p.startsWith('.')) {
      for (const ext of ['.ts', '.tsx', '/index.ts']) {
        try { return load(resolve(dirname(file), p + ext)); } catch { /* 다음 확장자 */ }
      }
      throw new Error('못 찾음 ' + p);
    }
    return require_(p);
  };
  new Function('exports', 'module', 'require', out)(mod.exports, mod, req);
  cache.set(file, mod.exports);
  return mod.exports;
}

const { fmtPrice } = load(resolve(root, 'src/components/terminal/theme.ts'));
const panel = readFileSync(PANEL, 'utf8');
const stripped = panel
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');

/** 감시줄 본문 표현식을 소스에서 뽑는다 — 모양이 바뀌어도 따라간다 */
function rowExpr() {
  const lines = stripped.split('\n');
  const end = lines.findIndex(l => l.includes('{w.qty != null'));
  assert.ok(end > 0, '감시줄 표현식의 끝(w.qty 줄)을 찾지 못했다');
  // 같은 줄 모양이 위쪽 칩(`'트레일링' : '예약'`)에도 있다. **마지막 것**을
  // 잡아야 금액을 적는 본문이다 — 처음 것을 잡으면 칩을 평가하게 된다.
  let start = -1;
  for (let i = 0; i < end; i += 1) {
    if (lines[i].includes("{w.kind === 'TRAILING'")) start = i;
  }
  assert.ok(start >= 0, "감시줄 표현식을 찾지 못했다 (w.kind === 'TRAILING')");
  const body = lines.slice(start, end).join('\n').trim();
  assert.ok(body.startsWith('{') && body.endsWith('}'), `표현식 모양이 예상과 다르다: ${body.slice(0, 60)}`);
  return body.slice(1, -1);
}
const EXPR = rowExpr();
const render = (w) => new Function('w', 'fmtPrice', 'return (' + EXPR + ')')(w, fmtPrice);

const TRAIL = { kind: 'TRAILING', stopPrice: null, highWater: null, trailPct: null };
const RESERVED = { kind: 'RESERVED', triggerPrice: null, direction: null };

test('전제: 정본 fmtPrice 는 모름을 0 으로 적지 않는다', () => {
  for (const v of [null, undefined, NaN]) assert.equal(fmtPrice(v), '—', `fmtPrice(${String(v)})`);
  assert.equal(fmtPrice(0), '0.00', '진짜 0 은 0 으로 적는다');
});

test('★ 추적손절 — 못 읽은 손절선·최고가를 0 으로 적지 않는다', () => {
  const s = render(TRAIL);
  assert.ok(!/0\.00/.test(s), `모름이 0.00 이 됐다: ${s}`);
  assert.ok(!/null|undefined|NaN/.test(s), `영문 null 류가 노출됐다: ${s}`);
  assert.ok(s.includes('—'), `모름 표시(—)가 없다: ${s}`);
});

test('★ 추적손절 — 한 칸만 모를 때 그 칸만 모름으로 적는다', () => {
  const onlyStop = render({ ...TRAIL, highWater: 51000, trailPct: 5 });
  assert.ok(/51,000\.00/.test(onlyStop), `읽은 최고가가 사라졌다: ${onlyStop}`);
  assert.ok(!/손절선 0\.00/.test(onlyStop), `못 읽은 손절선이 0 이 됐다: ${onlyStop}`);
  const onlyHigh = render({ ...TRAIL, stopPrice: 48000, trailPct: 5 });
  assert.ok(/48,000\.00/.test(onlyHigh), `읽은 손절선이 사라졌다: ${onlyHigh}`);
  assert.ok(!/최고 0\.00/.test(onlyHigh), `못 읽은 최고가가 0 이 됐다: ${onlyHigh}`);
});

test('★ 추적손절 — 못 읽은 추적폭이 "−null%" 가 되지 않는다', () => {
  const s = render({ ...TRAIL, stopPrice: 48000, highWater: 51000 });
  assert.ok(!/null/.test(s), `−null% 가 그대로다: ${s}`);
  assert.ok(!/−%|- ?%/.test(s), `퍼센트만 남아 빈 값으로 보인다: ${s}`);
});

test('★ 예약 — 못 읽은 트리거가 "0.00 이상일 때" 가 되지 않는다', () => {
  const s = render({ ...RESERVED, direction: 'above' });
  assert.ok(!/0\.00/.test(s), `모르는 트리거가 0.00 이 됐다 — 즉시 발동으로 읽힌다: ${s}`);
  // **한 칸이라도 모르면 조건 자체를 적지 않는다.** `— 이상일 때`는 거짓은
  // 아니지만 조건처럼 읽힌다 — 가격을 모르면 비교할 것이 없다.
  assert.ok(!/이상|이하/.test(s), `가격을 모르는데 비교 조건을 적었다: ${s}`);
});

test('★ 예약 — 모르는 방향을 "이하" 로 지어내지 않는다', () => {
  const s = render({ ...RESERVED, triggerPrice: 50000 });
  assert.ok(!/이하/.test(s), `방향을 모르는데 '이하'를 적었다: ${s}`);
  assert.ok(!/이상/.test(s), `방향을 모르는데 '이상'을 적었다: ${s}`);
});

test('읽은 값은 예전과 똑같이 적는다 (회귀 가드)', () => {
  const t = render({ kind: 'TRAILING', stopPrice: 48000, highWater: 51000, trailPct: 5 });
  assert.equal(t, '손절선 48,000.00 · 최고 51,000.00 · −5%');
  const up = render({ kind: 'RESERVED', triggerPrice: 50000, direction: 'above' });
  assert.equal(up, '50,000.00 이상일 때');
  const down = render({ kind: 'RESERVED', triggerPrice: 50000, direction: 'below' });
  assert.equal(down, '50,000.00 이하일 때');
});

test('★ 배선 — 이 파일이 fmtPrice 에 `?? 0` 을 다시 붙이지 않는다', () => {
  const bad = stripped.match(/fmtPrice\(\s*w\.\w+\s*\?\?\s*0\s*\)/g) || [];
  assert.deepEqual(bad, [], `못 읽은 값을 0 으로 바꿔 넘기는 자리가 생겼다: ${bad.join(' · ')}`);
});

test('★ 배선 — 같은 파일의 "확인 주기 미상" 선례가 살아 있다', () => {
  // 이 파일은 이미 모름을 모름으로 적는 자리가 있었다. 그 선례가 사라지면
  // 이 수정도 같이 뒤집힌 것이다.
  assert.ok(/interval == null \? '[^']+'/.test(stripped),
    'interval 모름 분기가 사라졌다 — 파일의 기준선이 바뀌었다');
});

test('예약 — 유한한 숫자가 아닌 트리거로 비교 조건을 적지 않는다', () => {
  for (const triggerPrice of [NaN, Infinity, -Infinity, 'bad', '50000', '0x10', true, false, [], [50000], {}]) {
    const s = render({ ...RESERVED, triggerPrice, direction: 'above' });
    assert.equal(s, '예약 조건을 읽지 못했습니다', `잘못된 가격 ${JSON.stringify(triggerPrice)}: ${s}`);
  }
  assert.equal(render({ ...RESERVED, triggerPrice: 0, direction: 'above' }), '0.00 이상일 때');
});

test('예약 — above·below 이외의 방향을 이하로 지어내지 않는다', () => {
  for (const direction of ['sideways', 'ABOVE', '', false, true, [], ['above'], {}, 0]) {
    const s = render({ ...RESERVED, triggerPrice: 50000, direction });
    assert.equal(s, '예약 조건을 읽지 못했습니다', `잘못된 방향 ${JSON.stringify(direction)}: ${s}`);
  }
});

test('추적손절 — 잘못된 추적폭은 퍼센트 문장이 되지 않는다', () => {
  for (const trailPct of [NaN, Infinity, -Infinity, 'bad', '5', true, false, [], [5], {}]) {
    assert.equal(render({ ...TRAIL, stopPrice: 48000, highWater: 51000, trailPct }),
      '손절선 48,000.00 · 최고 51,000.00 · 추적폭 미상', `잘못된 추적폭 ${JSON.stringify(trailPct)}`);
  }
  assert.equal(render({ ...TRAIL, stopPrice: 0, highWater: 0, trailPct: 0 }),
    '손절선 0.00 · 최고 0.00 · −0%');
});
