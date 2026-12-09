// scripts/test-secret-fingerprint-single-source.mjs
//
// **시크릿 지문을 두 벌 만들면 동기화가 영구히 차단된다.**
//
// `scripts/sync-secrets.mjs`는 GitHub Secrets의 값에서 **기준 지문**을 만들고,
// 웹(`/api/system/runtime-health`)과 워커(`worker/src/supabase.ts`)가 적은 지문과
// 대조한다. 셋이 같으면 `SYNCED`, 다르면 `MISMATCH` → `BLOCKED` →
// **신규 진입 차단**이다(`src/lib/ops/secretSync.ts`).
//
// 그 세 생산자 중 스크립트만 **사본**을 들고 있었다:
//
//     const fp = (v) => (v ? createHash('sha256').update(String(v), 'utf8')
//       .digest('hex').slice(0, 6) : null);
//
// 정본(`src/lib/system/fingerprint.ts`)은 `trim()`을 한다. 사본은 안 했다.
// 그래서 GitHub Secrets 값에 앞뒤 공백이 섞이면(붙여넣기로 흔하다) 기준 지문만
// 달라지고, 매 회차 같은 값을 다시 밀고 워커를 재배포하고 또 차단한다 —
// 이 저장소가 적어 둔 "언제나 빨강인 검사는 진짜 어긋난 날의 빨강과 구별되지
// 않는다"가 그대로 일어난다.
//
// 이 시험은 **실제 스크립트를 하위 프로세스로 돌리고** 실제 `syncVerify`·
// `syncReport`를 컴파일해서 부른다. 값은 가짜이고, 토큰을 전부 비워 확인
// 모드로만 돌리므로 아무것도 밀지 않는다(`SYNC_APPLY`를 주지 않는다).
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 글롭에 자동으로 걸린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { stripJsComments } from './lib/strip-comments.mjs';

const REPO = join(dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT = 'scripts/sync-secrets.mjs';

/** 앞뒤 공백이 섞인 값. 가짜다 — 실제 시크릿이 아니다. */
const PADDED = '  https://example-project.supabase.co  ';
const CLEAN = 'https://example-project.supabase.co';

/** 지웠던 사본의 규칙. 되살아나면 이 시험이 알려 준다. */
const copyRule = (v) => (v
  ? createHash('sha256').update(String(v), 'utf8').digest('hex').slice(0, 6) : null);

let CANON = null;
function canonical() {
  if (CANON) return CANON;
  const dir = mkdtempSync(join(tmpdir(), 'fp-canon-'));
  execFileSync(process.execPath, [
    join(REPO, 'node_modules', 'typescript', 'bin', 'tsc'),
    'src/lib/ops/secretSync.ts', 'src/lib/system/fingerprint.ts',
    '--outDir', dir, '--rootDir', 'src/lib',
    '--module', 'commonjs', '--target', 'es2019', '--skipLibCheck', '--esModuleInterop',
  ], { cwd: REPO, stdio: 'pipe' });
  CANON = { dir };
  return CANON;
}
async function loadCanonical() {
  const { dir } = canonical();
  const fp = await import(`file://${join(dir, 'system', 'fingerprint.js')}`);
  const sync = await import(`file://${join(dir, 'ops', 'secretSync.js')}`);
  return { fingerprintOf: fp.fingerprintOf, syncVerify: sync.syncVerify, syncReport: sync.syncReport };
}

/** 실제 스크립트를 확인 모드로 돌려 기준 지문 한 줄을 읽는다 */
function scriptFingerprint(value) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    cwd: REPO, encoding: 'utf8',
    env: {
      ...process.env,
      SUPABASE_URL: value,
      // 아무것도 밀지 않는다 · 망에 나가지 않는다
      SYNC_APPLY: '', FLY_API_TOKEN: '', VERCEL_TOKEN: '', VERCEL_PROJECT_ID: '',
      VERCEL_TEAM_ID: '', APP_URL: '',
    },
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  assert.equal(r.status, 0, `스크립트가 0으로 끝나지 않았다:\n${out.slice(0, 800)}`);
  assert.match(out, /확인 모드입니다/, '확인 모드가 아니다 — 시험이 무언가를 바꿀 수 있다');
  const m = /SUPABASE_URL: 있음 \(지문 ([0-9a-f]{6})\)/.exec(out);
  assert.ok(m, `기준 지문 줄을 찾지 못했다:\n${out.slice(0, 800)}`);
  return m[1];
}

// ── 대조군 ──
test('대조군 — 정본은 앞뒤 공백을 떼고, 공백뿐인 값은 null이다', async () => {
  const { fingerprintOf } = await loadCanonical();
  assert.equal(fingerprintOf(PADDED), fingerprintOf(CLEAN), '정본이 공백을 떼지 않는다');
  assert.equal(fingerprintOf('   '), null, '공백뿐인 값이 null이 아니다');
  assert.equal(fingerprintOf(''), null);
  assert.equal(fingerprintOf(undefined), null);
});

