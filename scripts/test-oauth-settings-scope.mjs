// scripts/test-oauth-settings-scope.mjs
//
// **루트 두 경로만 보는 것은 "없음"이 아니다.**
//
// `node --test scripts/test-*.mjs` (ci.yml의 글롭)에 자동으로 걸린다.
//
// 무엇이 실제로 이랬나 (기준 main ed00c1a4 · 격리 worktree 에서 설정 파일을
// 실제로 만들어 `git add` 한 뒤 `check-claude-hourly.mjs` 를 돌렸다)
// ───────────────────────────────────────────────────────────────────
// 그 검사기의 ⑥은 체크아웃된 프로젝트 설정이 OAuth 인증을 밀어내는지 본다.
// 판정(`findOverrideKeys`)은 건전했다 — 이름만 보고 값은 읽지 않으며,
// 깊이 한계를 `truncated` 로 알리고, JSON 이 깨지면 실패로 센다.
//
// 그런데 **볼 파일 목록이 루트 두 경로로 고정**이었다:
//
//     const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];
//
// 돌려서 얻은 값 (대조 rc=0 · **루트 파일 대조 rc=1** 로 탐침 유효):
//
//   .claude/settings.json              { apiKeyHelper }            rc=1  옳다
//   apps/web/.claude/settings.json     { apiKeyHelper }            rc=0  구멍
//   worker/.claude/settings.local.json { env.ANTHROPIC_API_KEY }   rc=0  구멍
//   a/b/c/.claude/settings.json        { env.ANTHROPIC_BASE_URL }  rc=0  구멍
//
// 커밋된 설정이 인증 경로를 바꾸면 **워크플로 YAML 은 그대로인데 어느
// 계정이 돈을 내는지가 바뀌고**, 로그의 `인증: …OAUTH_TOKEN` 은 시크릿이
// 비어 있지 않다는 것만 뜻하므로 그 사실을 가린다. 그 파일이 루트에 없으면
// 검사기는 아무것도 적지 않았다 — **못 읽은 것을 "없음"으로 적은 것**이다.
//
// 이 저장소에는 지금 루트의 `.claude/settings.local.json` 하나만
// 추적된다(측정했다). 그래서 아직 쓰이지 않은 모양이고, 이 강화로 main 이
// 빨강이 되지 않는다.
//
// 닫지 않은 것
// ───────────────────────────────────────────────────────────────────
// 공식 문서가 적는 이름 **둘**만 센다. `settings.ci.json` 처럼 다른 이름이
// 적용되는지는 **UNKNOWN 이고 모르는 것을 판정하지 않는다.** 그 자리가
// 닫혔다고 적지 않는다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  SETTINGS_FILE_RE,
  findOverrideKeys,
  settingsFilesIn,
} from './lib/oauth-override-names.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ── ★ 깊이를 묻지 않는다 ──────────────────────────────────────────
test('★ 중첩된 설정 파일도 고른다', () => {
  const got = settingsFilesIn([
    '.claude/settings.json',
    '.claude/settings.local.json',
    'apps/web/.claude/settings.json',
    'worker/.claude/settings.local.json',
    'a/b/c/d/e/.claude/settings.json',
  ]);
  assert.equal(got.length, 5, `루트만 고르면 안 된다: ${got.join(' · ')}`);
});

test('★ 윈도 구분자로 와도 고른다', () => {
  assert.deepStrictEqual(
    settingsFilesIn(['apps\\web\\.claude\\settings.json']),
    ['apps/web/.claude/settings.json']);
});

// ── 대조 — 아닌 것을 고르지 않는다 (거짓 RED 방향) ────────────────
for (const p of [
  'src/settings.json',                  // `.claude/` 아래가 아니다
  '.claude/launch.json',                // 설정 파일이 아니다
  '.claude/settings.json.bak',          // 확장자가 다르다
  '.claude/skills/x/settings.json',     // `.claude/` 바로 아래가 아니다
  'docs/claude/settings.json',          // 점이 없다
  '.claude/settings.ci.json',           // 적용되는지 UNKNOWN — 판정하지 않는다
]) {
  test(`대조 — \`${p}\` 는 고르지 않는다`, () => {
    assert.deepStrictEqual(settingsFilesIn([p]), [],
      '아닌 것을 고르면 멀쩡한 파일에 거짓 RED 가 난다');
  });
}

test('대조 — 같은 경로가 두 번 와도 한 번만 고른다', () => {
  assert.deepStrictEqual(
    settingsFilesIn(['.claude/settings.json', '.claude/settings.json']),
    ['.claude/settings.json']);
});

test('대조 — 빈 목록·null 은 빈 결과다 (던지지 않는다)', () => {
  assert.deepStrictEqual(settingsFilesIn([]), []);
  assert.deepStrictEqual(settingsFilesIn(null), []);
  assert.deepStrictEqual(settingsFilesIn(undefined), []);
});

test('대조 — 정규식이 `.claude/` 를 요구한다', () => {
  assert.equal(SETTINGS_FILE_RE.test('.claude/settings.json'), true);
  assert.equal(SETTINGS_FILE_RE.test('settings.json'), false);
});

// ── 지금 저장소 — 추적되는 설정 파일을 실제로 센다 ────────────────
test('대조 — 지금 추적되는 설정 파일에는 밀어내는 이름이 없다', () => {
  // 목록 사본을 만들지 않기 위해 git 에 직접 묻는다. 값은 읽지 않는다 —
  // `findOverrideKeys` 는 키 이름만 돌려준다.
  const out = execFileSync('git', ['ls-files', '-z'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const files = settingsFilesIn(out.split('\0').filter(Boolean));
  assert.ok(files.length >= 1,
    '설정 파일을 하나도 못 찾았다 — 이 대조가 아무것도 재지 않는다');
  for (const f of files) {

    const { hits, truncated } = findOverrideKeys(JSON.parse(readFileSync(join(ROOT, f), 'utf8')));
    assert.deepStrictEqual(hits.map(h => h.path), [], `${f} 에 밀어내는 키가 있다`);
    assert.equal(truncated, false, `${f}: 끝까지 보지 못했다`);
  }
});
