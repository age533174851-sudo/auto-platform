// scripts/test-displayed-price.mjs
//
// `readDisplayedPrice` — **화면 글자를 수로 읽는다**.
//
// 아래 기대값은 추측이 아니라 `fmtStatPrice`를 실제로 돌려 받은 글자다:
//
//   3000        → "3,000.00"       Number() = NaN   ← 깨지던 자리
//   60000       → "60,000.00"      Number() = NaN   ← 깨지던 자리
//   150         → "150.0000"       Number() = 150   (구분자가 없어 통과했다)
//   0.00001234  → "0.00001234"     Number() = 0.00001234
//   1234567.89  → "1,234,567.89"   Number() = NaN
//
// 이 시험이 못 박는 것은 두 가지다:
//   ① 구분자가 붙은 글자를 **그 수로** 읽는다 (false negative를 없앤다)
//   ② 그 밖의 글자는 **못 읽은 것**이다 — 0으로도, 다른 수로도 읽지 않는다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDisplayedPrice } from './probe/lib/displayedPrice.mjs';

test('fmtStatPrice 가 적은 글자를 그 수로 읽는다', () => {
  assert.equal(readDisplayedPrice('3,000.00'), 3000);
  assert.equal(readDisplayedPrice('60,000.00'), 60000);
  assert.equal(readDisplayedPrice('150.0000'), 150);
  assert.equal(readDisplayedPrice('0.00001234'), 0.00001234);
  assert.equal(readDisplayedPrice('1,234,567.89'), 1234567.89);
  assert.equal(readDisplayedPrice('  3,000.00  '), 3000, '앞뒤 공백은 글자가 아니다');
  assert.equal(readDisplayedPrice('-1,250.50'), -1250.5);
});

test('★ 못 읽은 글자를 0이나 다른 수로 읽지 않는다', () => {
  for (const bad of [
    '—',            // fmtStatPrice 가 값이 없을 때 적는 글자
    '',
    '   ',
    'abc',
    '3,000.00x',    // 꼬리가 붙었다
    '$3,000.00',    // 통화 기호가 붙었다
    '3,00.00',      // 묶음이 3자리가 아니다
    '1,23,456',     // 묶음이 틀렸다
    '1e3',          // 지수 표기는 이 화면이 적지 않는다
    '0x10',
    'Infinity',
    'NaN',
    ',000',
    '3,000,',
  ]) {
    assert.equal(readDisplayedPrice(bad), null, `읽지 못해야 한다: ${JSON.stringify(bad)}`);
  }
});

test('★ 문자열이 아닌 것도 못 읽은 것이다', () => {
  for (const bad of [null, undefined, 3000, ['3,000.00'], {}, true, NaN]) {
    assert.equal(readDisplayedPrice(bad), null, `읽지 못해야 한다: ${JSON.stringify(bad) ?? String(bad)}`);
  }
});