test('대조군 — 지웠던 사본은 정본과 실제로 다르다 (이 시험이 무언가를 잰다)', async () => {
  const { fingerprintOf } = await loadCanonical();
  assert.notEqual(copyRule(PADDED), fingerprintOf(PADDED),
    '사본과 정본이 같다 — 이 시험은 아무것도 재지 못한다');
  assert.notEqual(copyRule('   '), fingerprintOf('   '));
  // 공백이 없으면 둘이 같다 — 차이는 공백에서만 난다
  assert.equal(copyRule(CLEAN), fingerprintOf(CLEAN));
});

// ── 스크립트가 정본과 같은 지문을 만드는가 ──
test('스크립트의 기준 지문은 앞뒤 공백이 있어도 정본과 같다', async () => {
  const { fingerprintOf } = await loadCanonical();
  assert.equal(scriptFingerprint(PADDED), fingerprintOf(PADDED),
    '스크립트가 앱·워커와 다른 지문을 만든다 — MISMATCH로 신규 진입이 차단된다');
});

test('공백이 없는 값에서도 정본과 같다 (고침이 다른 것을 깨지 않았다)', async () => {
  const { fingerprintOf } = await loadCanonical();
  assert.equal(scriptFingerprint(CLEAN), fingerprintOf(CLEAN));
});

// ── 왜 중요한가: 실제 판정으로 결과를 잠근다 ──
//
// 생산자가 갈리면 어떻게 되는지를 **실제 `syncVerify`·`syncReport`**로 적어 둔다.
// 누가 다시 사본을 들이면 위 시험이 먼저 실패하지만, 그때 무엇을 잃는지는
// 이 두 시험이 말해 준다.
test('생산자가 갈리면 MISMATCH → BLOCKED → 신규 진입 차단이다', async () => {
  const { fingerprintOf, syncVerify, syncReport } = await loadCanonical();
  const app = { SUPABASE_URL: fingerprintOf(PADDED), EXCHANGE_ENCRYPTION_KEY: fingerprintOf('k') };
  const verify = syncVerify({
    sourceFp: { SUPABASE_URL: copyRule(PADDED), EXCHANGE_ENCRYPTION_KEY: fingerprintOf('k') },
    webFp: app, workerFp: app, workerStale: false,
  });
  assert.equal(verify.code, 'MISMATCH');
  const report = syncReport({ plan: { steps: [], push: [], bootstrap: [] }, pushed: 2, verify });
  assert.equal(report.outcome, 'BLOCKED');
  assert.equal(report.entryAllowed, false);
});

test('생산자가 하나면 SYNCED → 신규 진입 허용이다', async () => {
  const { fingerprintOf, syncVerify, syncReport } = await loadCanonical();
  const app = { SUPABASE_URL: fingerprintOf(PADDED), EXCHANGE_ENCRYPTION_KEY: fingerprintOf('k') };
  const verify = syncVerify({
    sourceFp: { SUPABASE_URL: fingerprintOf(PADDED), EXCHANGE_ENCRYPTION_KEY: fingerprintOf('k') },
    webFp: app, workerFp: app, workerStale: false,
  });
  assert.equal(verify.code, 'SYNCED');
  const report = syncReport({ plan: { steps: [], push: [], bootstrap: [] }, pushed: 2, verify });
  assert.equal(report.entryAllowed, true);
});

// ── 사본이 되살아나지 않았는가 ──
//
// 설명 주석에 적힌 코드는 코드가 아니다 — 정본으로 주석을 벗기고 본다.
// (이 시험을 처음 쓸 때 원문을 그대로 봤고, 위 머리말의 예시 때문에 실패했다.)
test('스크립트에 지문 사본이 없다 — 정본을 가져다 쓴다', () => {
  const raw = readFileSync(join(REPO, SCRIPT), 'utf8');
  const code = stripJsComments(raw);
  // `join(dir, 'system', 'fingerprint.js')` 형태다 — 슬래시로 찾으면 못 맞춘다.
  // (처음에 그렇게 써서 이 시험이 고친 코드를 "안 고쳤다"고 적었다.)
  assert.match(code, /'system',\s*'fingerprint\.js'/,
    '정본(src/lib/system/fingerprint.ts)을 불러오지 않는다');
  assert.doesNotMatch(code, /createHash\(/,
    '지문 사본이 코드에 남아 있다 — 같은 판단이 두 곳에 있으면 언젠가 갈린다');
});

test('컴파일 출력 경로를 못 박았다 — import 하나로 조용히 깨지지 않는다', () => {
  const code = stripJsComments(readFileSync(join(REPO, SCRIPT), 'utf8'));
  assert.match(code, /'--rootDir',\s*'src\/lib'/,
    "--rootDir 가 없으면 tsc가 입력들의 공통 조상으로 레이아웃을 정한다 — import를 더하면 경로가 바뀐다");
  assert.match(code, /'ops',\s*'secretSync\.js'/);
  assert.match(code, /'system',\s*'fingerprint\.js'/);
});

test.after(() => { try { if (CANON) rmSync(CANON.dir, { recursive: true, force: true }); } catch {} });
