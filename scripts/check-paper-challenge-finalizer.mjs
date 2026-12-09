#!/usr/bin/env node
// scripts/check-paper-challenge-finalizer.mjs
//
// **생명주기를 미는 경로가 계약대로 생겼는가 — 글자가 아니라 조건으로 본다.**
//
// 무엇을 지키는가
// ───────────────
//   ① `086`은 ADDITIVE다. 머지되면 자동 적용되므로 위험도가 바뀌면 알아야 한다
//   ② 중재에 `now()`를 쓰지 않는다 — 트랜잭션 시작 시각은 잠금을 기다린 만큼
//      낡아서, 검사가 초록인 채로 만료 race가 되살아난다
//   ③ 잠금 순서: 계좌를 챌린지보다 **먼저** 잠근다
//   ④ 신선도 검사는 잠금을 **다 잡은 뒤**에 온다
//   ⑤ 진입 가드가 보는 상태 집합은 `{RUNNING}` 하나다 (READY도 막는다)
//   ⑥ finalizer는 돈을 만들지 않는다 — 잔고 UPDATE·원장 INSERT 0
//   ⑦ 084가 고친 표-한정 참조가 `086`에도 전부 남아 있다
//   ⑧ 새 상태가 TS·워커까지 실제로 배선됐다
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { loadPlan } from './gen-migration-manifest.mjs';
import { stripJsComments } from './lib/strip-comments.mjs';

const MIG   = 'supabase/migrations/086_paper_challenge_finalizer.sql';
const PREV  = 'supabase/migrations/085_paper_challenge_accounting.sql';
const STORE = 'src/lib/engine/paperStore.ts';
const DISP  = 'src/lib/engine/paperDispatch.ts';
const ROUTE = 'src/app/api/paper/challenge-sweep/route.ts';
const WORKER = 'worker/src/index.ts';

const fails = [];
const notes = [];
const fail = m => fails.push(m);
const read = p => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

/**
 * 주석을 걷어낸다. **주석 속 글자를 코드로 읽지 않는다.**
 *
 * 줄 전체 주석만 지우면 안 된다 — `clock_timestamp();  -- now()가 아니다`
 * 같은 꼬리 주석이 남아서, 규칙을 **설명하는 문장**이 규칙 위반으로 읽힌다.
 * 실제로 이 검사기가 처음에 그렇게 틀렸다.
 *
 * 문자열 안의 `--`는 건드리지 않는다(앞쪽 따옴표 수가 짝수일 때만 자른다).
 */
const strip = (s) => String(s ?? '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((line) => {
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === "'") quoted = !quoted;
      else if (!quoted && line[i] === '-' && line[i + 1] === '-') return line.slice(0, i);
    }
    return line;
  })
  .join('\n');

