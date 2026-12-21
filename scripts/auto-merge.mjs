// scripts/auto-merge.mjs
//
// **라벨이 붙고 모든 검사가 통과한 PR만 합친다.**
//
// 판단은 여기서 하지 않는다 — `src/lib/ci/autoMergeGate.ts`가 한다.
// 이 파일이 하는 일은 셋뿐이다:
//   1. GitHub에서 사실을 모은다
//   2. 그 사실을 판정기에 넘긴다
//   3. 판정이 merge면 squash로 합치고, 아니면 이유를 PR에 적는다
//
// 왜 판단을 여기 안 두는가
// ────────────────────────
// 이 스크립트는 GitHub Actions 안에서만 돈다. 여기에 조건을 적으면
// **값으로 확인할 방법이 없다** — 실주문 코드를 main에 넣는 판단인데.
// 판정기는 유닛 테스트가 붙어 있고, 그 테스트가 CI에서 매번 돈다.
//
// 강제 머지 경로는 없다
// ─────────────────────
// 이 파일 어디에도 검사를 건너뛰는 분기가 없다. 옵션으로도 두지 않았다.
// 옵션은 언젠가 켜지고, 그때 켜는 사람은 왜 그것이 있는지 모른다.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatherFacts, listOpenPulls } from './lib/pr-facts.mjs';

const TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;   // owner/repo
if (!TOKEN || !REPO) {
  console.error('GITHUB_TOKEN / GITHUB_REPOSITORY 가 없습니다');
  process.exit(1);
}
const [OWNER, NAME] = REPO.split('/');

