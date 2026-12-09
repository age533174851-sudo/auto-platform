// scripts/test-global-stop-body-scope.mjs
//
// **전체정지 인증 검사기가 "그 함수의" 호출만 보는가.**
//
// `scripts/check-global-stop-auth.mjs`는 사용자의 여섯 명령 중 하나 —
// **"지금 중지해"** — 가 실제로 서버에 닿는지 본다. 그 검사기 머리말이 적어
// 둔 고장은 이것이다:
//
//   표시용 카드는 정본 세션을 쓰므로 화면은 예약을 정확히 그렸다. 그래서
//   "화면은 멀쩡한데 정지만 안 되는" 형태로 숨어 있었다. 사용자가 위험하다고
//   판단해 누르는 버튼이 아무 일도 하지 않는다.
//
// 그 판정은 함수 본문을 이름으로 잘라서 본다. 그런데 자르는 끝을 **다음
// 선언을 추측해서** 정했고, 그 추측이 `\n  const <이름> = (useCallback|async)`
// 모양에만 맞춰져 있었다. `AutoPage.tsx`에서 `handleGlobalStop`(501행) 다음의
// 해당 선언은 `refresh`(1387행)여서 본문이 **885줄**로 흘러넘쳤다.
//
// 그래서 전체정지의 끄는 호출을 **떼어 버려도**, 흘러넘친 범위 안의 무관한
// 함수가 인증된 `method:'PATCH'` 호출을 하나 갖고 있으면 검사기가 통과했다.
//
// 이 시험은 **실제 검사기를 하위 프로세스로 돌리고** 종료 코드를 본다.
// 저장소 트리는 건드리지 않는다 — 검사기가 읽는 파일만 임시 디렉터리에
// 복사해 거기서 변이시킨다. 변이가 앵커를 **정말로** 없앴는지도 확인한다.
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 글롭에 자동으로 걸린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { stripJsComments } from './lib/strip-comments.mjs';

const REPO = join(dirname(new URL(import.meta.url).pathname), '..');
const CHECKER = 'scripts/check-global-stop-auth.mjs';
const STRIPPER = 'scripts/lib/strip-comments.mjs';
const PAGE = 'src/components/pages/AutoPage.tsx';

/** 전체정지가 실제로 끄는 호출 */
const STOP_CALL = `        const r=await fetch('/api/autotrade/schedule',{
          method:'PATCH',
          headers:{'Content-Type':'application/json',Authorization:auth},
          body:JSON.stringify({id:t.id,enabled:false}),
        });`;
/** 같은 자리에서 **다른 끝점**을 부른다 — 앵커가 정말 사라진다 */
const STOP_CALL_GONE = `        const r=await fetch('/api/autotrade/nothing',{
          method:'PATCH',
          body:JSON.stringify({id:t.id,enabled:false}),
        });`;

/**
 * 흘러넘친 범위 안에 두는 미끼. `handleGlobalStop`과 아무 상관 없는
 * 화살표 함수이고, 옛 종료 조건(`useCallback|async`)에 걸리지 않는다.
 */
const DECOY = [
  "  const unrelatedPing = () => {",
  "    const auth = '';",
  "    return fetch('/api/autotrade/schedule',{",
  "      method:'PATCH',",
  "      headers:{'Content-Type':'application/json',Authorization:auth},",
  "      body:JSON.stringify({id:'x',enabled:false}),",
  "    });",
  "  };",
];

function sandbox(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'gs-scope-'));
  try {
    for (const rel of [CHECKER, STRIPPER, PAGE]) {
      mkdirSync(join(dir, dirname(rel)), { recursive: true });
      copyFileSync(join(REPO, rel), join(dir, rel));
    }
    const edit = (fn) => {
      const p = join(dir, PAGE);
      const before = readFileSync(p, 'utf8');
      const after = fn(before);
      assert.notEqual(after, before, '변이가 적용되지 않았다 — 측정이 무의미하다');
      writeFileSync(p, after);
    };
    if (mutate) mutate(edit);
    const r = spawnSync(process.execPath, [CHECKER], { cwd: dir, encoding: 'utf8' });
    return { rc: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 끄는 호출을 **정말로** 없앤다 */
function dropStopCall(s) {
  assert.equal(s.split(STOP_CALL).length - 1, 1, '끄는 호출을 한 곳에서 찾지 못했다');
  const out = s.replace(STOP_CALL, STOP_CALL_GONE);
  assert.ok(!out.includes(STOP_CALL), '끄는 호출이 남아 있다 — 변이가 무효다');
  return out;
}
/** 흘러넘친 범위 안(= `refresh` 선언 바로 앞)에 미끼를 둔다 */
function addDecoy(s) {
  const lines = s.split('\n');
  const i = lines.findIndex((l) => l.startsWith('  const refresh = useCallback('));
  assert.ok(i > 0, '미끼를 둘 자리를 찾지 못했다 — 흘러넘친 범위를 재현할 수 없다');
  lines.splice(i, 0, ...DECOY);
  return lines.join('\n');
}

// ── 대조군 ──
//
// ①이 rc=0, ②가 rc=1이 아니면 아래 결과는 "구멍"의 증거가 아니다.
test('대조군 ① — 손대지 않은 원본은 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(null);
  assert.equal(rc, 0, `원본이 통과하지 않는다 — 이 시험의 모든 판정이 무의미해진다:\n${out}`);
});

test('대조군 ② — 끄는 호출을 실제로 떼면 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit(dropStopCall));
  assert.equal(rc, 1, '끄는 호출을 뗐는데 통과한다');
  assert.match(out, /handleGlobalStop/);
});

