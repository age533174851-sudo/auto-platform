// scripts/test-econ-event-day-only.mjs
//
// **시각을 받은 적 없는 일정을 「시각을 아는 일정」으로 읽었다.**
//
// `src/lib/risk/eventGuard.ts` 는 고영향 지표 발표 전후 진입을 막는다.
// 그 파일 머리말이 이 함정을 직접 적어 뒀다:
//
//   "시각을 모르고 날짜만 아는 일정 … 회피 창이 ±30분이면 **정확히 발표
//    순간에 진입이 열려 있다** — 회피가 없는 것보다 나쁘다. 있다고 믿기
//    때문이다."
//
// 그래서 `dayOnly` 표시가 있고, 표시가 붙으면 그날(UTC) 전체를 막는다.
// 그런데 그 표시는 `e.dayOnly === true || e.time_known === false` 로만
// 붙었다. **시각 칸이 아예 없는 행**은 어느 쪽도 아니다.
//
// `/api/calendar` 의 Finnhub 경로가 바로 그 모양이다 (route.ts 주석도
// "공급자가 시간을 주지 않았으면 자정으로 채우지 않는다"고 적어 뒀다):
//
//     { date: '2026-12-19', time: null, dateTime: null }   // time_known 없음
//
// 읽기가 이것을 `at = new Date('2026-12-19')` = **그날 0시 UTC** 로 놓고
// `dayOnly=false` 로 둔다. 라우트는 자정을 지어내지 않으려 했는데 한 겹
// 아래에서 자정이 지어진다 — 같은 파일의 두 경로가 갈린 것과 같다.
//
// 2026-12-18 실행 측정 (Date.now 를 12:00Z 로 고정하고 실제 함수 호출):
//
//     받은 일정: 고영향 1건, 날짜 2026-12-18, 시각 없음
//     판정: blocked=false  reason=회피 대상 지표 없음
//
// 이 시험은 **시각을 받은 행은 그대로 점 이벤트로 남는지도** 함께 본다.
// 파일 주석이 경고한 반대쪽 실패 — "없는 값을 '모른다'로 읽으면 기존
// 일정이 전부 하루 종일 회피가 되어 매매가 통째로 멈춘다" — 를 일으키지
// 않는다는 증거다.
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const SRC = 'src/lib/risk/eventGuard.ts';

function loadGuard() {
  const code = readFileSync(resolve(ROOT, SRC), 'utf8');
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    require, mod, mod.exports, resolve(ROOT, SRC), resolve(ROOT, 'src/lib/risk'),
  );
  return mod.exports;
}

const NOW = Date.parse('2026-12-18T12:00:00Z');   // 그날 정오 UTC
const g = loadGuard();

/** Date.now 를 고정하고 실제 판정을 돌린다 */
function judge(rawRows, opts) {
  const read = g.parseCalendarEventsRead(rawRows);
  const real = Date.now;
  Date.now = () => NOW;
  try {
    return { read, verdict: g.checkEventWindow(read.events, opts) };
  } finally {
    Date.now = real;
  }
}

test('시각 칸이 null 인 일정은 그날 전체를 회피한다 (Finnhub 모양)', () => {
  const { read, verdict } = judge([
    { id: 'fh-0', title: '미국 CPI', date: '2026-12-18', time: null, dateTime: null, impact: 'high' },
  ]);
  assert.equal(read.events.length, 1, '일정을 읽긴 해야 한다');
  assert.equal(read.events[0].dayOnly, true, '시각을 받은 적이 없으면 하루 단위여야 한다');
  assert.equal(verdict.blocked, true, `발표 시각을 모르는데 진입이 열려 있다: ${verdict.reason}`);
});

test('시각 칸이 아예 없는 일정도 그날 전체를 회피한다', () => {
  const { read, verdict } = judge([
    { id: 'x', title: 'FOMC', date: '2026-12-18', impact: 'high' },
  ]);
  assert.equal(read.events[0].dayOnly, true);
  assert.equal(verdict.blocked, true, verdict.reason);
});

