// scripts/test-finalizer-ts-comment-scope.mjs
//
// **챌린지 마감 검사기의 ⑧(TS·워커 배선)이 주석을 코드로 읽지 않는가.**
//
// `scripts/check-paper-challenge-finalizer.mjs`는 머리말에 이렇게 적어 두었다:
//
//     주석을 걷어낸다. **주석 속 글자를 코드로 읽지 않는다.**
//
// 그런데 그 `strip`은 **SQL에만** 걸려 있었다. ⑧은 `read(...)` 결과를 그대로
// `includes`/정규식에 넣었다 — TS 주석(`//`, `/* */`)은 손대지 않은 글자다.
//
// 왜 중요한가 — 검사기 자신이 적은 고장이 그대로 되살아난다:
//
//   · `paperStore.ts`가 `CHALLENGE_NOT_RUNNING`을 옮기지 않으면
//     "모르는 상태는 ERROR로 떨어져 **정상 거절이 오류로 보고**된다"
//   · `paperDispatch.ts`가 옮기지 않으면 "**FAILED로 떨어진다**"
//   · 라우트가 `closePaperPosition`을 안 쓰면 기존 청산 경로를 안 타는 것이다
//   · 워커가 `api/paper/challenge-sweep`을 안 부르면 **만들어 놓고 배선을 안 한**
//     상태다 — 이 저장소가 반복한 고장이다
//
// 이 시험은 **실제 검사기를 하위 프로세스로 돌린다.** 저장소 트리는 건드리지
// 않는다 — 검사기가 읽는 파일만 임시 디렉터리에 복사해 거기서 변이시키고
// `cwd`를 바꿔 돌린다. 검사기가 `typescript`와 `gen-migration-manifest.mjs`를
// 쓰므로 `node_modules`를 심링크로 걸어 준다.
//
// **변이가 실제로 앵커를 없앴는지 매번 확인한다.** 처음 쟀을 때
// `closePaperPosition` → `closePaperPositionX`로 바꿨는데, 판정 정규식에 단어
// 경계가 없어서 **새 이름이 옛 글자를 그대로 포함**했다. 변이가 무효였고
// 아무것도 재지 못했다. 그래서 각 탐침에 **삭제 대조**(주석 없이 떼면 rc=1)를
// 붙이고, 새 이름이 옛 글자를 포함하지 않는지도 확인한다.
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 글롭에 자동으로 걸린다.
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
const CHECKER = 'scripts/check-paper-challenge-finalizer.mjs';
/**
 * 검사기가 **불러오는** 것까지 둬야 한다.
 *
 * `gen-migration-manifest.mjs`의 `loadPlan()`은 `src/lib/system/migrationPlan.ts`를
 * 프로젝트 tsc로 **실제 컴파일해서** 불러온다 — 판정 로직을 복제하지 않는
 * 이 저장소의 방식이다. 그 파일을 빠뜨리면 대조군부터 ENOENT로 깨지고,
 * 그러면 아래 rc=1들은 "구멍"의 증거가 아니라 그냥 깨진 샌드박스가 된다.
 */
const SUPPORT = [
  'scripts/lib/strip-comments.mjs',
  'scripts/gen-migration-manifest.mjs',
  'src/lib/system/migrationPlan.ts',
];

const STORE = 'src/lib/engine/paperStore.ts';
const DISP = 'src/lib/engine/paperDispatch.ts';
const ROUTE = 'src/app/api/paper/challenge-sweep/route.ts';
const WORKER = 'worker/src/index.ts';

/** 검사기가 읽는 파일 전부 — 하나만 빠져도 "읽지 못했습니다"로 실패해 측정이 무의미해진다 */
const SOURCES = [
  'supabase/migrations/086_paper_challenge_finalizer.sql',
  'supabase/migrations/085_paper_challenge_accounting.sql',
  STORE, DISP, ROUTE, WORKER,
];

function sandbox(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'pcf-scope-'));
  try {
    for (const rel of [CHECKER, ...SUPPORT, ...SOURCES]) {
      mkdirSync(join(dir, dirname(rel)), { recursive: true });
      copyFileSync(join(REPO, rel), join(dir, rel));
    }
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

/**
 * 앵커를 **정말로** 없애는 치환을 만든다.
 *
 * 새 이름이 옛 글자를 포함하면(`X` 접미사처럼) 단어 경계 없는 정규식이 그대로
 * 맞아서 변이가 무효가 된다. 한 번 그렇게 틀렸으므로 여기서 막는다.
 */
function removeAnchor(anchor, replacement) {
  assert.ok(!replacement.includes(anchor),
    `새 이름이 앵커를 포함한다 — 변이가 무효다: ${replacement}`);
  return (s) => {
    const out = s.replaceAll(anchor, replacement);
    assert.ok(!out.includes(anchor), `앵커가 남아 있다 — 변이가 무효다: ${anchor}`);
    return out;
  };
}

/** 앵커별: [이름, 파일, 앵커, 대체어, 주석 꼬리] */
const CASES = [
  ['paperStore 가 상태를 옮긴다', STORE, 'CHALLENGE_NOT_RUNNING', 'CHALLENGE_STATE_X',
    '\n// NOTE: CHALLENGE_NOT_RUNNING 은 위에서 이미 옮긴다\n'],
  ['paperDispatch 가 상태를 옮긴다', DISP, 'CHALLENGE_NOT_RUNNING', 'CHALLENGE_STATE_X',
    '\n// CHALLENGE_NOT_RUNNING 처리는 위에 있다\n'],
  ['라우트가 기존 청산 경로를 쓴다', ROUTE, 'closePaperPosition', 'closeChallengeExit',
    '\n/* closePaperPosition 을 쓴다 */\n'],
  ['워커가 스윕 경로를 부른다', WORKER, 'api/paper/challenge-sweep', 'api/paper/sweep-for-challenge',
    '\n// api/paper/challenge-sweep 를 부른다\n'],
];

test('대조군 ① — 손대지 않은 원본은 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(null);
  assert.equal(rc, 0, `원본이 통과하지 않는다 — 이 시험의 모든 판정이 무의미해진다:\n${out}`);
});

