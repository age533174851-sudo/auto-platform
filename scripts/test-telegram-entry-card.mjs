// 「매수 완료」 카드가 통째로 사라지던 것
//
// `entryCard` 의 유일한 호출부는 `src/app/api/webhook/tradingview/route.ts:649`
// 이고, TradingView 가 보낸 JSON 본문을 거의 그대로 넘긴다:
//
//   price:  body.price  || 0
//   amount: body.amount || 0
//   pnlPct: body.pnlPct            ← 가공 없음
//
// 타입은 `number` 라고 적혀 있지만 런타임에는 외부가 보낸 무엇이든 올 수 있다.
// `pnlPct` 가 수가 아니면 `p.pnlPct.toFixed(2)` 가 **TypeError** 를 던지고,
// 그 호출부는 블록 전체를 `catch {}` (route.ts:662) 로 감싸고 있어서 예외가
// 삼켜진다 — **카드가 통째로 사라지고 로그도 남지 않는다.**
//
// main c4c1ae1e 에서 실제로 잰 값:
//
//   사례         | 결과
//   -------------|---------------------------------------------
//   정상         | 체결가=50,000 · 금액=100,000원 · 수익률=+5.20%
//   pnlPct "5.2" | 💥 TypeError: p.pnlPct.toFixed is not a function
//   pnlPct true  | 💥 TypeError: p.pnlPct.toFixed is not a function
//   pnlPct {}    | 💥 TypeError: p.pnlPct.toFixed is not a function
//   pnlPct []    | 💥 TypeError: p.pnlPct.toFixed is not a function
//   price "abc"  | 체결가=abc · 금액=100,000원
//   amount {}    | 체결가=50,000 · 금액=[object Object]원
//   price true   | 체결가=true · 금액=100,000원
//
// 수 판정은 저장소 정본 하나(`closeEvidence.positionAmountOrNull`)를 쓴다 —
// 같은 판정을 또 한 벌 만들지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function load(abs, cache = new Map()) {
  if (cache.has(abs)) return cache.get(abs).exports;
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  cache.set(abs, mod);
  const req = (spec) => {
    if (!spec.startsWith('@/') && !spec.startsWith('.')) return require(spec);
    const base = spec.startsWith('@/')
      ? path.join(ROOT, 'src', spec.slice(2))
      : path.resolve(path.dirname(abs), spec);
    for (const ext of ['', '.ts', '.tsx', '/index.ts']) {
      const c = base + ext;
      if (cache.has(c)) return cache.get(c).exports;
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return load(c, cache);
    }
    throw new Error('cannot resolve ' + spec);
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    req, mod, mod.exports, abs, path.dirname(abs));
  return mod.exports;
}

const { entryCard } = load(path.join(ROOT, 'src/lib/notify/telegram.ts'));

/** 라우트(route.ts:649-659)가 넘기는 모양 그대로 */
const fromBody = (body) => entryCard({
  symbol: body.symbol || body.asset || '?',
  side: body.side === 'sell' ? '매도' : '매수',
  price: body.price || 0,
  amount: body.amount || 0,
  leverage: body.leverage,
  mode: '모의',
  pnlPct: body.pnlPct,
  connectionId: body.connectionId,
});

const BASE = { symbol: 'BTCUSDT', price: 50000, amount: 100000 };
const field = (text, re) => (re.exec(text) || [])[1];

// ── 던지지 않는다 (카드가 사라지지 않는다) ──────────────────────
for (const [label, pnlPct] of [
  ['문자열 "5.2"', '5.2'], ['true', true], ['객체 {}', {}], ['배열 []', []],
  ['빈 문자열', ''], ['NaN', NaN], ['Infinity', Infinity],
]) {
  test(`pnlPct 가 ${label} 여도 카드를 만든다`, () => {
    let card;
    assert.doesNotThrow(() => { card = fromBody({ ...BASE, pnlPct }); });
    assert.match(card.text, /매수 신호 기록/);
    assert.doesNotMatch(card.text, /(?:매수|매도) 완료/);
    assert.match(card.text, /체결·포지션 생성 미확인/);
    assert.equal(card.buttons.length, 2, '버튼도 그대로 붙는다');
  });
}

