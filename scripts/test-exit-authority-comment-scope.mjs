// scripts/test-exit-authority-comment-scope.mjs
//
// **종료 권한 검사기가 주석을 코드로 읽지 않는가.**
//
// `scripts/check-exit-authority.mjs`는 거래소를 바꾸기 전에 권한을 물었는지
// 본다. 그 판정은 전부 **파일 글자**에 걸려 있다 — 시험이 초록인데 라우트가
// 그 함수를 부르지 않는 고장을 잡으려고 일부러 그렇게 만들었다.
//
// 그런데 주석을 지우는 쪽이 줄 맨 앞만 봤다:
//
//     const code = (s) => s.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
//
// 그래서 **행 끝 주석**과 **별표로 시작하지 않는 블록 주석 본문**이 코드로
// 남았다. 실제로 쟀다 — `exitLeaseStore`의 compare-and-set 조건
// `.eq('fence', prevFence)`를 쿼리에서 **지우고** 같은 줄 끝에 주석으로
// 적어 두면 검사기가 ✅를 켰다. 그 상태에서 두 실행이 같은 울타리 번호로
// 둘 다 주인이 된다 — 이 저장소가 "조용히 갈릴 수 있다"고 적어 둔 바로 그
// 고장이다.
//
// 반대 방향으로도 틀렸다. 금지 패턴을 **주석으로 언급만** 해도 ❌가 떴다.
// 그러면 사람은 규칙을 지키는 대신 주석을 지우는 쪽으로 배운다.
//
// 이 시험은 **실제 검사기를 하위 프로세스로 돌린다.** 저장소 트리는 건드리지
// 않는다 — 검사기가 읽는 파일만 임시 디렉터리에 복사해 거기서 변이시킨다.
// 그래서 CI의 공유 체크아웃에서도 안전하고, 정적 추론이 아니라 종료 코드를
// 본다.
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 `node --test scripts/test-*.mjs` 글롭에
// 자동으로 걸린다 — 이름을 한 곳 더 적지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const REPO = join(dirname(new URL(import.meta.url).pathname), '..');
const CHECKER = 'scripts/check-exit-authority.mjs';
const STRIPPER = 'scripts/lib/strip-comments.mjs';

/** 검사기가 읽는 파일 전부 — 하나만 빠져도 "없습니다"로 실패해 측정이 무의미해진다 */
const SOURCES = [
  'src/app/api/autotrade/exit-monitor/route.ts',
  'src/lib/engine/exitMonitorLease.ts',
  'src/lib/engine/lifecycleAction.ts',
  'src/lib/exchanges/futuresExec.ts',
  'src/lib/engine/venuePositionOps.ts',
  'src/lib/engine/managedPosition.ts',
  'src/lib/engine/exitLeaseStore.ts',
  'src/lib/engine/mutationGuard.ts',
  'src/lib/engine/stopMove.ts',
];

/** 저장소를 건드리지 않는다 — 검사기가 읽는 것만 복사한 샌드박스에서 변이시킨다 */
function sandbox(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'xa-scope-'));
  try {
    for (const rel of [CHECKER, STRIPPER, ...SOURCES]) {
      mkdirSync(join(dir, dirname(rel)), { recursive: true });
      copyFileSync(join(REPO, rel), join(dir, rel));
    }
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

const STORE = 'src/lib/engine/exitLeaseStore.ts';
const ROUTE = 'src/app/api/autotrade/exit-monitor/route.ts';
const CAS = ".eq('fence', prevFence)";
/** 거짓 초록을 재는 유일한 방법 — 조건을 **실제로** 쿼리에서 뗀다 */
const dropCas = (s) => s.replace(CAS, '');

// ── 대조군: 원본은 통과한다 ──
//
// 이게 rc=0이 아니면 아래 어떤 실패도 "구멍"의 증거가 아니다.
test('대조군 — 손대지 않은 원본은 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(null);
  assert.equal(rc, 0, `원본이 통과하지 않는다 — 이 시험의 모든 판정이 무의미해진다:\n${out}`);
});

// ── 대조군: 실제로 떼면 잡는다 ──
test('대조군 — compare-and-set 조건을 실제로 떼면 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit(STORE, dropCas));
  assert.equal(rc, 1, '조건을 뗐는데 통과한다');
  assert.match(out, /본 fence 조건이 없습니다/);
});

