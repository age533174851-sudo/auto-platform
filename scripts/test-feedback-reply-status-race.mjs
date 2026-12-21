// scripts/test-feedback-reply-status-race.mjs
//
// **실제 라우트를 불러 경합을 돌린다.** 모양이 아니라 결과를 본다.
//
// `node --test scripts/test-*.mjs` (ci.yml의 글롭)에 자동으로 걸린다.
// 운영 DB·HTTP·키는 쓰지 않는다. 격리된 행 저장소와 fixture 둘뿐이다.
//
// 무엇이 실제로 이랬나 (기준 main ed00c1a4)
// ───────────────────────────────────────────────────────────────────
// 답장 처리에는 이 주석이 있다:
//
//     // **상태를 되돌리지는 않는다** — 진행 중인 수정을 접수로 내리면 안 된다
//
// 그런데 코드는 `own()` 이 읽어 둔 **스냅샷**(`ticket.status`)만 보고,
// 쓰기는 `id` · `user_id` 로만 걸렀다. 그래서 읽은 뒤 직원이 상태를 옮기면
// 그 변경을 덮는다:
//
//     own() 이 NEEDS_INFO 를 읽음
//       → 직원이 RESOLVED 로 변경
//       → 답장 INSERT 완료
//       → 이 UPDATE 가 REVIEWING 으로 되돌린다
//
// 이 시험을 main 에서 돌리면 그 덮어쓰기가 실패로 나온다.
//
// **범위** — 덮이는 상태는 허용 목록에 있는 것만 적는다. `CLOSED` 까지
// REVIEWING 으로 되살아나는 것은 실제 허용 상태의 일이고, 허용 목록에 없는
// 값으로 같은 것을 보이는 대조는 "운영에서 그 상태가 된다"는 뜻이 아니다.
//
// 왜 `ts.transpileModule` 인가 — 내가 틀렸던 자리
// ───────────────────────────────────────────────────────────────────
// 앞선 커밋에서 나는 "`scripts/test-*.mjs` 는 일반 Node 라 TS 라우트를
// 부를 수 없다"고 적고 **모양 검사**로 대신했다. **그 이유는 틀렸다.**
// 저장소에 `typescript` 가 이미 devDependency 로 있고, `transpileModule` 로
// 실제 파일을 변환해 부르면 된다 — `CLAUDE.md` 가 적어 둔 "로직을 복제하지
// 말고 **같은 파일을 컴파일해서 쓴다**" 가 바로 이것이다
// (`scripts/gen-migration-manifest.mjs` 의 `loadPlan()` 이 그 예다).
// Codex 가 그 제약이 성립하지 않는다고 지적해서 다시 썼다.
//
// 그래서 **정책·가림·라우트는 정본 파일 그대로**이고, fixture 는
// `next/server` 와 `@/lib/supabase/admin` 둘뿐이다. 모양 검사 파일은
// 지웠다 — 약한 사본을 남기지 않는다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UID = '00000000-0000-4000-8000-0000000000a1';
const TICKET_ID = '11111111-1111-4111-8111-111111111111';