for (const [label, file, anchor, repl, tail] of CASES) {
  // 삭제 대조 — 이게 rc=1이 아니면 아래 결과는 "구멍"의 증거가 아니다
  test(`삭제 대조 — ${label}: 앵커를 실제로 떼면 잡는다 (rc=1)`, () => {
    const { rc } = sandbox((edit) => edit(file, removeAnchor(anchor, repl)));
    assert.equal(rc, 1, `${file}에서 ${anchor}를 뗐는데 통과한다`);
  });

  test(`주석은 코드가 아니다 — ${label}: 떼고 주석에만 적어도 잡는다`, () => {
    const { rc, out } = sandbox((edit) => edit(file, (s) =>
      `${removeAnchor(anchor, repl)(s)}${tail}`));
    assert.equal(rc, 1,
      `${file}의 주석이 ${anchor} 앵커를 대신했다 — 배선이 끊겼는데 CI가 초록이다:\n${out}`);
  });
}

// ── 반대 방향: 금지 패턴을 주석으로 언급만 해도 빨개지지 않는다 ──
//
// 규칙은 "라우트가 잔고·원장을 **직접** 건드리는가"다. 안 건드린다고 적는 것은
// 건드리는 것이 아니다.
test('금지 패턴을 주석으로 언급만 하면 거짓 빨강이 나지 않는다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(ROUTE, (s) =>
    `${s}\n// 이 경로는 from('paper_accounts') 를 직접 update 하지 않는다 — RPC만 지난다\n`));
  assert.equal(rc, 0, `주석 언급이 거짓 빨강을 냈다:\n${out}`);
});

test('원장 금지 패턴도 주석 언급만으로는 빨개지지 않는다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(ROUTE, (s) =>
    `${s}\n/* from('paper_challenge_cashflows') 에 insert 하지 않는다 */\n`));
  assert.equal(rc, 0, `블록 주석 언급이 거짓 빨강을 냈다:\n${out}`);
});

// ── AST 판정은 그대로 둔다 ──
//
// `challengeSweepWired`는 TS AST로 본다. AST는 이미 주석을 읽지 않으므로 원문을
// 넘긴다. 벗긴 글자를 넘기면 모양만 흔든다. 그 자리가 바뀌지 않았는지 본다.
test('워커 tick 배선은 AST로 본다 — 주석으로 흉내 낼 수 없다 (rc=1)', () => {
  const { rc } = sandbox((edit) => edit(WORKER, (s) => {
    const out = s.replaceAll('pollChallengeSweep', 'pollSweepForChallenge');
    assert.ok(!out.includes('pollChallengeSweep'), '변이가 무효다');
    return `${out}\n// await pollChallengeSweep((await mainLease?.allowed()) === true);\n`;
  }));
  assert.equal(rc, 1, '주석이 AST 배선 판정을 대신했다');
});

// ── SQL 쪽 strip 은 건드리지 않았다 ──
test('SQL 쪽 판정은 그대로다 — 꼬리 주석의 now() 를 위반으로 읽지 않는다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(
    'supabase/migrations/086_paper_challenge_finalizer.sql',
    (s) => `${s}\n-- 중재에는 now() 를 쓰지 않는다 — clock_timestamp() 를 쓴다\n`));
  assert.equal(rc, 0, `SQL 꼬리 주석이 거짓 빨강을 냈다:\n${out}`);
});

// ── 정본을 쓰는가 (판정도 주석을 벗기고 본다) ──
test('⑧의 주석 제거는 정본 하나를 쓴다', () => {
  const raw = readFileSync(join(REPO, CHECKER), 'utf8');
  assert.match(raw, /from '\.\/lib\/strip-comments\.mjs'/, '정본을 쓰지 않는다');
  // 설명 주석에 적힌 코드는 코드가 아니다 — 벗기고 본다.
  const src = stripJsComments(raw);
  assert.doesNotMatch(src, /const store = read\(STORE\)/,
    'TS 원문을 그대로 읽는 자리가 코드에 남아 있다');
  assert.doesNotMatch(src, /const disp = read\(DISP\)/,
    'TS 원문을 그대로 읽는 자리가 코드에 남아 있다');
});
