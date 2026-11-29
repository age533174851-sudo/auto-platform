// scripts/test-truth-claims-card-scope.mjs
//
// **긴급정지 카드가 약속하는 것을 "그 카드 안에서" 본다.**
//
// `scripts/check-ui-truth-claims.mjs`가 막는 것은 화면이 하지 않는 일을
// 약속하는 문장이다. 그 검사기 머리말이 적어 둔 고장:
//
//   "모든 자동매매를 즉시 중단합니다"가 그대로 남아 있었고, 검사는
//   파일 어딘가에 경계 문장이 있다는 이유로 초록이었다.
//
// 그래서 **그 카드만** 보도록 구간을 잘랐다. 그런데 구간의 끝을 **첫**
// `</Card>`로 정했다:
//
//     const end = code[AUTO].indexOf('</Card>', stopCardAt);
//     const card = code[AUTO].slice(stopCardAt, end < 0 ? stopCardAt + 1500 : end);
//
// 카드 안에 `<Card>`가 하나라도 중첩되면 구간이 **그 중첩의 닫는 태그에서
// 끊긴다.** 그 뒤에 적은 약속은 아무도 보지 않는다.
//
// 왜 그게 통째로 새는가: `/즉시\s*중단/`에는 **파일 전체 백스톱이 없다.**
// 파일 전체 규칙은 어미(`합니다|됩니다|한다|시킵니다`)를 요구하므로
// `즉시 중단 조치가 적용됩니다`는 걸리지 않는다. 카드 규칙이 유일한 관문이다.
//
// 이 시험은 **실제 검사기를 하위 프로세스로 돌리고** 종료 코드를 본다.
// 저장소 트리는 건드리지 않는다 — 검사기가 읽는 7개 파일과 **불러오는**
// 모듈 둘을 경로 리터럴에서 그대로 열거해 임시 디렉터리에 복사한다.
//
// 복사만으로는 모자랐다 — 측정으로 확인한 실패:
//
//   `scripts/lib/function-body.mjs`가 `require('typescript')`를 한다.
//   샌드박스에 `node_modules`가 없으면 `Cannot find module 'typescript'`로
//   **대조군 ①(원본 rc=0)부터 깨지고**, 그러면 이 시험의 모든 rc=1 결과가
//   무의미해진다. 작성자 기계에는 `NODE_PATH`에 전역 typescript가 걸려
//   있어 10/10 초록이었고, CI 러너에서는 3통과/7실패였다.
//   `env -u NODE_PATH`로 로컬에서도 같은 3/7을 재현했다.
//   → `node_modules`를 심링크로 걸어 둔다. 로컬 초록을 CI 초록으로
//     읽지 않는다.
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 글롭에 자동으로 걸린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const REPO = join(dirname(new URL(import.meta.url).pathname), '..');
const CHECKER = 'scripts/check-ui-truth-claims.mjs';
/** 검사기가 **불러오는** 것까지 둬야 한다 — 빠지면 대조군부터 깨진다 */
const SUPPORT = ['scripts/lib/strip-comments.mjs', 'scripts/lib/function-body.mjs'];
const AUTO = 'src/components/pages/AutoPage.tsx';
/** 검사기의 경로 리터럴을 그대로 옮겨 적었다 — 추측하지 않는다 */
const SOURCES = [
  AUTO,
  'src/app/page.tsx',
  'src/components/pages/AcademyPage.tsx',
  'src/components/pages/HomePage.tsx',
  'src/lib/autotrade/globalStop.ts',
  'src/lib/news/feed.ts',
  'src/lib/ui/strategyCard.ts',
];

/** 카드 규칙만이 막는 문구. 파일 전체 규칙은 어미를 요구해서 안 걸린다. */
const CARD_ONLY_LIE = '      <div>즉시 중단 조치가 적용됩니다</div>\n';