test('읽을 수 있는 숫자 문자열은 살려서 적는다 — 전에는 여기서 터졌다', () => {
  // `positionAmountOrNull` 의 계약: 십진 문자열은 읽는다. 그래서 TradingView 가
  // `"pnlPct": "5.2"` 로 보내도 **카드가 사라지지 않고 올바른 값이 적힌다.**
  assert.equal(field(fromBody({ ...BASE, pnlPct: '5.2' }).text, /수익률: <b>(.*)<\/b>/), '+5.20%');
  assert.equal(field(fromBody({ ...BASE, price: '50000' }).text, /입력가: (.*)/), (50000).toLocaleString());
});

test('정말 못 읽는 pnlPct 는 「확인 불가」로 적는다 — 0% 로 적지 않는다', () => {
  for (const pnlPct of ['abc', true, {}, [], '', NaN]) {
    const t = fromBody({ ...BASE, pnlPct }).text;
    assert.equal(field(t, /수익률: <b>(.*)<\/b>/), '확인 불가', `pnlPct=${JSON.stringify(pnlPct)}`);
    assert.doesNotMatch(t, /수익률: <b>[+-]?0\.00%/);
  }
});

test('pnlPct 를 아예 안 보내면 수익률 줄 자체가 없다 (기존 동작)', () => {
  assert.doesNotMatch(fromBody({ ...BASE }).text, /수익률/);
});

test('정상 pnlPct 는 그대로 적는다 (기존 동작)', () => {
  assert.equal(field(fromBody({ ...BASE, pnlPct: 5.2 }).text, /수익률: <b>(.*)<\/b>/), '+5.20%');
  assert.equal(field(fromBody({ ...BASE, pnlPct: -3 }).text, /수익률: <b>(.*)<\/b>/), '-3.00%');
});

// ── 체결가·금액: 쓰레기를 그대로 베끼지 않는다 ──────────────────
test('체결가가 수가 아니면 「확인 불가」 — "abc" 를 그대로 적지 않는다', () => {
  for (const price of ['abc', true, {}, []]) {
    const t = fromBody({ ...BASE, price }).text;
    assert.equal(field(t, /입력가: (.*)/), '확인 불가', `price=${JSON.stringify(price)}`);
  }
});

test('금액이 수가 아니면 「확인 불가」 — [object Object] 를 적지 않는다', () => {
  const t = fromBody({ ...BASE, amount: {} }).text;
  assert.equal(field(t, /입력 금액: (.*)/), '확인 불가');
  assert.doesNotMatch(t, /\[object Object\]/);
});

test('정상 체결가·금액은 그대로 적는다 (기존 동작)', () => {
  const t = fromBody({ ...BASE }).text;
  assert.equal(field(t, /입력가: (.*)/), (50000).toLocaleString());
  assert.equal(field(t, /입력 금액: (.*)/), `${(100000).toLocaleString()}원`);
});

test('본문이 값을 안 보내면 라우트가 0 을 넣으므로 0 으로 적는다 (기존 동작)', () => {
  // `body.price || 0` 은 라우트의 선택이다 — 이 시험은 그 선택을 고정한다.
  const t = fromBody({ symbol: 'BTCUSDT' }).text;
  assert.equal(field(t, /입력가: (.*)/), '0');
  assert.equal(field(t, /입력 금액: (.*)/), '0원');
});

test('판정은 저장소 정본 하나를 쓴다 — 사본이 없다', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/notify/telegram.ts'), 'utf8');
  assert.match(src, /positionAmountOrNull/, '정본을 수입해야 한다');
  assert.doesNotMatch(src, /Number\.isFinite\(\s*Number\(/, '지역 수 판정 사본을 만들지 않는다');
});
