// 못 읽은 시각이 화면에 **신선도 주장**이 되지 않는다.
//
// 왜 이 자리가 위험한가
// ─────────────────────
// `formatNewsDate`·`formatRelativeTime` 은 읽지 못한 시각을 전부
// **'방금 전'** 으로 적었다. 그래서 시각이 깨진 뉴스가 목록에서 **가장 새
// 소식처럼** 보이고, 일지 리뷰의 최고·최악 거래가 **방금 일어난 일**로
// 읽혔다. 둘 다 사용자가 판단에 쓰는 문장이다.
//
// 더 나쁜 두 가지도 있었다 — `true` 와 `[1]` 은 '방금 전'도 아니고
// **"1월 1일"** 이라는 진짜처럼 보이는 날짜가 됐다(1970년).
//
// 실측(main 9ba32c72 에서 이 두 함수를 직접 호출):
//   undefined·null·''·'abc'·'내일'·{}·[]·NaN·Infinity → '방금 전'  (9종)
//   true·[1]                                        → '1월 1일'   (2종)
//   정상 ISO → '3시간 전' · 10초 전 → '방금 전'       (이 둘은 맞다)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import ts from 'typescript';

const require_ = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '..');
const SRC = resolve(root, 'src/lib/format.ts');

const code = readFileSync(SRC, 'utf8');
const out = ts.transpileModule(code, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName: SRC,
}).outputText;
const mod = { exports: {} };
new Function('require', 'module', 'exports', out)(require_, mod, mod.exports);
const { formatNewsDate, formatRelativeTime, displayTimeMsOrNull, TIME_UNKNOWN_TEXT } = mod.exports;

/** 주석을 뺀 소스 — 앵커가 주석에 걸리지 않게 한다 */
const stripped = code
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');

const UNREADABLE = [
  undefined, null, '', '   ', '\t', 'abc', '내일', '어제쯤',
  {}, [], [1], ['2026-12-12'], true, false, NaN, Infinity, -Infinity,
  () => 0,
  // 유한해도 `Date` 가 표현하지 못하는 수 (±8.64e15ms 밖).
  // 이것이 빠져 있던 동안 두 함수가 영문 "Invalid Date" 와 "방금 전"을 적었다.
  8640000000000001, -8640000000000001,
  Number.MAX_VALUE, -Number.MAX_VALUE,
  new Date(8640000000000001),
];

// `Date` 가 표현하는 시각의 경계. **이 값은 읽혀야 한다** —
// 범위 가드가 넓어져 멀쩡한 시각까지 "확인 불가"가 되는 것을 잡는다.
const IN_RANGE_EDGE = [8640000000000000, -8640000000000000, 0];

test('전제: 읽지 못한 시각을 적는 말이 "방금 전"이 아니다', () => {
  assert.equal(typeof TIME_UNKNOWN_TEXT, 'string');
  assert.ok(TIME_UNKNOWN_TEXT.length > 0);
  assert.notEqual(TIME_UNKNOWN_TEXT, '방금 전');
  assert.ok(!/방금/.test(TIME_UNKNOWN_TEXT), `신선도를 암시한다: ${TIME_UNKNOWN_TEXT}`);
});

test('못 읽은 시각은 두 함수 모두 "확인 불가"로 적는다', () => {
  for (const v of UNREADABLE) {
    const a = formatNewsDate(v);
    const b = formatRelativeTime(v);
    assert.equal(a, TIME_UNKNOWN_TEXT, `formatNewsDate(${JSON.stringify(v)}) = ${a}`);
    assert.equal(b, TIME_UNKNOWN_TEXT, `formatRelativeTime(${JSON.stringify(v)}) = ${b}`);
  }
});

test('못 읽은 시각이 "방금 전"이 되지 않는다', () => {
  for (const v of UNREADABLE) {
    assert.notEqual(formatNewsDate(v), '방금 전', JSON.stringify(v));
    assert.notEqual(formatRelativeTime(v), '방금 전', JSON.stringify(v));
  }
});

test('true·[1] 이 1970년 날짜로 둔갑하지 않는다', () => {
  // `new Date(true)` 는 1970-01-01, `new Date([1])` 도 날짜가 된다.
  // 둘 다 "1월 1일"로 보였다 — 진짜처럼 보이는 가짜가 '방금 전'보다 나쁘다.
  for (const v of [true, [1], 1, 0]) {
    const a = formatNewsDate(v);
    if (v === 1 || v === 0) continue;   // 수는 epoch ms 로 읽는다(아래 시험)
    assert.ok(!/월\s*\d+일/.test(a), `${JSON.stringify(v)} 가 날짜가 됐다: ${a}`);
  }
});

test('정본이 글자·수·Date 만 시각으로 읽는다', () => {
  const iso = '2026-12-12T03:04:05.000Z';
  assert.equal(displayTimeMsOrNull(iso), Date.parse(iso));
  assert.equal(displayTimeMsOrNull(` ${iso} `), Date.parse(iso), '앞뒤 공백은 사람이 넣는다');
  assert.equal(displayTimeMsOrNull(new Date(iso)), Date.parse(iso), 'Date 객체도 받는다');
  assert.equal(displayTimeMsOrNull(1_700_000_000_000), 1_700_000_000_000, 'epoch ms 는 수다');
  for (const v of [true, false, {}, [], [1], NaN, Infinity, 'abc', '', null, undefined]) {
    assert.equal(displayTimeMsOrNull(v), null, `displayTimeMsOrNull(${JSON.stringify(v)})`);
  }
  assert.equal(displayTimeMsOrNull(new Date('abc')), null, '읽을 수 없는 Date 도 null');
});