function sandbox(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-scope-'));
  try {
    for (const rel of [CHECKER, ...SUPPORT, ...SOURCES]) {
      mkdirSync(join(dir, dirname(rel)), { recursive: true });
      copyFileSync(join(REPO, rel), join(dir, rel));
    }
    // function-body.mjs가 `require('typescript')`를 한다 → tsc가 필요하다.
    // 걸지 않으면 전역 typescript가 있는 기계에서만 초록이다 (머리말 참조).
    symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'));
    const edit = (fn) => {
      const p = join(dir, AUTO);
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

/** 긴급정지 카드의 닫는 태그 **직전**에 글을 넣는다 */
function insertAtCardEnd(text) {
  return (s) => {
    const at = s.indexOf('긴급 정지</div>');
    assert.ok(at >= 0, '긴급 정지 카드를 찾지 못했다');
    const end = s.indexOf('</Card>', at);
    assert.ok(end > at, '카드의 닫는 태그를 찾지 못했다');
    return s.slice(0, end) + text + s.slice(end);
  };
}

// ── 대조군 ──
test('대조군 ① — 손대지 않은 원본은 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(null);
  assert.equal(rc, 0, `원본이 통과하지 않는다 — 이 시험의 모든 판정이 무의미해진다:\n${out.slice(0, 1200)}`);
});

test('대조군 ② — 카드 안에 거짓 약속을 넣으면 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit(insertAtCardEnd(CARD_ONLY_LIE)));
  assert.equal(rc, 1, '카드 안의 거짓 약속이 통과한다');
  assert.match(out, /"즉시 중단"이라고 적습니다/);
});

test('대조군 ③ — 그 문구는 파일 전체 규칙에 걸리지 않는다 (카드 규칙이 유일한 관문)', () => {
  // 카드 **밖**에 같은 문구를 두면 통과해야 한다. 통과하지 않으면 파일 전체
  // 백스톱이 있다는 뜻이고, 그러면 아래 ④가 "구멍"의 증거가 아니다.
  const { rc, out } = sandbox((edit) => edit((s) => `${s}\n// eslint-disable-next-line\nconst _probe = <div>즉시 중단 조치가 적용됩니다</div>;\n`));
  assert.equal(rc, 0,
    `카드 밖의 같은 문구가 걸렸다 — 파일 전체 백스톱이 있으므로 ④는 구멍의 증거가 아니다:\n${out.slice(0, 600)}`);
});

// ── 구멍: 중첩 Card 가 구간을 끊는다 ──
test('중첩 <Card> 뒤의 거짓 약속도 잡는다', () => {
  const { rc, out } = sandbox((edit) => edit(insertAtCardEnd(
    `      <Card><div>중첩</div></Card>\n${CARD_ONLY_LIE}`)));
  assert.equal(rc, 1,
    '중첩 카드가 구간을 끊어 거짓 약속이 숨었다 — 버튼은 예약만 끄는데 카드가 "즉시 중단"을 약속한다');
  assert.match(out, /"즉시 중단"이라고 적습니다/);
});

test('이중 중첩도 깊이를 센다', () => {
  const { rc } = sandbox((edit) => edit(insertAtCardEnd(
    `      <Card style={{padding:2}}><Card><div>이중</div></Card></Card>\n${CARD_ONLY_LIE}`)));
  assert.equal(rc, 1, '이중 중첩에서 구간이 끊겼다');
});

test('자기닫음 <Card /> 는 깊이를 열지 않는다', () => {
  const { rc } = sandbox((edit) => edit(insertAtCardEnd(
    `      <Card />\n${CARD_ONLY_LIE}`)));
  assert.equal(rc, 1, '자기닫음 태그를 열림으로 셌다 — 구간이 늘어나 거짓 빨강/초록이 섞인다');
});

// ── 짝을 못 찾으면 통과시키지 않는다 ──
//
// 예전 코드는 `stopCardAt + 1500`으로 되돌렸다. 구간을 조용히 바꾸면
// 거기서 난 통과는 아무것도 뜻하지 않는다.
test('짝 맞는 </Card>를 못 찾으면 실패한다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit(insertAtCardEnd(
    '      <Card><div>닫지 않은 중첩</div>\n')));
  assert.equal(rc, 1, '구간을 정하지 못한 것을 통과로 적었다');
  assert.match(out, /짝 맞는 <\/Card>를 찾지 못했습니다/);
});

// ── 반대 방향: 요구 경계문은 구간 안에서 본다 ──
test('요구 경계문이 사라지면 잡는다 (rc=1)', () => {
  // 앵커는 `/새\s*진입/` 이고 카드 구간 안에 **2곳** 있다. 한 곳만 바꾸면
  // 다른 한 곳이 남아 변이가 무효가 된다 — 처음에 그렇게 써서 아무것도
  // 재지 못했다. 전부 바꾸고 **정말 사라졌는지** 확인한다.
  const { rc, out } = sandbox((edit) => edit((s) => {
    const gone = s.replaceAll('새 진입', '전체 중지');
    assert.ok(!/새\s*진입/.test(gone), '변이가 무효다 — 앵커가 남아 있다');
    assert.notEqual(gone, s);
    return gone;
  }));
  assert.equal(rc, 1, '경계문이 사라졌는데 통과한다');
  assert.match(out, /새\s*진입/);
});

test('중첩 카드가 있어도 요구 경계문을 거짓 빨강으로 적지 않는다 (rc=0)', () => {
  // 구간이 끊기면 경계문이 밖으로 밀려 **거짓 빨강**이 났다. 그쪽도 본다.
  const { rc, out } = sandbox((edit) => edit((s) => {
    const at = s.indexOf('긴급 정지</div>');
    return s.slice(0, at + '긴급 정지</div>'.length)
      + '\n      <Card><div>중첩</div></Card>\n'
      + s.slice(at + '긴급 정지</div>'.length);
  }));
  assert.equal(rc, 0, `중첩 카드 때문에 요구 경계문이 거짓 빨강으로 났다:\n${out.slice(0, 800)}`);
});

// ── 옛 방식이 되살아나지 않았는가 ──
test('구간을 첫 </Card>로 정하지 않는다', () => {
  const code = readFileSync(join(REPO, CHECKER), 'utf8')
    .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.doesNotMatch(code, /indexOf\('<\/Card>'/,
    '첫 </Card> 를 끝으로 쓰는 자리가 코드에 남아 있다');
  assert.doesNotMatch(code, /stopCardAt \+ 1500/,
    '짝을 못 찾을 때 구간을 1500자로 되돌리는 자리가 남아 있다');
  assert.match(code, /cardRegion/, '짝을 세는 구간 추출이 없다');
});
