// scripts/test-kill-close-comment-scope.mjs
//
// **긴급 종료 검사기가 문자열을 주석으로 읽지 않는가.**
//
// `scripts/check-kill-close-safety.mjs`의 K-4는 저장소 루트 `CLAUDE.md`의
// 첫 절대 규칙을 지키는 자리다:
//
//     Cancel All 금지. 다른 전략의 보호주문을 지우지 않는다.
//
// 그 판정은 **금지**를 보는 쪽이다 — `sw.includes('futuresCancelAll')`.
// 금지 규칙은 글자가 **사라지면** 조용히 통과한다. 그래서 주석을 벗기는
// 방식이 틀리면 거짓 초록이 난다. 요구 규칙(`cancelExact`가 있는가)은
// 반대로 글자가 사라지면 거짓 빨강이 난다. 두 방향을 다 잰다.
//
// 예전 방식은 인용부호를 보지 않았다:
//
//     .replace(/\/\*[\s\S]*?\*\//g, '')
//     .split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n')
//
// 그래서 **문자열 안의** `/*` · `*/` · `//`가 주석 경계로 읽혔다.
// `killSwitch.ts`는 거래소에 붙는 파일이라 URL 문자열이 자연스럽게 있고,
// 글롭·정규식 문자열도 들어올 수 있는 자리다.
//
// 이 시험은 **실제 검사기를 하위 프로세스로 돌린다.** 저장소 트리는
// 건드리지 않는다 — 검사기가 읽는 파일만 임시 디렉터리에 복사해 거기서
// 변이시키고 `cwd`를 바꿔 돌린다. 검사기가 `killClosePlan.ts`를 tsc로
// 실제 컴파일해 불러 보므로 `node_modules`도 심링크로 걸어 준다.
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 `node --test scripts/test-*.mjs`
// 글롭에 자동으로 걸린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { stripJsComments } from './lib/strip-comments.mjs';

const REPO = join(dirname(new URL(import.meta.url).pathname), '..');
const CHECKER = 'scripts/check-kill-close-safety.mjs';
const STRIPPER = 'scripts/lib/strip-comments.mjs';

/** 검사기가 읽는 파일 전부 — 하나만 빠져도 "읽지 못했습니다"로 실패해 측정이 무의미해진다 */
const SOURCES = [
  'src/lib/risk/killClosePlan.ts',
  'src/lib/risk/killCloseRun.ts',
  'src/lib/risk/killSwitch.ts',
  'src/app/api/risk/kill-switch/trigger/route.ts',
  'src/app/api/risk/kill-switch/status/route.ts',
  'src/lib/engine/exitMonitorLease.ts',
  'src/lib/engine/exitLeaseStore.ts',
  'src/app/api/autotrade/exit-monitor/route.ts',
];

const SW = 'src/lib/risk/killSwitch.ts';
/** 계좌 전체 취소 — K-4가 **없어야 한다**고 보는 호출 */
const FORBIDDEN = "async function _probePurge(ex) { await ex.futuresCancelAll({ symbol: 'ALL' }); }";

function sandbox(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'kcs-scope-'));
  try {
    for (const rel of [CHECKER, STRIPPER, ...SOURCES]) {
      mkdirSync(join(dir, dirname(rel)), { recursive: true });
      copyFileSync(join(REPO, rel), join(dir, rel));
    }
    // 검사기가 killClosePlan.ts를 실제로 컴파일해 불러 본다 → tsc가 필요하다
    symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'));
    const edit = (rel, fn) => {
      const p = join(dir, rel);
      const before = readFileSync(p, 'utf8');
      const after = fn(before);
      assert.notEqual(after, before, `${rel} 변이가 적용되지 않았다 — 측정이 무의미하다`);
      writeFileSync(p, after);
    };
    if (mutate) mutate(edit);
    const r = spawnSync(process.execPath, [CHECKER], { cwd: dir, encoding: 'utf8' });
    return { rc: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── 대조군 ──
//
// ①이 rc=0이 아니고 ②가 rc=1이 아니면, 아래 어떤 결과도 "구멍"의 증거가 아니다.
test('대조군 ① — 손대지 않은 원본은 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(null);
  assert.equal(rc, 0, `원본이 통과하지 않는다 — 이 시험의 모든 판정이 무의미해진다:\n${out}`);
});

test('대조군 ② — 계좌 전체 취소를 실제로 넣으면 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit(SW, (s) => `${s}\n${FORBIDDEN}\n`));
  assert.equal(rc, 1, '계좌 전체 취소가 통과했다');
  assert.match(out, /futuresCancelAll/);
});