// ── 구멍: 본문이 흘러넘쳐 남의 호출이 자리를 메운다 ──
test('남의 함수 호출은 handleGlobalStop의 호출이 아니다', () => {
  const { rc, out } = sandbox((edit) => edit((s) => addDecoy(dropStopCall(s))));
  assert.equal(rc, 1,
    '흘러넘친 범위의 무관한 호출이 전체정지의 끄는 호출을 대신했다 — '
    + '버튼이 아무 요청도 보내지 않는데 CI가 초록이다');
  assert.match(out, /handleGlobalStop/);
});

// ── 반대 방향: 미끼만 있으면 빨개지지 않는다 ──
test('무관한 호출이 더 생겨도 거짓 빨강이 나지 않는다 (rc=0)', () => {
  const { rc, out } = sandbox((edit) => edit(addDecoy));
  assert.equal(rc, 0, `무관한 호출이 거짓 빨강을 냈다:\n${out}`);
});

// ── 세미콜론에 기대지 않는다 ──
//
// 끝을 `;`로 잡으면 누가 세미콜론을 빼는 순간 범위가 다시 흘러넘친다.
// 닫는 괄호는 문법이 보장한다.
test('선언에 세미콜론이 없어도 범위가 흘러넘치지 않는다 (rc=1)', () => {
  const { rc } = sandbox((edit) => edit((s) => {
    const dropped = addDecoy(dropStopCall(s));
    const semi = '  },[loadSchedules]);';
    assert.ok(dropped.includes(semi), '세미콜론 자리를 찾지 못했다');
    return dropped.replace(semi, '  },[loadSchedules])');
  }));
  assert.equal(rc, 1, '세미콜론을 빼자 범위가 흘러넘쳤다');
});

// ── 끝을 못 찾으면 통과시키지 않는다 ──
test('함수를 찾지 못하면 통과가 아니다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit((s) => {
    const out2 = s.replaceAll('handleGlobalStop', 'handleGlobalHalt');
    assert.ok(!out2.includes('handleGlobalStop'), '변이가 무효다');
    return out2;
  }));
  assert.equal(rc, 1, '찾지 못한 것을 통과로 적었다');
  assert.match(out, /찾지 못했습니다/);
});

// ── 읽는 쪽 범위도 그대로다 ──
//
// `loadSchedules`의 판정이 `handleGlobalStop`의 호출로 메워지지 않는지 본다.
test('loadSchedules의 인증도 그 함수 안에서 본다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit((s) => {
    const read = "      const r = await fetch('/api/autotrade/schedule',{headers:{Authorization:auth},cache:'no-store'});";
    assert.ok(s.includes(read), '읽는 호출을 찾지 못했다');
    return s.replace(read,
      "      const r = await fetch('/api/autotrade/schedule',{cache:'no-store'});");
  }));
  assert.equal(rc, 1, 'loadSchedules의 인증 헤더가 사라졌는데 통과한다');
  assert.match(out, /loadSchedules/);
});

// ── 옛 종료 조건이 되살아나지 않았는가 ──
test('범위를 다음 선언 추측으로 정하지 않는다', () => {
  // 설명 주석에 적힌 옛 코드는 코드가 아니다 — 정본으로 주석을 벗기고 본다.
  const code = stripJsComments(readFileSync(join(REPO, CHECKER), 'utf8'));
  assert.doesNotMatch(code, /useCallback\|async/,
    '두 칸 들여쓰기 + useCallback|async 추측이 코드에 남아 있다');
  assert.match(code, /sawBody/, '선언 자신의 끝을 찾지 않는다');
});
