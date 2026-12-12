// scripts/test-futures-net-qty-display.mjs
//
// **현물·선물 비교 화면이 숏을 롱으로 적고, 못 읽은 선물을 「없음」으로 적었다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// `BottomDock` 의 `CombinedTab` 은 선물 순수량을
// `Number(p.amount) || 0` 의 합으로 냈다. 그런데:
//
//   - Binance `getFuturesPositions` 는 `amount: Math.abs(amt)` 를 보낸다 —
//     방향은 `side` 에만 있다. 숏 0.10 → 화면 "LONG 0.10", 현물 0.15 와
//     더한 「총 순노출」 +0.25 (실제 +0.05).
//   - 수량을 못 읽은 줄(`NaN`)·Gate 조회 실패(`positionsReadable:false`, 빈 목록)
//     → 0 → 화면 「선물 포지션 없음」.
//
// 판단은 `futuresNetQtyOf` 한 곳이 하고, 이 시험은 ①막혀야 할 것이 막히는지
// ②**정상값이 막히지 않는지**(거짓 「확인 불가」) ③화면이 사본으로 되돌아가지
// 않았는지를 본다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');

const cache = new Map();
const pick = (b) => existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts';
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const r = (s) => s.startsWith('@/') ? load(pick(resolve(ROOT, 'src', s.slice(2))))
    : s.startsWith('.') ? load(pick(resolve(dirname(file), s))) : require(s);
  new Function('require', 'module', 'exports', '__dirname', js)(r, mod, mod.exports, dirname(file));
  cache.set(file, mod.exports);
  return mod.exports;
}

const HELPER = resolve(ROOT, 'src/lib/markets/futuresNetQty.ts');
const net = (acct, sym = 'BTCUSDT') => load(HELPER).futuresNetQtyOf(acct, sym);
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-12;

// 예전 화면 식 — 무엇이 틀렸는지 기록으로 남긴다.
const OLD = (acct, id = 'BTCUSDT') => {
  const positions = Array.isArray(acct?.positions) ? acct.positions : [];
  return acct == null ? null : positions.filter((p) => String(p.symbol) === id)
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
};

// Binance 라우트가 실제로 싣는 모양: 절댓값 수량 + side.
const bnShort = { symbol: 'BTCUSDT', side: 'SHORT', amount: 0.1, entryPrice: 60000, liquidationPrice: 90000 };
const bnLong = { symbol: 'BTCUSDT', side: 'LONG', amount: 0.3, entryPrice: 60000, liquidationPrice: 30000 };
// Gate 라우트: 부호 있는 수량 + side.
const gtShort = { symbol: 'BTCUSDT', side: 'SHORT', amount: -0.1, entryPrice: 60000, liquidationPrice: null };

test('예전 식은 Binance 숏을 롱으로 더했다 (기록)', () => {
  eqNum(OLD({ positions: [bnShort] }), 0.1);
  eqNum(OLD({ positions: [{ ...bnShort, amount: NaN }] }), 0);
  eqNum(OLD({ positionsReadable: false, positions: [] }), 0);
});
function eqNum(a, b) { assert.ok(near(a, b), `${a} ≠ ${b}`); }

test('★ Binance 숏(절댓값 수량)은 음수다', () => {
  assert.ok(near(net({ positions: [bnShort] }), -0.1), String(net({ positions: [bnShort] })));
});

test('★ Gate 숏(부호 있는 수량)도 음수다 — 부호를 두 번 뒤집지 않는다', () => {
  assert.ok(near(net({ positionsReadable: true, positions: [gtShort] }), -0.1));
});

test('롱은 양수 · 양방향 모드는 순수량', () => {
  assert.ok(near(net({ positions: [bnLong] }), 0.3));
  assert.ok(near(net({ positions: [bnLong, bnShort] }), 0.2));
});

test('조회는 됐고 그 종목이 없으면 0 — 거짓 「확인 불가」를 내지 않는다', () => {
  assert.equal(net({ positions: [] }), 0);
  assert.equal(net({ positionsReadable: true, positions: [] }), 0);
  assert.equal(net({ positions: [{ ...bnShort, symbol: 'ETHUSDT' }] }), 0);
  assert.ok(near(net({ positions: [bnShort] }, 'btcusdt'), -0.1));
});

test('★ 수량을 못 읽은 줄이 있으면 null — 0 이 아니다', () => {
  for (const bad of [NaN, null, undefined, '', '   ', true, [0.1], {}, '0x10', 'N/A', Infinity]) {
    assert.equal(net({ positions: [{ ...bnShort, amount: bad }] }), null,
      `amount=${String(bad)} 를 수량으로 읽었다`);
    assert.equal(net({ positions: [bnLong, { ...bnShort, amount: bad }] }), null,
      `amount=${String(bad)} 줄을 빼고 일부만 더했다`);
  }
});

test('★ 포지션 조회 실패는 null — 「없음」이 아니다', () => {
  for (const acct of [null, undefined, 'x', 1, {}, { positions: null }, { positions: 'x' },
                      { positionsReadable: false, positions: [] },
                      { positionsReadable: false, positions: [bnShort] }]) {
    assert.equal(net(acct), null, `${JSON.stringify(acct)} 를 읽었다고 했다`);
  }
});

test('★ 종목을 못 읽은 줄은 찾는 종목일 수 있다', () => {
  for (const sym of [null, undefined, '', '  ', 123, {}]) {
    assert.equal(net({ positions: [{ ...bnShort, symbol: sym }] }), null);
  }
  assert.equal(net({ positions: [null] }), null);
  assert.equal(net({ positions: ['BTCUSDT -1'] }), null);
});

test('★ 방향을 확정하지 못하면 null — 롱으로 치지 않는다', () => {
  // side 없음 + 절댓값 → 부호가 지워진 것일 수 있다. derivePosition 은 이것을 LONG(sign)
  // 으로 본다 — 여기서는 청산가가 반대(숏 모양)라 sideKnown=false 가 된다.
  assert.equal(net({ positions: [{ symbol: 'BTCUSDT', amount: 0.1, entryPrice: 60000, liquidationPrice: 90000 }] }), null);
  // 필드가 LONG 인데 수량이 음수 — 진짜 모순
  assert.equal(net({ positions: [{ ...bnLong, amount: -0.3 }] }), null);
  // side 도 부호도 없는 0 이 아닌 수량은 없다 — 0 은 방향과 무관하게 0
  assert.equal(net({ positions: [{ symbol: 'BTCUSDT', amount: 0 }] }), 0);
});

test('어느 종목인지 모르면 null', () => {
  for (const s of ['', '  ', null, undefined]) {
    assert.equal(load(HELPER).futuresNetQtyOf({ positions: [] }, s), null);
  }
});

// ── 화면이 사본으로 되돌아가지 않았는가 ──
const stripComments = (s) => s.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('★ BottomDock 은 정본을 부르고, 예전 합계 식이 없다', () => {
  const code = stripComments(readFileSync(resolve(ROOT, 'src/components/terminal/BottomDock.tsx'), 'utf8'));
  assert.match(code, /futuresNetQtyOf\(\s*acct\s*,\s*symbol\.id\s*\)/,
    'CombinedTab 이 futuresNetQtyOf(acct, symbol.id) 를 부르지 않는다');
  assert.doesNotMatch(code, /Number\(p\.amount\)\s*\|\|\s*0/,
    'BottomDock 에 Number(p.amount) || 0 합계가 남아 있다');
});