// ── 판정기를 컴파일해서 불러온다 ──
//
// 판정기는 TypeScript이고 이 스크립트는 node로 돈다. 저장소의 테스트
// 러너가 쓰는 것과 같은 방식으로 tsc에 통과시켜 쓴다 — **사본을 만들지
// 않는다.** 사본이 있으면 한쪽만 고쳐지고, 그때 CI는 초록인데 실제
// 머지 판정은 옛 규칙으로 돈다.
function loadGate() {
  const dir = mkdtempSync(join(tmpdir(), 'traigo-gate-'));
  const tsc = join('node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tsc)) throw new Error('typescript를 찾지 못했습니다 — npm ci 먼저');
  execFileSync(process.execPath, [
    tsc, 'src/lib/ci/autoMergeGate.ts', 'src/lib/ci/deployDispatch.ts',
    'src/lib/ci/autoRebase.ts', 'src/lib/ci/gateBackfill.ts',
    '--outDir', dir, '--module', 'commonjs', '--target', 'es2019',
    '--skipLibCheck', '--esModuleInterop',
  ], { stdio: 'pipe' });
  return dir;
}

/**
 * **워크플로 job 이름과 판정기의 자기 이름이 실제로 같은가.**
 *
 * 둘이 어긋나면 조용히 망가진다 — 판정기가 자기 검사를 못 알아보고
 * "아직 도는 검사가 있습니다"로 자기를 기다리다가, 라벨을 붙인 그
 * 실행에서는 영원히 안 합쳐진다. 로그만 보면 정상처럼 보인다.
 *
 * 그래서 여기서 파일을 직접 읽어 확인하고, 다르면 **판정을 시작하지도
 * 않는다.** 조용히 틀리는 쪽이 언제나 더 나쁘다.
 */
function assertSelfCheckWired(selfName) {
  const path = '.github/workflows/auto-merge.yml';
  if (!existsSync(path)) throw new Error(`${path}을 찾지 못했습니다`);
  const yml = readFileSync(path, 'utf8');
  // `jobs:` 아래만 본다 — `on:` 아래 트리거 이름도 같은 들여쓰기라서
  // 통째로 훑으면 트리거를 job으로 착각한다.
  const at = yml.search(/^jobs:$/m);
  if (at < 0) throw new Error(`${path}에 jobs: 블록이 없습니다`);
  const jobs = [...yml.slice(at).matchAll(/^ {2}([A-Za-z0-9_-]+):$/gm)].map(m => m[1]);
  if (!jobs.includes(selfName)) {
    throw new Error(
      `워크플로 job 이름이 판정기의 SELF_CHECK_NAME('${selfName}')과 다릅니다. `
      + `찾은 job: ${jobs.join(', ') || '(없음)'} — `
      + '이대로 두면 판정기가 자기 검사를 기다리다 영원히 안 합칩니다.');
  }
}

/**
 * **필수 검사 이름이 실제 워크플로의 job 이름과 같은가.**
 *
 * `REQUIRED_CHECKS`에 오타가 있으면 그 이름의 검사는 영원히 '없음'이
 * 되어 **모든 PR이 REQUIRED_CHECK_MISSING으로 막힌다.** 반대로 워크플로
 * job 이름만 바꾸면 같은 일이 난다.
 *
 * 막히는 쪽이라 위험하지는 않지만, 원인이 안 보이면 사람이 게이트를
 * 꺼 버린다. 그래서 시작할 때 파일로 확인하고 다르면 이름을 대 준다.
 */
function assertRequiredChecksWired(required) {
  const names = Array.isArray(required) ? required : [];
  if (names.length === 0) {
    throw new Error('REQUIRED_CHECKS가 비어 있습니다 — 검사 없이 합쳐질 수 있습니다');
  }
  const path = '.github/workflows/ci.yml';
  if (!existsSync(path)) throw new Error(`${path}을 찾지 못했습니다`);
  const yml = readFileSync(path, 'utf8');
  const at = yml.search(/^jobs:$/m);
  if (at < 0) throw new Error(`${path}에 jobs: 블록이 없습니다`);
  const jobs = [...yml.slice(at).matchAll(/^ {2}([A-Za-z0-9_-]+):$/gm)].map(m => m[1]);
  const missing = names.filter(n => !jobs.includes(n));
  if (missing.length > 0) {
    throw new Error(
      `필수 검사 이름이 ${path}의 job에 없습니다: ${missing.join(', ')} — `
      + `찾은 job: ${jobs.join(', ') || '(없음)'}. `
      + '이대로 두면 모든 PR이 REQUIRED_CHECK_MISSING으로 막힙니다');
  }
}

/**
 * **망 오류는 답이 아니다 — 그런데 던지면 회차 전체가 죽는다.**
 *
 * 2026-11-19 run 44543639837: 빈 게이트를 수십 건 메우던 중에
 * `fetch failed` 한 번으로 실행이 exit 1 로 끝났다. 그 앞까지 메운 것은
 * 남았지만 나머지 PR 은 그 회차에 아예 보지 못했고, 왜 멈췄는지는
 * 한 줄짜리 `fetch failed` 뿐이었다.
 *
 * 게이트 메우기가 호출 수를 한 회차에 ~100 개 늘렸으니, 일시적 실패를
 * 만날 확률도 그만큼 커졌다. 그래서 **던지지 않고 `ok: false` 로
 * 돌려준다** — 부르는 쪽은 이미 전부 `!ok` 를 다루고 있다.
 *
 * `status: 0` 은 "HTTP 응답을 받지 못했다"는 뜻이다. 404 와 구별된다 —
 * 404 는 서버가 없다고 답한 것이고 0 은 **묻지도 못한 것**이다.
 * 게이트 메우기는 이 둘을 다르게 읽는다: 못 물었으면 적지 않는다.
 */
async function api(path, init = {}) {
  let r;
  try {
    r = await fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers || {}),
      },
    });
  } catch (e) {
    return { ok: false, status: 0, body: { message: `fetch 실패: ${e?.message || e}` } };
  }
  let text;
  try { text = await r.text(); } catch (e) {
    return { ok: false, status: r.status, body: { message: `본문을 읽지 못했습니다: ${e?.message || e}` } };
  }
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { ok: r.ok, status: r.status, body };
}

async function graphql(query, variables) {
  // api() 와 같은 이유로 던지지 않는다 — 망 오류 하나가 회차를 죽이지 않게.
  let r;
  try {
    r = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
  } catch (e) {
    return { ok: false, body: { errors: [{ message: `fetch 실패: ${e?.message || e}` }] } };
  }
  const j = await r.json().catch(() => null);
  return { ok: r.ok && !j?.errors, body: j };
}

/** 이 판정 코멘트는 하나만 유지한다 — 매번 새로 달면 PR이 잡음으로 덮인다 */
async function upsertComment(number, body) {
  const list = await api(`/repos/${REPO}/issues/${number}/comments?per_page=100`);
  const mine = (list.ok && Array.isArray(list.body) ? list.body : [])
    .find(c => String(c.body || '').includes('<!-- traigo-auto-merge -->'));
  if (mine) {
    await api(`/repos/${REPO}/issues/comments/${mine.id}`,
      { method: 'PATCH', body: JSON.stringify({ body }) });
  } else {
    await api(`/repos/${REPO}/issues/${number}/comments`,
      { method: 'POST', body: JSON.stringify({ body }) });
  }
}