test('시각을 받은 일정은 점 이벤트 그대로다 — 창 안', () => {
  const { read, verdict } = judge([
    { id: 'y', title: '미국 CPI', date: '2026-12-18', time: '12:10', impact: 'high' },
  ]);
  assert.equal(read.events[0].dayOnly, false, '시각이 있는데 하루 단위로 넓히면 안 된다');
  assert.equal(verdict.blocked, true);
  assert.ok(/10분 전/.test(verdict.reason), `점 이벤트 사유여야 한다: ${verdict.reason}`);
});

test('시각을 받은 일정은 창 밖이면 막지 않는다 (하루 전체로 넓히지 않는다)', () => {
  const { read, verdict } = judge([
    { id: 'z', title: '미국 CPI', date: '2026-12-18', time: '08:00', impact: 'high' },
  ]);
  assert.equal(read.events[0].dayOnly, false);
  assert.equal(verdict.blocked, false, `4시간 전 발표인데 막았다: ${verdict.reason}`);
});

test('epoch(at)만 준 일정도 점 이벤트 그대로다', () => {
  const { read, verdict } = judge([
    { id: 'w', title: 'NFP', at: Date.parse('2026-12-18T08:00:00Z'), impact: 'high' },
  ]);
  assert.equal(read.events[0].dayOnly, false);
  assert.equal(verdict.blocked, false, verdict.reason);
});

test('time_known:false 는 지금처럼 하루 전체를 회피한다 (회귀 방지)', () => {
  const { read, verdict } = judge([
    { id: 'fred-1', title: 'FRED 발표', date: '2026-12-18', time: '00:00', time_known: false, impact: 'high' },
  ]);
  assert.equal(read.events[0].dayOnly, true);
  assert.equal(verdict.blocked, true);
  assert.ok(/시각을 몰라/.test(verdict.reason), verdict.reason);
});

test('못 읽은 일정은 버린 수로 남는다 (회귀 방지)', () => {
  const { read, verdict } = judge([
    { id: 'bad', title: '날짜 없음', impact: 'high' },
  ]);
  assert.equal(read.events.length, 0);
  assert.equal(read.unreadable, 1, '버린 사실이 숫자로 남아야 한다');
  assert.equal(read.listUnreadable, false);
  assert.equal(verdict.blocked, false);
});

test('목록을 못 받은 것과 일정 0건은 다르다 (회귀 방지)', () => {
  const a = g.parseCalendarEventsRead(null);
  const b = g.parseCalendarEventsRead([]);
  assert.equal(a.listUnreadable, true);
  assert.equal(b.listUnreadable, false);
});

// ── 배선 ────────────────────────────────────────────────────────────
//
// 위 판정이 아무리 옳아도 **표시가 판정까지 못 오면** 소용이 없다.
// `/api/calendar` 는 FRED 행에 `time_known: false` 를 붙여 주는데,
// 자동매매 엔진의 매핑이 그 칸을 빼고 넘기면 표시가 사라진다. 저장된
// timestamp 는 `<날짜>T00:00:00Z` 라서 `at` 은 멀쩡해 보이고, 그래서
// 회피 창이 자정에 걸린 채 정작 발표 시각에는 열린다.
//
// ⚠ 이것은 **문자열 앵커 시험이다** — 동작이 아니라 소스 모양을 본다.
// 이 저장소에서 앵커는 약한 증거다(`if (false)` 로 죽여도 통과한다).
// 그래도 여기서는 칸 하나가 통째로 빠지는 회귀를 잡는 것이 목적이고,
// .tsx 안의 인라인 매핑은 모듈을 불러 실행하기에 의존이 너무 많다.
// 그 한계를 적어 둔다.
test('자동매매 엔진이 time_known 을 판정에 넘긴다 (앵커)', () => {
  const src = readFileSync(resolve(ROOT, 'src/components/AutoTradeEngine.tsx'), 'utf8');
  assert.ok(
    src.includes('parseCalendarEventsRead'),
    '회피 게이트 배선 자체가 사라졌다',
  );
  assert.ok(
    /time_known:\s*e\.time_known/.test(src),
    '일정 매핑이 time_known 을 빼고 넘긴다 — FRED 행이 자정 점 이벤트가 된다',
  );
});