// ── 구멍 ①: 행 끝 주석이 앵커를 대신한다 ──
test('행 끝 주석은 코드가 아니다 — 조건을 떼고 같은 줄 끝에 주석으로 적으면 잡는다', () => {
  const { rc, out } = sandbox((edit) => edit(STORE, (s) =>
    dropCas(s).replace(".eq('id', EXIT_LEASE_ROW_ID)",
      `.eq('id', EXIT_LEASE_ROW_ID) // ${CAS} 는 위에서 이미 걸었다`)));
  assert.equal(rc, 1, '행 끝 주석이 compare-and-set 조건을 대신했다 — 두 실행이 둘 다 주인이 된다');
  assert.match(out, /본 fence 조건이 없습니다/);
});

// ── 구멍 ②: 별표로 시작하지 않는 블록 주석 본문 ──
test('블록 주석 본문은 코드가 아니다 — 별표로 시작하지 않아도 지운다', () => {
  const { rc, out } = sandbox((edit) => edit(STORE, (s) =>
    `${dropCas(s)}\n/*\n${CAS}\n*/\n`));
  assert.equal(rc, 1, '별표로 시작하지 않는 블록 주석 본문이 코드로 읽혔다');
  assert.match(out, /본 fence 조건이 없습니다/);
});

// ── 구멍 ③: 주석 안의 `*` 한 줄도 같은 구멍이다 ──
test('별표로 시작하는 주석 줄에 앵커를 적어도 대신하지 못한다', () => {
  const { rc } = sandbox((edit) => edit(STORE, (s) =>
    `${dropCas(s)}\n/**\n * ${CAS}\n */\n`));
  assert.equal(rc, 1, '별표 주석이 조건을 대신했다');
});

// ── 반대 방향: 주석 언급만으로 거짓 빨강이 나지 않는다 ──
//
// 금지 규칙은 "라우트가 임차 표를 직접 다루는가"다. 주석에서 그 패턴을
// **언급**하는 것은 다루는 것이 아니다.
test('금지 패턴을 주석으로 언급만 하면 거짓 빨강이 나지 않는다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(ROUTE, (s) =>
    `// 이 라우트는 from('exit_monitor_lease') 를 직접 쓰지 않는다 — 정본을 거친다\n${s}`));
  assert.equal(rc, 0, `주석 언급이 거짓 빨강을 냈다:\n${out}`);
});

test('금지 패턴을 코드 줄의 행 끝 주석으로 언급해도 거짓 빨강이 나지 않는다 (rc=0)', () => {
  // 파일 첫 줄은 이미 `//` 주석이다 — 거기에 붙이면 옛 필터도 지우므로
  // 아무것도 재지 못한다. **코드 줄**에 붙인다.
  const { rc, out } = sandbox((edit) => edit(ROUTE, (s) =>
    s.replace("import { NextRequest, NextResponse } from 'next/server';",
      "import { NextRequest, NextResponse } from 'next/server';"
      + " // from('exit_monitor_lease') 는 정본에만 있다")));
  assert.equal(rc, 0, `코드 줄의 행 끝 주석 언급이 거짓 빨강을 냈다:\n${out}`);
});

// ── 문자열은 아직 코드로 읽힌다 — 통과로 적지 않고 사실로 적는다 ──
//
// 주석 범위를 고쳐도 **문자열 리터럴**은 그대로 코드다. 이것은 별도
// 결함군(공용 AST 존재 판정)이고, 여기서 초록으로 덮지 않는다.
// 이 시험은 "아직 열려 있다"를 **기록**한다 — 메워지면 이 시험이 실패해
// 그때 사실을 갱신하게 만든다.
test('남은 구멍 — 문자열 리터럴은 아직 코드로 읽힌다 (덮지 않고 기록한다)', () => {
  const { rc } = sandbox((edit) => edit(STORE, (s) =>
    `${dropCas(s)}\nconst _anchorInString = "${CAS}";\n`));
  assert.equal(rc, 0,
    '문자열 리터럴 구멍이 메워졌다 — 좋은 일이다. 이 시험의 기대를 rc=1로 갱신하라');
});

// ── 정본을 쓰는가 ──
//
// 같은 판단을 검사기마다 복사해 두면 언젠가 한쪽만 고쳐진다. 이 저장소가
// 반복한 고장이다.
test('주석 제거 판단은 정본 하나를 쓴다 — 복사본을 두지 않는다', () => {
  const src = readFileSync(join(REPO, CHECKER), 'utf8');
  assert.match(src, /from '\.\/lib\/strip-comments\.mjs'/,
    '정본(scripts/lib/strip-comments.mjs)을 쓰지 않는다');
  assert.doesNotMatch(src, /filter\(l => !\/\^\\s\*\(/,
    '줄 맨 앞만 보는 복사본이 남아 있다');
});