/** 실제 TS 파일을 변환해 부른다. 통제된 `require` 만 준다 */
function load(rel, modules = {}) {
  const path = join(ROOT, rel);
  const out = ts.transpileModule(readFileSync(path, 'utf8'), {
    fileName: path,
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const errors = (out.diagnostics ?? [])
    .filter((d) => d.category === ts.DiagnosticCategory.Error);
  assert.equal(errors.length, 0,
    errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  const mod = { exports: {} };
  const req = (name) => {
    if (!Object.hasOwn(modules, name)) {
      throw new Error(`이 시험이 주지 않은 모듈을 불렀습니다: ${name}`);
    }
    return modules[name];
  };
  new Function('require', 'module', 'exports', out.outputText)(req, mod, mod.exports);
  return mod.exports;
}

// 정책·가림은 **정본**이다 (둘 다 import 가 없어 그대로 변환된다)
const ticketMod = load('src/lib/feedback/ticket.ts');
const redactMod = load('src/lib/feedback/redact.ts');

/** `NextResponse.json` 만 흉내 낸다 */
const nextServer = {
  NextResponse: {
    json: (body, init) => ({ body, status: init?.status ?? 200 }),
  },
};

/**
 * 격리된 행 저장소. `.eq()` 필터를 **실제로 적용한다** — 그래서 쓰기에
 * 조건이 붙었는지가 결과로 드러난다.
 */
function makeDb(report, { onRead } = {}) {
  const reports = [report];
  const comments = [];
  const from = (table) => {
    const f = [];
    let mode = null;
    let payload = null;
    const rows = () => (table === 'feedback_reports' ? reports : comments);
    const match = (r) => f.every(([k, v]) => r[k] === v);
    const q = {
      select() { return q; },
      eq(k, v) { f.push([k, v]); return q; },
      order() { return q; },
      limit() { return q; },
      insert(p) { mode = 'insert'; payload = p; return q; },
      update(p) { mode = 'update'; payload = p; return q; },
      async maybeSingle() {
        if (mode === 'insert') {
          const row = { id: `c${comments.length + 1}`, created_at: '2026-01-01T00:00:00Z', ...payload };
          comments.push(row);
          return { data: row, error: null };
        }
        const found = rows().find(match);
        const snapshot = found ? { ...found } : null;
        if (table === 'feedback_reports') onRead?.();   // ← 경합을 여기 끼운다
        return { data: snapshot, error: null };
      },
      then(res, rej) {
        // `await …update(…).eq(…)` 는 이 자리로 온다
        if (mode !== 'update') return Promise.resolve({ data: null, error: null }).then(res, rej);
        let n = 0;
        for (const r of rows()) if (match(r)) { Object.assign(r, payload); n += 1; }
        return Promise.resolve({ data: null, error: null, count: n }).then(res, rej);
      },
    };
    return q;
  };
  return { db: { from }, reports, comments };
}

const POSTof = (db) => load('src/app/api/feedback/reports/[id]/route.ts', {
  'next/server': nextServer,
  '@/lib/supabase/admin': {
    resolveUserId: async () => UID,
    getSupabaseAdmin: () => db,
  },
  '@/lib/feedback/ticket': ticketMod,
  '@/lib/feedback/redact': redactMod,
}).POST;

const reqOf = (body) => ({
  headers: { get: () => null },
  json: async () => ({ body }),
});

/** 답장 한 번. `staffMovesTo` 가 있으면 읽은 **직후** 직원이 옮긴다 */
async function reply({ start, staffMovesTo = null, text = '추가 정보 드립니다' }) {
  const report = { id: TICKET_ID, user_id: UID, status: start, updated_at: 'old' };
  let moved = false;
  const { db, reports, comments } = makeDb(report, {
    onRead: () => {
      if (staffMovesTo && !moved) { moved = true; report.status = staffMovesTo; }
    },
  });
  const res = await POSTof(db)(reqOf(text), { params: { id: TICKET_ID } });
  return { res, status: reports[0].status, comments };
}

// ── ★ 경합 — 직원이 옮긴 상태를 되돌리지 않는다 ──────────────────
//
// 여기 쓰는 상태는 **실제로 허용된 것만** 이다. `src/lib/feedback/ticket.ts`
// 의 `STATUSES` 와 `supabase/migrations/106_feedback_board.sql` 의
// `status` CHECK 양쪽에 있는 값이다(둘 다 읽어 확인했다):
//
//   RECEIVED · REVIEWING · NEEDS_INFO · IN_PROGRESS · VERIFYING ·
//   RESOLVED · ON_HOLD · DUPLICATE · CANNOT_REPRODUCE · CLOSED
//
// ★ 처음에는 여기에 `REJECTED` 를 넣고 "**반려**된 문의가 되살아난다"고
//   적었다. **그 상태는 타입에도 DB CHECK 에도 없다** — Codex 가 짚었고
//   원문 두 곳을 읽어 확인했다. 없는 상태로 운영 증거를 적은 것은 범위를
//   넘은 것이므로, 허용된 `DUPLICATE` · `CANNOT_REPRODUCE` 로 바꿨다.
//   비정상 상태를 넣는 경우는 아래에 **그렇게 이름 붙여** 따로 둔다.
for (const target of ['RESOLVED', 'IN_PROGRESS', 'VERIFYING', 'ON_HOLD',
                      'DUPLICATE', 'CANNOT_REPRODUCE', 'CLOSED']) {
  test(`★ 읽은 뒤 직원이 ${target} 로 옮기면 그 상태가 남는다`, async () => {
    const r = await reply({ start: 'NEEDS_INFO', staffMovesTo: target });
    assert.equal(r.res.status, 201, `답장 자체는 접수돼야 한다: ${JSON.stringify(r.res.body)}`);
    assert.equal(r.comments.length, 1, '댓글은 한 줄 들어가야 한다');
    assert.equal(r.status, target,
      `직원이 옮긴 상태를 낡은 스냅샷으로 덮었다: ${target} → ${r.status}`);
  });
}

// ── 비정상 상태 응답도 보존한다 (운영 증거가 아니다) ──────────────
//
// DB CHECK 가 막는 값이라 **운영에서 이 상태가 될 수는 없다.** 그래도 쓰기에
// 조건이 걸렸는지를 재는 데는 쓸 수 있다 — 조건이 없으면 무엇이 들어 있어도
// REVIEWING 으로 덮기 때문이다. 이것을 "그 상태가 운영에서 되살아난다"의
// 증거로 쓰지 않는다.
test('비정상 상태(허용 목록에 없는 값)도 덮어쓰지 않는다 — 운영 증거는 아니다', async () => {
  const r = await reply({ start: 'NEEDS_INFO', staffMovesTo: 'NOT_A_REAL_STATUS' });
  assert.equal(r.res.status, 201);
  assert.equal(r.status, 'NOT_A_REAL_STATUS');
});

// ── 대조 — 정상 전이는 그대로다 ─────────────────────────────────
test('대조 — 경합이 없으면 NEEDS_INFO 는 REVIEWING 으로 옮긴다', async () => {
  const r = await reply({ start: 'NEEDS_INFO' });
  assert.equal(r.res.status, 201);
  assert.equal(r.status, 'REVIEWING', '정상 전이가 막히면 거짓 RED 다');
});

for (const start of ['REVIEWING', 'IN_PROGRESS', 'VERIFYING', 'ON_HOLD']) {
  test(`대조 — 시작이 ${start} 면 상태를 건드리지 않는다`, async () => {
    const r = await reply({ start });
    assert.equal(r.res.status, 201);
    assert.equal(r.status, start);
  });
}

test('대조 — 처음부터 종료된 문의는 409 이고 댓글이 들어가지 않는다', async () => {
  const r = await reply({ start: 'CLOSED' });
  assert.equal(r.res.status, 409, JSON.stringify(r.res.body));
  assert.equal(r.comments.length, 0);
  assert.equal(r.status, 'CLOSED');
});

test('대조 — 빈 본문은 400 이고 아무것도 쓰지 않는다', async () => {
  const r = await reply({ start: 'NEEDS_INFO', text: '   ' });
  assert.equal(r.res.status, 400);
  assert.equal(r.comments.length, 0);
  assert.equal(r.status, 'NEEDS_INFO');
});

test('대조 — 정본 가림이 실제로 돈다 (정책 사본을 쓰지 않았다)', async () => {
  // 가림 대상이 들어오면 `redactions` 가 댓글에 남는다. 값은 보지 않는다.
  //
  // 처음에는 `sk-ant-api03-…` 를 넣었는데 정본 `redact` 가 그 모양을 0건으로
  // 센다(실제로 넣어 보고 확인했다 — 이메일·`Bearer …`·비밀번호·전화는
  // 1건이다). **내 시험의 전제가 틀렸던 것**이고 제품 결함이 아니다.
  // `sk-ant-` 접두어가 가림 대상인지는 이 시험의 범위가 아니다.
  const r = await reply({ start: 'NEEDS_INFO', text: '연락은 a@b.co 로 주세요' });
  assert.equal(r.res.status, 201, JSON.stringify(r.res.body));
  assert.ok(Array.isArray(r.comments[0].redactions));
  assert.ok(r.comments[0].redactions.length >= 1,
    '정본 redact 가 돌지 않았다 — fixture 로 대체되어 있지 않은지 보라');
});

// 읽기에서도 답장이 이어져야 한다. 오래된 200개만 고르면 201번째 지원팀
// 답변은 저장됐어도 사용자가 다시 열어 읽을 수 없다. 쿼리의 정렬·필터·제한을
// 실제로 적용하는 저장소로 최신 공개 대화와 반환 순서를 함께 확인한다.
function conversationDb(comments, { reportError = null, owner = UID,
    messageError = null, messageData } = {}) {
  let reads = 0;
  const qFor = (table) => {
    const filters = [];
    let ordering = null;
    let take = Infinity;
    const q = {
      select() { return q; },
      eq(k, v) { filters.push([k, v]); return q; },
      order(k, opts) { ordering = [k, opts.ascending]; return q; },
      limit(n) { take = n; return q; },
      async maybeSingle() {
        assert.equal(table, 'feedback_reports');
        if (reportError) return { data: null, error: reportError };
        const ticket = { id: TICKET_ID, user_id: owner, status: 'REVIEWING' };
        return { data: filters.every(([k,v]) => ticket[k] === v) ? ticket : null, error: null };
      },
      then(resolve, reject) {
        assert.equal(table, 'feedback_comments'); reads++;
        if (messageError) return Promise.resolve({ data: null, error: messageError }).then(resolve,reject);
        if (messageData !== undefined) return Promise.resolve({ data: messageData, error: null }).then(resolve,reject);
        let rows = comments.filter(r => filters.every(([k,v]) => r[k] === v));
        if (ordering) {
          const [k,asc] = ordering;
          rows = [...rows].sort((a,b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (asc ? 1 : -1));
        }
        // New array only: the route must not reorder the backing ledger.
        return Promise.resolve({ data: rows.slice(0,take), error: null }).then(resolve,reject);
      },
      insert() { throw Error('GET must not write'); },
      update() { throw Error('GET must not write'); },
    };
    return q;
  };
  return { db: { from: qFor }, reads: () => reads };
}
function GETof(db, uid = UID) {
  return load('src/app/api/feedback/reports/[id]/route.ts', {
    'next/server': nextServer,
    '@/lib/supabase/admin': { resolveUserId: async () => uid, getSupabaseAdmin: () => db },
    '@/lib/feedback/ticket': ticketMod,
    '@/lib/feedback/redact': redactMod,
  }).GET;
}
const publicConversation = n => Array.from({length:n}, (_,i) => ({
  id: `message-${i+1}`, report_id:TICKET_ID, internal:false,
  author: i===n-1 ? 'STAFF' : 'USER', body:i===n-1 ? '새 지원팀 답변' : `후속 문의 ${i+1}`,
  created_at:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString(),
}));
const readConversation = (d,uid=UID) => GETof(d.db,uid)(reqOf(''), {params:{id:TICKET_ID}});
for (const n of [201,205,400]) {
  test(`대화 ${n}개: 마지막 지원팀 답변을 포함한 최근 200개가 시간순으로 읽힌다`, async () => {
    const comments=publicConversation(n), snapshot=JSON.stringify(comments);
    const d=conversationDb(comments), r=await readConversation(d);
    assert.equal(r.status,200);
    assert.equal(r.body.ok,true);
    assert.deepEqual(r.body.messages.map(m=>m.id),comments.slice(-200).map(m=>m.id));
    assert.equal(r.body.messages.at(-1).body,'새 지원팀 답변');
    assert.equal(JSON.stringify(comments),snapshot,'읽기가 원본 장부를 정렬하지 않는다');
  });
}
for (const n of [0,5,200]) {
  test(`대화 ${n}개: 기존 공개 대화의 개수와 시간순을 유지한다`, async () => {
    const comments=publicConversation(n),r=await readConversation(conversationDb(comments));
    assert.equal(r.status,200);
    assert.deepEqual(r.body.messages,comments);
  });
}
test('최근 창의 제한 전에 내부 메모·다른 문의를 제외한다',async()=>{
  const comments=publicConversation(205);
  const foreign=Array.from({length:300},(_,i)=>({...comments.at(-1),id:`foreign-${i}`,report_id:'other',created_at:'2027-01-01T00:00:00Z'}));
  const internal=Array.from({length:300},(_,i)=>({...comments.at(-1),id:`internal-${i}`,internal:true,created_at:'2027-01-01T00:00:00Z'}));
  const r=await readConversation(conversationDb([...comments,...foreign,...internal]));
  assert.equal(r.status,200);
  assert.deepEqual(r.body.messages.map(m=>m.id),comments.slice(-200).map(m=>m.id));
});
test('소유자 조회 오류는 대화를 읽지 않고 503이다',async()=>{
  const d=conversationDb(publicConversation(205),{reportError:{message:'synthetic'}}),r=await readConversation(d);
  assert.equal(r.status,503);assert.equal(d.reads(),0);
});
test('다른 소유자의 문의는 대화를 읽지 않고 404다',async()=>{
  const d=conversationDb(publicConversation(205),{owner:'other-user'}),r=await readConversation(d);
  assert.equal(r.status,404);assert.equal(d.reads(),0);
});
test('미인증 상세 조회는 대화를 읽지 않고 401이다',async()=>{
  const d=conversationDb(publicConversation(205)),r=await readConversation(d,null);
  assert.equal(r.status,401);assert.equal(d.reads(),0);
});
test('대화 조회 오류를 빈 창으로 표시하지 않는다',async()=>{
  const d=conversationDb([],{messageError:{message:'synthetic'}}),r=await readConversation(d);
  assert.equal(r.status,503);assert.equal(r.body.ok,false);
});
test('배열이 아닌 대화를 빈 창으로 표시하지 않는다',async()=>{
  const d=conversationDb([],{messageData:{}}),r=await readConversation(d);
  assert.equal(r.status,503);assert.equal(r.body.ok,false);
});