/** plpgsql/sql 함수 본문을 뽑는다. 여는 달러 표식과 같은 표식까지가 본문이다. */
function body(sql, name) {
  const decl = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+${name.replace(/\./g, '\\.')}\\s*\\(`, 'i');
  const m = decl.exec(sql);
  if (!m) return null;
  const tag = /\$([A-Za-z_]\w*)?\$/.exec(sql.slice(m.index));
  if (!tag) return null;
  const open = m.index + tag.index + tag[0].length;
  const close = sql.indexOf(tag[0], open);
  return close < 0 ? null : sql.slice(open, close);
}

const raw = read(MIG);
if (!raw) fail(`${MIG}을 읽지 못했습니다`);
const sql = strip(raw);

// ── ① 위험도 ──
if (raw) {
  const plan = await loadPlan();
  const c = plan.classifyMigration(raw);
  if (c.risk !== 'ADDITIVE') {
    fail(`${MIG}의 위험도가 ${c.risk}입니다 — ADDITIVE가 아니면 자동 적용되지 않습니다`
      + ' (시그니처를 바꿔 DROP FUNCTION이 들어왔는지 보세요)');
  } else {
    notes.push('086은 ADDITIVE — 머지되면 자동 적용된다');
  }
}

// ── ② 중재에 now()를 쓰지 않는다 ──
const ARBITERS = [
  'public.paper_event_time_guard',
  'public.paper_challenge_expiry_eligible',
  'public.paper_challenge_sweep_due',
  'public.paper_challenge_finalize',
];
for (const fn of ARBITERS) {
  const b = body(sql, fn);
  if (b == null) { fail(`${fn}을 찾지 못했습니다`); continue; }
  if (/\bnow\s*\(\s*\)|\bCURRENT_TIMESTAMP\b/i.test(b)) {
    fail(`${fn}이 now()/CURRENT_TIMESTAMP를 씁니다`
      + ' — 트랜잭션 시작 시각이라 잠금을 오래 기다린 트랜잭션이 옛 시각으로 통과합니다.'
      + ' 중재에는 clock_timestamp()를 쓰세요');
  }
  if (!/clock_timestamp\s*\(\s*\)/i.test(b) && fn !== 'public.paper_challenge_expiry_eligible') {
    // expiry_eligible은 자기 안에서 읽고, 나머지도 읽어야 한다
  }
}

// ── ③④ 잠금 순서와 신선도 위치 ──
/**
 * 어느 표를 먼저 **잠그는가**.
 *
 * `FOR UPDATE`에서 **뒤로** 읽어 대상 표를 정한다. 표 이름에서 앞으로 훑으면,
 * 잠그지 않고 읽는 조회가 200자 뒤의 다른 `FOR UPDATE`에 붙어 엉뚱한 위치가
 * 나온다 — 실제로 이 검사기가 그렇게 틀렸다(스윕은 대상을 먼저 읽는다).
 */
function firstLockAt(b, table) {
  for (const m of b.matchAll(/FOR\s+UPDATE/gi)) {
    const before = b.slice(Math.max(0, m.index - 260), m.index);
    const owner = [...before.matchAll(/public\.(paper_accounts|paper_challenges)/gi)].pop();
    if (owner && owner[1].toLowerCase() === table) return m.index;
  }
  return -1;
}

function lockOrder(b, label) {
  const acct = firstLockAt(b, 'paper_accounts');
  const chal = firstLockAt(b, 'paper_challenges');
  if (acct < 0) { fail(`${label}이 계좌를 잠그지 않습니다`); return null; }
  if (chal < 0) { fail(`${label}이 챌린지를 잠그지 않습니다`); return null; }
  if (acct > chal) {
    fail(`${label}이 챌린지를 계좌보다 먼저 잠급니다`
      + ' — paper_settle_close는 계좌를 쥐고 챌린지를 기다리므로 순환이 생깁니다');
    return null;
  }
  return { acct, chal };
}
for (const [fn, label] of [
  ['public.paper_challenge_sweep_due', '스윕'],
  ['public.paper_challenge_finalize', '마감'],
]) {
  const b = body(sql, fn);
  if (b) lockOrder(b, label);
}

for (const [file, fn, label] of [
  [MIG, 'public.paper_open_position', '진입'],
  [MIG, 'public.paper_settle_close', '청산'],
]) {
  const b = body(strip(read(file) ?? ''), fn);
  if (b == null) { fail(`${fn}을 ${file}에서 찾지 못했습니다`); continue; }
  const o = lockOrder(b, label);
  const guard = b.search(/paper_event_time_guard/);
  if (guard < 0) {
    fail(`${label}이 사건 시각 신선도를 보지 않습니다`);
  } else if (o && guard < o.chal) {
    fail(`${label}의 신선도 검사가 잠금보다 앞에 있습니다`
      + ' — 잠금을 기다리는 동안 시각이 낡아 만료와 같은 직렬화 안에서 비교되지 않습니다');
  }
  // **챌린지 계좌에만 건다.** 일반 계좌 동작은 그대로여야 한다.
  const scoped = new RegExp(
    `IF\\s+v_challenge\\s+IS\\s+NOT\\s+NULL\\s+THEN[\\s\\S]{0,200}?paper_event_time_guard`, 'i');
  if (!scoped.test(b)) {
    fail(`${label}의 신선도 검사가 챌린지 계좌로 좁혀져 있지 않습니다`
      + ' — 일반 모의 계좌에 걸면 이득 없는 새 실패 모드가 생깁니다');
  }
}

// ── ⑤ 진입 가드가 보는 상태 집합 ──
{
  const b = body(sql, 'public.paper_open_position') ?? '';
  const m = /IF\s+v_challenge\s+IS\s+NOT\s+NULL\s+AND\s+([\s\S]*?)\s+THEN\s*\n\s*RETURN QUERY SELECT 'CHALLENGE_NOT_RUNNING'/i.exec(b);
  if (!m) {
    fail(`${MIG}의 진입 가드(CHALLENGE_NOT_RUNNING)를 찾지 못했습니다`);
  } else {
    const states = Array.from(new Set(
      (m[1].match(/'(READY|RUNNING|CLOSING|CLOSED)'/g) ?? []).map(s => s.slice(1, -1))));
    // 조건: 가드가 **허용**하는 상태를 하나만 지목해야 한다. 금지 목록을 나열하면
    // 상태가 늘 때마다 조용히 열린다.
    if (states.length !== 1 || states[0] !== 'RUNNING') {
      fail(`${MIG}의 진입 가드가 보는 상태가 {${states.join(', ')}}입니다`
        + ' — 허용은 RUNNING 하나여야 합니다. 금지 목록을 나열하면 READY가 열립니다');
    } else {
      notes.push('진입은 RUNNING에서만 — 금지 목록이 아니라 허용 하나로 적혀 있다');
    }
  }
}

// ── ⑥ finalizer는 돈을 만들지 않는다 ──
{
  const b = body(sql, 'public.paper_challenge_finalize') ?? '';
  if (/UPDATE\s+public\.paper_accounts[\s\S]{0,200}?\bbalance\s*=/i.test(b)) {
    fail('마감이 잔고를 직접 고칩니다 — 돈은 paper_money_apply 하나만 지나야 합니다');
  }
  if (/INSERT\s+INTO\s+public\.paper_challenge_cashflows/i.test(b)) {
    fail('마감이 원장에 직접 적습니다 — 돈 경로가 둘이 됩니다');
  }
  if (!/terminal_status\s*=\s*c\.close_intent/i.test(b)) {
    fail('마감이 최종 상태를 동결된 사유의 복사로 적지 않습니다'
      + ' — 마지막 잔고를 보고 다시 판단하면 083의 제약이 거부합니다');
  }
  if (!/COUNT\(\*\)[\s\S]{0,200}?paper_positions[\s\S]{0,200}?'open'/i.test(b)) {
    fail('마감이 열린 포지션 수를 세지 않습니다');
  }
  if (!/SUM\(f\.amount\)/i.test(b)) {
    fail('마감이 원장과 잔고를 대조하지 않습니다');
  }
  if (!/AND\s+c\.status\s*=\s*'CLOSING'/i.test(b)) {
    fail('마감이 CLOSING을 CAS 조건으로 걸지 않습니다 — 둘이 붙으면 두 번 닫힙니다');
  }
}

// ── ⑦ 084의 표-한정 참조 보존 ──
{
  const prev = strip(read(PREV) ?? '');
  for (const fn of ['public.paper_open_position', 'public.paper_settle_close']) {
    const a = body(prev, fn), b = body(sql, fn);
    if (!a || !b) { fail(`${fn} 대조 실패 — 한쪽을 읽지 못했습니다`); continue; }
    const refs = t => new Set(t.match(/\b(?:pp|a|c)\.[a-z_]+/g) ?? []);
    const missing = [...refs(a)].filter(r => !refs(b).has(r));
    if (missing.length) {
      fail(`${fn}에서 085의 표-한정 참조가 빠졌습니다: ${missing.join(', ')}`
        + ' — 084가 고친 42702가 되살아납니다');
    }
  }
  notes.push('084가 고친 표-한정 참조가 086에도 전부 남아 있다');
}

// ── 배선 판정: **TS AST로 tick() 안의 실제 await 호출만 센다** ──
//
// 예전에는 정규식 하나였다:
//
//     /pollChallengeSweep\s*\(\s*isMain\s*\)/
//
// 이것은 **두 방향으로 틀렸다.**
//
//   ① 더 안전한 코드를 거부한다. 긴 tick 중 임차를 다시 확인하는
//      `pollChallengeSweep((await mainLease?.allowed()) === true)`가
//      "배선 안 됨"으로 찍힌다. 검사기의 목적은 "배선됐는가"인데
//      **무엇을 넘기는지 철자까지** 못박고 있었다.
//   ② 가짜 배선을 통과시킨다. 문자열 리터럴·주석 안의 같은 글자,
//      그리고 `tick` 바깥의 호출이 전부 초록이 된다. 거짓 초록은
//      검사가 없는 것보다 나쁘다 — 켜져 있는 것처럼 보이기 때문이다.
//
// 그래서 파싱해서 본다. 받아들이는 관문은 둘뿐이다:
//   · `isMain`
//   · `(await mainLease?.allowed()) === true`
// `?.`가 빠지거나 `==`로 느슨해지거나 역전되면 통과시키지 않는다.
function challengeSweepWired(worker) {
  const source = ts.createSourceFile('worker.ts', worker, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  const safeGate = (arg) => {
    if (ts.isIdentifier(arg)) return arg.text === 'isMain';
    if (!ts.isBinaryExpression(arg)
      || arg.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken
      || arg.right.kind !== ts.SyntaxKind.TrueKeyword) return false;
    const left = ts.isParenthesizedExpression(arg.left) ? arg.left.expression : arg.left;
    if (!ts.isAwaitExpression(left) || !ts.isCallExpression(left.expression)) return false;
    const call = left.expression;
    const prop = call.expression;
    return call.arguments.length === 0 && ts.isPropertyAccessExpression(prop)
      && prop.questionDotToken?.kind === ts.SyntaxKind.QuestionDotToken
      && ts.isIdentifier(prop.expression) && prop.expression.text === 'mainLease'
      && prop.name.text === 'allowed';
  };
  const visit = (node) => {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === 'pollChallengeSweep' && node.arguments.length === 1
      && ts.isAwaitExpression(node.parent) && safeGate(node.arguments[0])) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'tick' && statement.body) {
      visit(statement.body);
    }
  }
  return found;
}

// **검사기 자신을 먼저 검사한다.** 호출 삭제·우회뿐 아니라
// 문자열·템플릿·정규식·주석 위장과 tick 바깥 호출도 전부 RED여야 한다.
for (const [label, source, expected] of [
  ['기존 main 게이트', 'async function tick() { await pollChallengeSweep(isMain); }', true],
  ['임차 갱신 게이트', 'async function tick() { await pollChallengeSweep((await mainLease?.allowed()) === true); }', true],
  ['호출 삭제', 'async function tick() {}', false],
  ['강제 true', 'async function tick() { await pollChallengeSweep(true); }', false],
  ['게이트 역전', 'async function tick() { await pollChallengeSweep((await mainLease?.allowed()) !== true); }', false],
  ['줄 주석 위장', 'async function tick() { // await pollChallengeSweep(isMain);\n}', false],
  ['블록 주석 위장', 'async function tick() { /* await pollChallengeSweep(isMain); */ }', false],
  ['작은따옴표 문자열 위장', "async function tick() { const x = 'await pollChallengeSweep(isMain);'; }", false],
  ['큰따옴표 문자열 위장', 'async function tick() { const x = "await pollChallengeSweep(isMain);"; }', false],
  ['템플릿 문자열 위장', 'async function tick() { const x = `await pollChallengeSweep((await mainLease?.allowed()) === true);`; }', false],
  ['정규식 리터럴 위장', 'async function tick() { const x = /await pollChallengeSweep\\(isMain\\);/; }', false],
  ['tick 바깥 호출', 'async function other() { await pollChallengeSweep(isMain); } async function tick() {}', false],
  ['잘못된 인수', 'async function tick() { await pollChallengeSweep(false); }', false],
  ['optional 관문 누락', 'async function tick() { await pollChallengeSweep((await mainLease.allowed()) === true); }', false],
  ['동등 비교로 약화', 'async function tick() { await pollChallengeSweep((await mainLease?.allowed()) == true); }', false],
]) {
  if (challengeSweepWired(source) !== expected) fail(`챌린지 스윕 검사기 자체 회귀: ${label}`);
}

// ── ⑧ 새 상태와 스윕이 실제로 배선됐는가 ──
{
  // ── 여기서는 **TS 주석을 먼저 벗긴다** ──
  //
  //   이 블록만 원문 글자를 그대로 봤다. 위쪽 SQL 판정은 `strip`을 쓰는데
  //   ⑧은 `read(...)`를 바로 `includes`/정규식에 넣었다. `ed00c1a4`에서
  //   실제로 쟀다 (`scripts/test-finalizer-ts-comment-scope.mjs`가 같은 것을
  //   잰다). 대조군: 원본 rc=0, 실제로 떼면 rc=1.
  //
  //     거짓 초록 — `paperStore.ts`에서 `CHALLENGE_NOT_RUNNING`을 **코드에서
  //       떼고** `// …`로만 적어 두면 rc=0이었다. 그 상태가 바로 아래 적힌
  //       고장이다 — 모르는 상태는 ERROR로 떨어져 정상 거절이 오류로 보고된다.
  //     거짓 초록 — `paperDispatch.ts`도 같다(FAILED로 떨어진다).
  //     거짓 초록 — 라우트의 `closePaperPosition`을 떼고 블록 주석에만 두면 rc=0.
  //     거짓 초록 — 워커의 `api/paper/challenge-sweep` 경로도 같다.
  //     거짓 빨강 — 라우트가 잔고를 **직접 건드리지 않는다고 주석에 적기만** 해도
  //       "잔고나 원장을 직접 건드립니다"로 rc=1이었다. 그러면 사람은 규칙을
  //       지키는 대신 주석을 지우는 쪽으로 배운다.
  //
  //   정본 하나(`scripts/lib/strip-comments.mjs`)를 쓴다. 판단을 검사기마다
  //   복사해 두면 언젠가 한쪽만 고쳐진다.
  const store = stripJsComments(read(STORE) ?? '');
  if (!store.includes('CHALLENGE_NOT_RUNNING')) {
    fail(`${STORE}이 CHALLENGE_NOT_RUNNING을 옮기지 않습니다`
      + ' — 모르는 상태는 ERROR로 떨어져 정상 거절이 오류로 보고됩니다');
  }
  const disp = stripJsComments(read(DISP) ?? '');
  if (!disp.includes('CHALLENGE_NOT_RUNNING')) {
    fail(`${DISP}이 CHALLENGE_NOT_RUNNING을 옮기지 않습니다 — FAILED로 떨어집니다`);
  }
  // 파일이 **있는가**는 원문으로 본다 — 주석을 벗긴 뒤의 공백과 섞지 않는다.
  const routeRaw = read(ROUTE) ?? '';
  if (!routeRaw) fail(`${ROUTE}이 없습니다 — 스윕을 부르는 경로가 없습니다`);
  const route = stripJsComments(routeRaw);
  if (/from\('paper_accounts'\)[\s\S]{0,120}?update/i.test(route)
   || /from\('paper_challenge_cashflows'\)[\s\S]{0,120}?insert/i.test(route)) {
    fail(`${ROUTE}이 잔고나 원장을 직접 건드립니다 — 회계는 RPC만 지나야 합니다`);
  }
  if (!/closePaperPosition/.test(route)) {
    fail(`${ROUTE}이 기존 청산 경로를 쓰지 않습니다`);
  }
  // `challengeSweepWired`는 TS AST로 본다 — AST는 이미 주석을 읽지 않으므로
  // 원문을 그대로 넘긴다. 벗긴 글자를 넘기면 괜히 모양만 흔든다.
  const workerRaw = read(WORKER) ?? '';
  if (!challengeSweepWired(workerRaw)) {
    fail(`${WORKER}의 tick이 pollChallengeSweep을 부르지 않습니다`
      + ' — 만들어 놓고 배선을 안 한 상태입니다');
  }
  if (!/api\/paper\/challenge-sweep/.test(stripJsComments(workerRaw))) {
    fail(`${WORKER}이 challenge-sweep 경로를 부르지 않습니다`);
  }
}

for (const n of notes) console.log(`  · ${n}`);
if (fails.length) {
  console.error('\n챌린지 마감 계약 위반:');
  for (const f of fails) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('챌린지 마감 계약 전부 통과');