// ── 구멍 ①: 문자열 안의 `/*` … `*/` 가 금지 호출을 삼킨다 ──
//
// 가장 위험한 방향이다. 지워진 자리에 든 호출은 **금지 규칙을 통과한다.**
test('문자열 안의 /* */ 는 주석 경계가 아니다 — 사이에 든 금지 호출을 잡는다', () => {
  const { rc, out } = sandbox((edit) => edit(SW, (s) =>
    `${s}\nconst KILL_GLOB = '/*';\n${FORBIDDEN}\nconst KILL_GLOB_END = '*/';\n`));
  assert.equal(rc, 1,
    '문자열 속 /* */ 가 계좌 전체 취소를 가렸다 — 다른 전략의 손절까지 지우는 호출이 CI 초록으로 통과한다');
  assert.match(out, /futuresCancelAll/);
});

// ── 구멍 ②: 같은 줄 URL 의 `//` 가 그 뒤를 자른다 (금지 방향) ──
test('문자열 안의 https:// 는 주석 시작이 아니다 — 같은 줄 뒤의 금지 호출을 잡는다', () => {
  const { rc, out } = sandbox((edit) => edit(SW, (s) =>
    `${s}\nconst EP = 'https://fapi.binance.com/fapi/v1/allOpenOrders'; ${FORBIDDEN}\n`));
  assert.equal(rc, 1, '같은 줄 URL 이 계좌 전체 취소를 가렸다');
  assert.match(out, /futuresCancelAll/);
});

// ── 구멍 ③: 같은 절단이 **요구** 앵커를 지운다 (거짓 빨강) ──
//
// 규칙을 지켰는데 실패한다. 그러면 사람은 규칙 대신 URL 을 옮기는 쪽으로 배운다.
test('같은 줄 URL 뒤의 요구 앵커도 코드다 — 거짓 빨강이 나지 않는다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(SW, (s) => s.split('\n').map((l) =>
    (l.includes('ops.cancelExact(')
      ? `            const _probeEp = 'https://fapi.binance.com/fapi/v1/order'; ${l.trim()}`
      : l)).join('\n')));
  assert.equal(rc, 0, `같은 줄 URL 이 cancelExact 를 가려 거짓 빨강이 났다:\n${out}`);
});

// ── 주석은 여전히 주석이다 (고치면서 반대로 느슨해지지 않았는가) ──
test('진짜 블록 주석 안의 금지 호출은 금지가 아니다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(SW, (s) =>
    `${s}\n/*\n${FORBIDDEN}\n*/\n`));
  assert.equal(rc, 0, `블록 주석 안의 언급이 거짓 빨강을 냈다:\n${out}`);
});

test('진짜 행 끝 주석 안의 금지 호출은 금지가 아니다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(SW, (s) =>
    `${s}\nconst _probeNote = 1; // ${FORBIDDEN}\n`));
  assert.equal(rc, 0, `행 끝 주석 안의 언급이 거짓 빨강을 냈다:\n${out}`);
});

test('줄 맨 앞 행 주석 안의 금지 호출은 금지가 아니다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(SW, (s) =>
    `${s}\n// ${FORBIDDEN}\n`));
  assert.equal(rc, 0, `줄 맨 앞 주석 안의 언급이 거짓 빨강을 냈다:\n${out}`);
});

// ── 남은 구멍 — 덮지 않고 기록한다 ──
//
// 문자열 리터럴 **자체**는 여전히 코드로 읽힌다. 별도 결함군(공용 AST
// 존재 판정)이고 여기서 초록으로 덮지 않는다. 메워지면 이 시험이 실패해
// 그때 사실을 갱신하게 만든다.
test('남은 구멍 — 문자열 리터럴 속 금지 이름은 아직 코드로 읽힌다 (기록)', () => {
  const { rc } = sandbox((edit) => edit(SW, (s) =>
    `${s}\nconst _probeName = 'futuresCancelAll';\n`));
  assert.equal(rc, 1,
    '문자열 리터럴 구멍이 메워졌다 — 좋은 일이다. 이 시험의 기대를 rc=0으로 갱신하라');
});

// ── 정본을 쓰는가 ──
test('주석 제거 판단은 정본 하나를 쓴다 — 복사본을 두지 않는다', () => {
  const raw = readFileSync(join(REPO, CHECKER), 'utf8');
  assert.match(raw, /from '\.\/lib\/strip-comments\.mjs'/,
    '정본(scripts/lib/strip-comments.mjs)을 쓰지 않는다');
  // ★ 이 판정도 **주석을 벗기고** 본다.
  //
  //   처음 썼을 때는 원문 글자를 그대로 봤고, 그래서 검사기 머리말이 옛
  //   방식을 **예시로 인용한 것** 때문에 실패했다 — 내가 고치고 있는
  //   결함군을 이 시험이 그대로 저질렀다. 설명에 적힌 코드는 코드가
  //   아니다. 정본을 여기서도 쓴다.
  const src = stripJsComments(raw);
  assert.doesNotMatch(src, /\.map\(\s*l\s*=>\s*l\.replace\(/,
    '인용부호를 안 보는 줄 단위 복사본이 코드에 남아 있다');
  assert.doesNotMatch(src, /replace\(\/\\\/\\\*\[/,
    '인용부호를 안 보는 블록 주석 복사본이 코드에 남아 있다');
});