test('읽은 시각은 예전과 똑같이 적는다 (회귀 가드)', () => {
  const now = Date.now();
  assert.equal(formatRelativeTime(new Date(now - 10_000).toISOString()), '방금 전',
    '진짜 방금을 "확인 불가"로 바꾸면 안 된다');
  assert.equal(formatRelativeTime(new Date(now - 5 * 60_000).toISOString()), '5분 전');
  assert.equal(formatRelativeTime(new Date(now - 3 * 3600_000).toISOString()), '3시간 전');
  assert.equal(formatRelativeTime(new Date(now - 2 * 86400_000).toISOString()), '2일 전');
  const far = formatRelativeTime(new Date(now - 30 * 86400_000).toISOString());
  assert.ok(/월/.test(far) && far !== TIME_UNKNOWN_TEXT, `오래된 것은 날짜로 적는다: ${far}`);
  const d = formatNewsDate(new Date(now - 3 * 3600_000).toISOString());
  assert.ok(/월/.test(d) && d !== TIME_UNKNOWN_TEXT, `정상 시각이 확인 불가가 됐다: ${d}`);
});

test('★ 배선 — 두 함수가 제 나름의 시각 읽기로 되돌아가지 않는다', () => {
  assert.ok(stripped.includes('export function displayTimeMsOrNull'), '정본이 없다');
  assert.ok(stripped.includes('export const TIME_UNKNOWN_TEXT'), '확인 불가 문구가 없다');
  // 못 읽은 것을 '방금 전'으로 적던 그 세 줄
  assert.ok(!/if \(!value\) return '방금 전'/.test(stripped),
    "빈 값을 다시 '방금 전'으로 적는다");
  assert.ok(!/Number\.isFinite\(d\.getTime\(\)\)/.test(stripped),
    '함수 안에서 다시 시각을 접는다');
  assert.ok(!/catch \{\s*return '방금 전';/.test(stripped),
    "catch 가 다시 '방금 전'을 적는다");
  // '방금 전'은 **읽은 시각이 1분 안일 때만** 남아야 한다
  const occurrences = (stripped.match(/'방금 전'/g) || []).length;
  assert.equal(occurrences, 1, `'방금 전' 이 ${occurrences}곳에 있다 — 1곳(diffSec < 60)이어야 한다`);
});

test('★ 배선 — 화면 세 곳이 이 함수들을 그대로 쓴다', () => {
  const pages = [
    ['src/components/pages/NewsPage.tsx', 'formatNewsDate'],
    ['src/components/NewsDetailModal.tsx', 'formatNewsDate'],
    ['src/components/pages/JournalReviewPage.tsx', 'formatRelativeTime'],
  ];
  for (const [rel, fn] of pages) {
    const src = readFileSync(resolve(root, rel), 'utf8');
    assert.ok(src.includes(`from '@/lib/format'`), `${rel} 가 정본을 import 하지 않는다`);
    assert.ok(src.includes(fn + '('), `${rel} 가 ${fn} 을 부르지 않는다`);
    assert.ok(!/new Date\([^)]*\)\.toLocaleString/.test(src),
      `${rel} 가 제 나름대로 시각을 서식한다`);
  }
});

test('★ Date 범위 밖의 수를 시각으로 읽지 않는다 (경계는 읽는다)', () => {
  // 유한하다고 다 시각이 아니다. 범위 밖이면 `new Date(v).getTime()` 이 NaN 이라
  // 그대로 돌려주면 화면에 영문 "Invalid Date" 가 찍히거나 "방금 전"이 된다.
  for (const v of [8640000000000001, -8640000000000001, Number.MAX_VALUE, -Number.MAX_VALUE]) {
    assert.equal(displayTimeMsOrNull(v), null, `범위 밖 ${v} 가 시각으로 읽혔다`);
    assert.equal(formatNewsDate(v), TIME_UNKNOWN_TEXT, `범위 밖 ${v} 의 날짜 표기`);
    assert.equal(formatRelativeTime(v), TIME_UNKNOWN_TEXT, `범위 밖 ${v} 의 상대 표기`);
    assert.ok(!/Invalid Date/.test(formatNewsDate(v)), '영문 "Invalid Date" 를 화면에 적지 않는다');
    assert.notEqual(formatRelativeTime(v), '방금 전', '범위 밖 수가 "방금 전"이 됐다');
  }
  // 경계 자체는 읽힌다 (과확장 가드). 실측: toLocaleString 이 던지지 않는다.
  for (const v of IN_RANGE_EDGE) {
    assert.equal(displayTimeMsOrNull(v), v, `경계 ${v} 를 막으면 멀쩡한 시각이 사라진다`);
    assert.notEqual(formatNewsDate(v), TIME_UNKNOWN_TEXT, `경계 ${v} 가 확인 불가가 됐다`);
  }
});

test('★ 배선 — 숫자 가지가 범위 검사 없이 값을 그대로 돌려주지 않는다', () => {
  // `return Number.isFinite(value) ? value : null;` 로 되돌아가면 이 시험이 막는다.
  const numBranch = /typeof\s+value\s*===\s*'number'[\s\S]{0,400}?\n  \}/.exec(stripped);
  assert.ok(numBranch, '숫자 가지를 찾지 못했다');
  assert.ok(/new Date\(\s*value\s*\)/.test(numBranch[0]),
    '숫자 가지가 `new Date(value)` 로 범위를 확인하지 않는다');
  assert.ok(!/Number\.isFinite\(\s*value\s*\)\s*\?\s*value/.test(numBranch[0]),
    '숫자 가지가 값을 그대로 돌려준다 — 범위 밖 수가 통과한다');
});
