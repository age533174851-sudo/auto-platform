// scripts/test-feedback-reply-status.mjs
//
// **적혀 있는 것과 하는 것은 다르다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 132행의 글롭)에 자동으로 걸린다.
//
// 무엇이 실제로 이랬나
// ───────────────────────────────────────────────────────────────────
// `src/app/api/feedback/reports/[id]/route.ts` 의 답장 처리에는 이 주석이
// 있다:
//
//     // **상태를 되돌리지는 않는다** — 진행 중인 수정을 접수로 내리면 안 된다
//
// 그런데 코드는 `own()` 이 읽어 둔 **스냅샷**(`ticket.status`)만 보고,
// 쓰기는 `id` · `user_id` 로만 걸렀다:
//
//     if (ticket.status === 'NEEDS_INFO') {
//       await sb.from('feedback_reports')
//         .update({ status: 'REVIEWING', … })
//         .eq('id', ticket.id).eq('user_id', uid);     // ← 상태 조건 없음
//
// 그래서 읽은 뒤 직원이 상태를 옮기면 그 변경을 낡은 스냅샷으로 덮는다:
//
//     own() 이 NEEDS_INFO 를 읽음
//       → 직원이 RESOLVED 로 변경
//       → 답장 INSERT 완료
//       → 이 UPDATE 가 REVIEWING 으로 되돌린다
//
// `IN_PROGRESS` · `VERIFYING` · `ON_HOLD` 도 같이 덮인다. 주석이 약속한
// 것을 코드가 지키지 않았다.
//
// 이 시험이 **정적 판정**인 이유 (숨기지 않는다)
// ───────────────────────────────────────────────────────────────────
// 라우트를 실제로 불러 경합을 재현하는 자리는 `src/test/integration/` 이고
// `scripts/run-tests.mjs` 가 그 파일들을 **명시 열거**로 import 한다. 그
// 파일은 열린 PR 14개가 잡고 있어 건드리지 않는다. `ci.yml` 도 검사기를
// 명시 열거하고 `.github/workflows/` 는 무인 회차가 고칠 수 없다.
//
// PR 을 막는 자리 중 글롭으로 자동 배선되는 것은 `scripts/test-*.mjs`
// 하나이고, 그것은 평범한 Node 라서 TS 라우트를 불러올 수 없다. 그래서
// **원문의 모양**을 본다. 모양 검사는 약하므로, 아래 마지막 시험이 이
// 판정을 **예전 코드 모양**에 돌려 보고 실제로 막는지 증명한다 — 그러지
// 않으면 아무것도 재지 않는 시험이 된다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROUTE = join(ROOT, 'src/app/api/feedback/reports/[id]/route.ts');

/** `{` 부터 짝이 맞는 `}` 까지 */
function blockAt(src, from) {
  const open = src.indexOf('{', from);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return null;
}

/**
 * 판정 — `NEEDS_INFO` 분기의 상태 쓰기가 **쓰기 자체에** 조건을 거는가.
 *
 * 주석은 보지 않는다. 분기 블록을 짝 맞춰 떼어낸 뒤 그 **안에서** 본다.
 */
export function statusWriteIsGuarded(src) {
  const s = String(src).replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const at = s.search(/if\s*\(\s*ticket\.status\s*===\s*'NEEDS_INFO'\s*\)/);
  if (at < 0) return { ok: false, why: 'NEEDS_INFO 분기를 찾지 못했습니다' };
  const body = blockAt(s, at);
  if (body == null) return { ok: false, why: '분기 블록의 짝을 맞추지 못했습니다' };
  if (!/\.update\(\s*\{[^}]*status\s*:\s*'REVIEWING'/.test(body)) {
    return { ok: false, why: '이 분기가 REVIEWING 으로 옮기지 않습니다 — 판정 전제가 달라졌습니다' };
  }
  if (!/\.eq\(\s*'status'\s*,\s*'NEEDS_INFO'\s*\)/.test(body)) {
    return { ok: false, why: '상태 쓰기에 `.eq(\'status\', \'NEEDS_INFO\')` 가 없습니다 '
      + '— 읽은 뒤 직원이 옮긴 상태를 낡은 스냅샷으로 되돌립니다' };
  }
  return { ok: true };
}

// ── 대조 — 지금 라우트는 조건을 건다 ────────────────────────────
test('대조 — 상태 쓰기가 지금도 NEEDS_INFO 조건을 건다', () => {
  const r = statusWriteIsGuarded(readFileSync(ROUTE, 'utf8'));
  assert.equal(r.ok, true, r.ok ? '' : r.why);
});

// ── ★ 판정이 예전 모양을 실제로 막는가 ─────────────────────────
//
// 이 시험이 없으면 위의 대조는 "지금 통과한다"만 말하고, 판정이 무엇이든
// 통과시키는지 아닌지는 아무도 모른다.
const OLD = `
  if (ticket.status === 'NEEDS_INFO') {
    await sb.from('feedback_reports')
      .update({ status: 'REVIEWING', updated_at: new Date().toISOString() })
      .eq('id', ticket.id).eq('user_id', uid);
  } else {
    await sb.from('feedback_reports')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', ticket.id).eq('user_id', uid);
  }
`;

test('★ 예전 모양(상태 조건 없음)을 막는다', () => {
  const r = statusWriteIsGuarded(OLD);
  assert.equal(r.ok, false, '조건 없는 쓰기를 통과시키면 이 시험은 아무것도 재지 않는다');
  assert.match(r.why, /낡은 스냅샷/);
});

test('★ 주석에만 적어 두는 것으로는 통과하지 못한다', () => {
  // 주석은 걷어내고 본다 — "적혀 있는 것과 하는 것은 다르다".
  const commentOnly = OLD.replace(
    ".eq('id', ticket.id).eq('user_id', uid);",
    ".eq('id', ticket.id).eq('user_id', uid);   // .eq('status', 'NEEDS_INFO')");
  assert.equal(statusWriteIsGuarded(commentOnly).ok, false);
});

test('★ 다른 분기에 조건이 있어도 통과하지 못한다', () => {
  // `else` 쪽(updated_at만 만지는 쓰기)에 붙여도 되돌림은 막히지 않는다.
  const wrongBranch = OLD.replace(
    "      .update({ updated_at: new Date().toISOString() })\n      .eq('id', ticket.id).eq('user_id', uid);",
    "      .update({ updated_at: new Date().toISOString() })\n      .eq('id', ticket.id).eq('user_id', uid).eq('status', 'NEEDS_INFO');");
  assert.equal(statusWriteIsGuarded(wrongBranch).ok, false,
    '분기 블록 안에서 봐야 한다 — 파일 전체에서 찾으면 통과한다');
});

// ── 대조 — 전제가 바뀌면 조용히 통과하지 않는다 ─────────────────
test('대조 — 분기가 사라지면 통과가 아니라 실패다', () => {
  assert.equal(statusWriteIsGuarded('export async function POST() { return null; }').ok, false,
    '못 찾은 것을 통과로 적지 않는다');
});

test('대조 — REVIEWING 으로 옮기지 않게 바뀌면 전제를 다시 보라고 말한다', () => {
  const moved = OLD.replace("status: 'REVIEWING'", "status: 'IN_PROGRESS'");
  const r = statusWriteIsGuarded(moved);
  assert.equal(r.ok, false);
  assert.match(r.why, /판정 전제가 달라졌습니다/);
});