async function main() {
  const outDir = loadGate();
  const { autoMergeGate, gateComment, AUTO_MERGE_LABEL, SELF_CHECK_NAME, REQUIRED_CHECKS } =
    await import(`file://${join(outDir, 'autoMergeGate.js')}`);
  const {
    deployDispatchPlan, deployDispatchRequest, dispatchResultNote,
    migrateDispatchPlan, migrateDispatchRequest, migrateResultNote,
  } = await import(`file://${join(outDir, 'deployDispatch.js')}`);
  const { gateBackfillVerdict, gateBackfillOutput } =
    await import(`file://${join(outDir, 'gateBackfill.js')}`);

  assertSelfCheckWired(SELF_CHECK_NAME);
  assertRequiredChecksWired(REQUIRED_CHECKS);

  const only = process.env.PR_NUMBER ? Number(process.env.PR_NUMBER) : null;

  // **30분 안전망은 열린 PR 전부를 훑어야 한다.** 예전에는 첫 장(100개)만
  // 훑었다 — 열린 PR이 225개일 때 첫 장 밖의 라벨 붙은 PR은 이 그물로는
  // 영원히 합쳐지지 않고, 왜 안 합쳐지는지 아무 데도 안 남았다.
  const listed = await listOpenPulls({ api, repo: REPO });
  if (!listed.ok) {
    console.error('PR 목록을 읽지 못했습니다:', listed.status);
    process.exit(1);
  }
  // 다 못 읽었으면 **적어 둔다.** 훑지 못한 PR을 "합칠 것 없음"으로 읽지 않는다.
  if (!listed.complete) {
    console.log(`⚠ PR 목록을 다 읽지 못했습니다 — ${listed.pages}장까지 ${listed.all.length}개`
      + (listed.failedPage ? ` (${listed.failedPage}장에서 HTTP ${listed.status})` : ' (장 수 상한)')
      + '. 이 회차는 열린 PR 전부를 보지 못했습니다.');
  }
  const prs = listed.all.filter(p => (only == null || p.number === only));

  // ══════════════ 빈 게이트를 메운다 ══════════════
  //
  // `auto-merge-gate`는 **라벨과 무관하게 모든 PR의 필수 검사**다. 그런데
  // 그 체크는 아무도 PR을 판정해서 만드는 것이 아니라, 이 워크플로의 job이
  // 그 커밋 위에서 돌았다는 부산물로 생긴다. run이 줄에서 밀리면 체크가
  // 통째로 안 생기고 — **빨갛지 않고 아예 없어서** — PR이 이유 없이 막힌다.
  //
  // 그리고 30분 안전망은 그걸 못 고친다. `schedule` 실행의 `head_sha`는
  // main이라 그 실행이 만드는 체크는 PR head에 안 붙는다.
  //
  // 그래서 여기서 PR head를 직접 보고, 없을 때만 적는다. 판정은
  // `src/lib/ci/gateBackfill.ts`에 있고 시험이 붙어 있다.
  //
  // **라벨 검사보다 앞이다.** 라벨 없는 PR도 이 체크가 있어야 합쳐질 수 있다.
  const RUN_URL = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
    && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null;
  let filled = 0, unreadable = 0;
  for (const brief of prs) {
    const sha = brief?.head?.sha;
    if (typeof sha !== 'string' || !sha) {
      unreadable += 1;
      console.log(`#${brief?.number} 게이트 확인 못 함 — head SHA가 없습니다`);
      continue;
    }
    const got = await api(
      `/repos/${REPO}/commits/${sha}/check-runs`
      + `?check_name=${encodeURIComponent(SELF_CHECK_NAME)}&per_page=100`);
    const runs = got.ok && Array.isArray(got.body?.check_runs) ? got.body.check_runs : null;
    const v = gateBackfillVerdict({ selfName: SELF_CHECK_NAME, checkRuns: runs });
    if (v.code === 'UNREADABLE') {
      unreadable += 1;
      console.log(`#${brief.number} ${v.reason}${got.ok ? '' : ` (HTTP ${got.status})`}`);
      continue;
    }
    if (!v.publish) continue;

    const out = gateBackfillOutput({ runUrl: RUN_URL });
    const made = await api(`/repos/${REPO}/check-runs`, {
      method: 'POST',
      body: JSON.stringify({
        name: SELF_CHECK_NAME,
        head_sha: sha,
        status: 'completed',
        conclusion: 'success',
        output: { title: out.title, summary: out.summary },
      }),
    });
    if (made.ok) {
      filled += 1;
      console.log(`#${brief.number} 게이트를 메웠습니다 — ${sha.slice(0, 7)}`);
    } else {
      // **포크 PR의 head는 이 저장소에 없다.** 422가 정상이다 — 적고 넘어간다.
      unreadable += 1;
      console.log(`#${brief.number} 게이트를 메우지 못했습니다 — HTTP ${made.status}`
        + ` ${made.body?.message || ''}`);
    }
  }
  if (filled || unreadable) {
    console.log(`게이트 메움 ${filled}건 · 확인 못 함 ${unreadable}건 (확인 못 한 것은 통과로 적지 않습니다)`);
  }

  let merged = 0;
  for (const brief of prs) {
    // 라벨이 없으면 API를 더 부르지 않는다 — 레이트리밋을 아낀다.
    const labels = (brief.labels || []).map(l => l.name);
    if (!labels.includes(AUTO_MERGE_LABEL)) {
      console.log(`#${brief.number} 건너뜀 — 라벨 없음`);
      continue;
    }

    // 사실 수집은 `scripts/lib/pr-facts.mjs`가 한다 — **보고기와 같은 파일이다.**
    // 여기서 따로 만들면 보고서가 "올려도 된다"고 한 PR을 이 러너가 막는다.
    const facts = await gatherFacts({
      api, graphql, repo: REPO, owner: OWNER, name: NAME,
      number: brief.number, log: m => console.log(m),
    });
    if (!facts) continue;
    const pr = { number: facts.number, head: { sha: facts.headSha } };
    const headSha = facts.headSha;

    const v = autoMergeGate(facts);
    console.log(`#${pr.number} ${v.merge ? 'MERGE' : v.code} — ${v.reason}`);
    await upsertComment(pr.number, gateComment({ number: pr.number, headSha }, v));

    if (!v.merge) continue;

    const r = await api(`/repos/${REPO}/pulls/${pr.number}/merge`, {
      method: 'PUT',
      body: JSON.stringify({
        merge_method: 'squash',
        // **이 SHA일 때만 합친다.** 판정과 머지 사이에 새 커밋이 들어오면
        // GitHub이 409로 거절한다 — 검사 안 된 코드가 들어가는 것을 막는다.
        sha: headSha,
      }),
    });
    if (r.ok && r.body?.merged === true) {
      merged++;
      console.log(`#${pr.number} 합쳤습니다`);
      await upsertComment(pr.number,
        `<!-- traigo-auto-merge -->\n✅ **자동 머지 완료** · \`${headSha.slice(0, 7)}\` (squash)`);
    } else {
      const why = r.body?.message || `HTTP ${r.status}`;
      console.log(`#${pr.number} 머지 실패: ${why}`);
      await upsertComment(pr.number,
        `<!-- traigo-auto-merge -->\n❌ **자동 머지가 거절됐습니다** · \`${headSha.slice(0, 7)}\`\n\n`
        + `${why}\n\n조건을 다시 확인한 뒤 다음 신호에서 재시도합니다. 강제로 합치지 않습니다.`);
    }
  }

  // ── 합쳤으면 **배포까지 부른다** ──
  //
  // 여기가 없어서 #128·#129가 main에만 있고 Fly에는 없었다.
  // `secrets.GITHUB_TOKEN`으로 만든 push는 워크플로를 발동시키지 않으므로
  // main에서는 ci도 fly-deploy도 안 돈다. 그래서 fly-deploy의
  // `workflow_run` 가드가 받을 "main의 ci"는 애초에 존재하지 않았고,
  // 실제로 도착한 PR 브랜치 ci는 전부 skipped 처리됐다 —
  // **로그에는 실행이 남아서 배포가 도는 것처럼 보였다.**
  //
  // `workflow_dispatch`는 그 재귀 방지의 명시적 예외라 GITHUB_TOKEN으로도
  // 새 실행이 만들어진다. 머지가 끝난 뒤에 부르므로 checkout이 잡는
  // main은 반드시 합쳐진 코드다.
  // ── 남은 PR을 곧바로 끌어올린다 ──
  //
  // main이 움직이면 `auto-merge` 라벨이 붙은 다른 PR은 전부 뒤처진다.
  // 파일이 겹치는 것은 곧바로 충돌 상태가 되고, 그때부터 자동 머지는
  // 영원히 "병합 충돌이 있습니다"만 적는다 — 라벨은 붙어 있고 검사도
  // 초록인데 아무 일도 안 일어난다.
  //
  // **push 신호를 기다릴 수 없다.** GITHUB_TOKEN이 만든 push는 워크플로를
  // 발동시키지 않는다(재귀 방지). `workflow_dispatch`가 그 예외다.
  const { rebaseDispatchPlan, rebaseDispatchRequest } =
    await import(`file://${join(outDir, 'autoRebase.js')}`);
  const rp = rebaseDispatchPlan({ merged, hasToken: !!TOKEN });
  console.log(`재배치: ${rp.code} — ${rp.reason}`);
  if (rp.dispatch) {
    const rq = rebaseDispatchRequest(REPO);
    const rr = await api(rq.path, { method: rq.method, body: rq.body });
    console.log(rr.ok
      ? 'auto-rebase 실행을 요청했습니다 — 깨끗하게 재배치되는 PR만 끌어올립니다'
      : `⚠ auto-rebase를 부르지 못했습니다 (HTTP ${rr.status}) — 30분 뒤 안전망이 훑습니다`);
  }

  // ── 마이그레이션이 먼저다 ──
  //
  // **`migrate.yml`은 한 번도 실제로 돈 적이 없었다.** `workflow_run:
  // [ci]`로 깨우게 돼 있었는데, `ci`는 PR에서만 돈다 — 자동 머지가
  // main을 움직여도 main에서 ci가 새로 돌지 않으므로 도착하는 이벤트는
  // 언제나 PR 브랜치의 것이고, job의 `head_branch == 'main'` 가드가
  // 전부 걸러냈다. 33번 실행이 전부 skipped였고, 2026-08-21에 운영
  // DB에는 마이그레이션 62개가 전부 PENDING이었다.
  //
  // fly-deploy가 받은 진짜 해법(`workflow_dispatch`)을 여기도 준다.
  // **배포보다 먼저 부른다** — 코드만 앞서 나가면 새 코드가 없는 칸을
  // 읽고 조용히 틀린다.
  const mp = migrateDispatchPlan({ merged, hasToken: !!TOKEN });
  console.log(`마이그레이션: ${mp.code} — ${mp.reason}`);
  if (mp.dispatch) {
    const mreq = migrateDispatchRequest(REPO);
    const mr = await api(mreq.path, { method: mreq.method, body: mreq.body });
    console.log(migrateResultNote({ ok: mr.ok, status: mr.status, message: mr.body?.message ?? null }));
  }

  const dp = deployDispatchPlan({ merged, hasToken: !!TOKEN });
  console.log(`배포: ${dp.code} — ${dp.reason}`);
  if (dp.dispatch) {
    const req = deployDispatchRequest(REPO);
    const r = await api(req.path, { method: req.method, body: req.body });
    console.log(dispatchResultNote({ ok: r.ok, status: r.status, message: r.body?.message ?? null }));
  }

  // 기존 배포/스키마 후처리를 유지하면서, 자동 병합 push가 생략한 CI도 요청한다.
  const { mainCiDispatchPlan, mainCiDispatchRequest, mainCiDispatchReceipt } =
    await import(`file://${join(outDir, 'deployDispatch.js')}`);
  const ci = mainCiDispatchPlan({ merged, hasToken: !!TOKEN });
  console.log(`main CI: ${ci.code} — ${ci.reason}`);
  if (ci.dispatch) {
    let receipt;
    try {
      const req = mainCiDispatchRequest(REPO);
      const r = await api(req.path, { method: req.method, body: req.body, signal: AbortSignal.timeout(10000) });
      receipt = mainCiDispatchReceipt({ ok: r.ok, status: r.status });
    } catch {
      receipt = mainCiDispatchReceipt({ ok: false, status: 0 });
    }
    console.log(receipt.note);
    if (!receipt.accepted) process.exitCode = 1;
  }

  console.log(`끝 — ${merged}건 합침`);
}

main().catch(e => { console.error(e?.message || e); process.exit(1); });
