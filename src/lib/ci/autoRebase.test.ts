// src/lib/ci/autoRebase.test.ts
//
// **이 테스트가 지키는 것: 충돌을 기계가 고르지 않는다.**
//
// 실제로 한 번 났다 — 한쪽 PR은 지갑의 오류 문자열을 판정 객체로 바꾸고,
// 다른 쪽은 같은 자리의 토큰 읽기를 바꿨다. 양쪽을 기계적으로 남기면
// 타입은 통과하는데 지갑 판정만 죽는다. 검사도 초록이다.
import { test, eq, assert } from '../../test/harness';
import {
  rebaseVerdict, rebaseComment, rebaseDispatchPlan, rebaseDispatchRequest,
  needsMoreFacts,
  AUTO_MERGE_LABEL, OPT_OUT_LABEL, REBASE_WORKFLOW,
} from './autoRebase';

const base = {
  number: 1, draft: false, labels: [AUTO_MERGE_LABEL], fromFork: false,
  headRef: 'claude/x', headSha: 'a'.repeat(40), baseRef: 'main',
  behindBy: 3, cleanRebase: true,
};

export function runAutoRebaseTests() {
  console.log('[자동 재배치 — 재배치를 사람이 누르는 구조를 없앤다]');

  // ★ **판정이 최종인지를 이유 문장으로 읽지 않는다.**
  //
  //   러너(`scripts/auto-rebase.mjs`)가 네트워크를 더 쓸지 말지를 이렇게
  //   정했다:
  //
  //     if (pre.action === 'SKIP' && !pre.reason.includes('재배치를 시도해')
  //       && !pre.reason.includes('뒤처졌는지')) continue;
  //
  //   돌려서 확인한 값 — 지금은 다섯 경우 전부 맞게 분류된다. 그런데 이유
  //   문장의 낱말만 바꾸면(판정은 그대로) 반드시 계속해야 하는 경우가
  //   "건너뜀"으로 뒤집힌다:
  //
  //     원문                              계속
  //     "뒤처졌는지" → "뒤처진 정도를"      건너뜀 ← 러너가 조용히 멈춘다
  //     "뒤처진 커밋 수를 읽지 못했습니다"   건너뜀 ← 러너가 조용히 멈춘다
  //
  //   그러면 재배치가 하나도 안 되고 **아무 데도 안 남는다** — 이 판정기
  //   머리말이 적은 "라벨은 붙어 있고, 검사도 초록이고, 아무 일도 안
  //   일어난다" 그 상태다. 이유 문장은 사람이 읽는 글이고 계약이 아니다.
  const pre = (over: Record<string, unknown> = {}) => rebaseVerdict({
    ...base, behindBy: null, cleanRebase: null, baseRequiresUpToDate: null, ...over,
  } as any, 'main');

  test('★ 뒤처진 정도를 모르면 needs 로 말한다 — 문장이 아니라', () => {
    const v = pre();
    eq(v.action, 'SKIP');
    eq(v.needs, 'behindBy');
    eq(needsMoreFacts(v), true);
    // 이유 문장을 다시 써도 분류가 바뀌지 않는다 — 이것이 고친 자리다.
    eq(needsMoreFacts({ ...v, reason: '뒤처진 정도를 읽지 못했습니다' } as any), true);
    eq(needsMoreFacts({ ...v, reason: '' } as any), true);
  });

  test('★ 재배치를 아직 해 보지 않았으면 needs 로 말한다', () => {
    const v = rebaseVerdict({ ...base, behindBy: 3, cleanRebase: null,
      baseRequiresUpToDate: true } as any, 'main');
    eq(v.action, 'SKIP');
    eq(v.needs, 'rebaseAttempt');
    eq(needsMoreFacts(v), true);
  });

  test('대조 — 최종 판정은 전부 needs=null 이다', () => {
    const finals = [
      pre({ draft: true }),
      pre({ labels: [] }),
      pre({ labels: [AUTO_MERGE_LABEL, OPT_OUT_LABEL] }),
      pre({ fromFork: true }),
      pre({ baseRef: 'claude/other' }),
      rebaseVerdict({ ...base, behindBy: 0 } as any, 'main'),
      rebaseVerdict({ ...base, behindBy: 3, cleanRebase: false,
        baseRequiresUpToDate: true } as any, 'main'),
      rebaseVerdict({ ...base, behindBy: 3, baseRequiresUpToDate: false } as any, 'main'),
      rebaseVerdict({ ...base, behindBy: 3, cleanRebase: true,
        baseRequiresUpToDate: true } as any, 'main'),
    ];
    for (const v of finals) {
      eq(v.needs, null);
      eq(needsMoreFacts(v), false);
    }
  });

  test('대조 — needs 가 아예 없으면 "더 모아 온다"로 읽는다', () => {
    // 낡은 컴파일 결과를 "최종"으로 읽으면 러너가 조용히 아무것도 안 한다.
    eq(needsMoreFacts({} as any), true);
    eq(needsMoreFacts(null), true);
    eq(needsMoreFacts(undefined), true);
  });

  test('깨끗하게 재배치되면 재배치한다', () => {
    const v = rebaseVerdict(base as any, 'main');
    eq(v.action, 'REBASE');
  });

  // ── base 규칙이 최신 상태를 요구하지 않으면 재배치하지 않는다 ──
  //
  // 2026-11-15 실측: #654가 `115894c1 → 233f8366 → 0cab4d91`로 세 번
  // 재배치됐고, 그때마다 `github-actions[bot]` push가 만든 런은 **잡 0개**로
  // 끝나 필수 체크 `verify`가 생기지 않았다. 빨간 것이 아니라 없어서
  // 못 합쳤다. 이 저장소의 `Protect main`은 strict=false이므로 그 재배치는
  // 애초에 머지에 필요하지도 않았다.
  test('base가 최신 상태를 요구하지 않으면 재배치하지 않는다', () => {
    const v = rebaseVerdict({ ...base, baseRequiresUpToDate: false } as any, 'main');
    eq(v.action, 'SKIP');
    assert(/최신 상태를 요구하지 않습니다/.test(v.reason), v.reason);
    // 아무 일도 안 했으므로 PR에 댓글을 쌓지 않는다.
    eq(rebaseComment({ action: v.action, reason: v.reason, defaultBranch: 'main' }), null);
  });

  test('base가 최신 상태를 요구하면 전처럼 재배치한다', () => {
    eq(rebaseVerdict({ ...base, baseRequiresUpToDate: true } as any, 'main').action, 'REBASE');
  });

  // **모르는 것을 "필요 없다"로 읽지 않는다.** 규칙을 못 읽었다고 재배치를
  // 멈추면, 진짜로 최신 상태를 요구하는 저장소에서 PR이 영영 안 합쳐진다.
  test('규칙을 읽지 못했으면(null·생략) 전처럼 재배치한다', () => {
    eq(rebaseVerdict({ ...base, baseRequiresUpToDate: null } as any, 'main').action, 'REBASE');
    eq(rebaseVerdict({ ...base } as any, 'main').action, 'REBASE');
  });

  // 순서: 이미 최신인 PR은 규칙과 무관하게 UP_TO_DATE다.
  test('이미 최신이면 규칙을 보기 전에 UP_TO_DATE다', () => {
    eq(rebaseVerdict({ ...base, behindBy: 0, baseRequiresUpToDate: false } as any, 'main').action,
      'UP_TO_DATE');
  });

  // 라벨·초안·fork 같은 기존 관문은 이 규칙보다 앞선다 — 규칙이 요구하더라도
  // 라벨 없는 PR의 이력을 고치지 않는다.
  test('라벨이 없으면 규칙이 요구해도 손대지 않는다', () => {
    const v = rebaseVerdict({ ...base, labels: [], baseRequiresUpToDate: true } as any, 'main');
    eq(v.action, 'SKIP');
    assert(/라벨이 없습니다/.test(v.reason), v.reason);
  });

  test('충돌이면 손을 뗀다 — 기계가 고르지 않는다', () => {
    const v = rebaseVerdict({ ...base, cleanRebase: false } as any, 'main');
    eq(v.action, 'NEEDS_HUMAN');
    assert(v.reason.includes('기계가 고르지 않습니다'), v.reason);
  });

  test('이미 최신이면 아무것도 하지 않는다', () => {
    eq(rebaseVerdict({ ...base, behindBy: 0 } as any, 'main').action, 'UP_TO_DATE');
  });

  test('얼마나 뒤처졌는지 모르면 이력을 고치지 않는다', () => {
    // 못 읽은 것을 0으로도 1로도 읽지 않는다.
    const v = rebaseVerdict({ ...base, behindBy: null } as any, 'main');
    eq(v.action, 'SKIP');
    assert(v.reason.includes('모르는 채로'), v.reason);
  });

  console.log('[자동 재배치 — 손대면 안 되는 것]');

  test('auto-merge 라벨이 없으면 커밋을 건드리지 않는다', () => {
    // 합칠 생각이 없는 PR의 커밋이 조용히 바뀌면 안 된다.
    // 재배치 스위치를 따로 두지 않고 머지 스위치와 같은 것을 쓴다.
    eq(rebaseVerdict({ ...base, labels: [] } as any, 'main').action, 'SKIP');
  });

  test('빼 달라는 라벨이 붙어 있으면 손대지 않는다', () => {
    const v = rebaseVerdict({ ...base, labels: [AUTO_MERGE_LABEL, OPT_OUT_LABEL] } as any, 'main');
    eq(v.action, 'SKIP');
  });

  test('초안은 대상이 아니다', () => {
    eq(rebaseVerdict({ ...base, draft: true } as any, 'main').action, 'SKIP');
  });

  test('fork에서 온 PR은 남의 브랜치 이력이다', () => {
    const v = rebaseVerdict({ ...base, fromFork: true } as any, 'main');
    eq(v.action, 'SKIP');
    assert(v.reason.includes('남의 브랜치 이력'), v.reason);
  });

  test('다른 PR 위에 쌓인 PR은 main으로 끌어오지 않는다', () => {
    // 끌어오면 아래 PR의 커밋이 통째로 딸려 들어간다.
    const v = rebaseVerdict({ ...base, baseRef: 'claude/other' } as any, 'main');
    eq(v.action, 'SKIP');
  });

  console.log('[자동 재배치 — 적는 말]');

  test('아무 일도 안 한 것은 PR에 적지 않는다', () => {
    // 댓글이 쌓이면 진짜 신호가 묻힌다.
    eq(rebaseComment({ action: 'SKIP', reason: 'x', defaultBranch: 'main' }), null);
    eq(rebaseComment({ action: 'UP_TO_DATE', reason: 'x', defaultBranch: 'main' }), null);
  });

  test('재배치했으면 검사가 다시 돈다고 적는다', () => {
    const c = rebaseComment({ action: 'REBASE', reason: 'r', defaultBranch: 'main', newSha: 'b'.repeat(40) })!;
    assert(c.includes('처음부터 다시 돕니다'), c);
    assert(c.includes('bbbbbbb'), c);
  });

  test('실패했으면 우회 경로가 없다고 적는다', () => {
    const c = rebaseComment({ action: 'NEEDS_HUMAN', reason: 'r', defaultBranch: 'main' })!;
    assert(c.includes('우회하거나 강제로 합치는 경로는 없습니다'), c);
  });
  console.log('[자동 재배치 — 머지 직후에 곧바로 부른다]');

  test('합쳤으면 남은 PR을 곧바로 끌어올린다', () => {
    // GITHUB_TOKEN이 만든 push는 워크플로를 발동시키지 않는다.
    // push 신호를 기다리면 30분짜리 안전망만 남는다.
    const p = rebaseDispatchPlan({ merged: 1, hasToken: true });
    eq(p.dispatch, true); eq(p.code, 'DISPATCH');
  });

  test('아무것도 안 합쳤으면 부르지 않는다', () => {
    // main이 안 움직였으면 뒤처진 PR도 그대로다 — 헛돌면 force-push
    // 경쟁만 늘어난다.
    eq(rebaseDispatchPlan({ merged: 0, hasToken: true }).dispatch, false);
  });

  test('토큰이 없으면 부를 수 없다고 말한다', () => {
    const p = rebaseDispatchPlan({ merged: 2, hasToken: false });
    eq(p.dispatch, false); eq(p.code, 'NO_TOKEN');
  });

  test('부르는 대상은 언제나 main의 auto-rebase다', () => {
    // ref에 PR 브랜치가 들어가면 검사되지 않은 판정기로 남의 브랜치
    // 이력을 고치게 된다.
    const r = rebaseDispatchRequest('o/r');
    assert(r.path.endsWith(`/actions/workflows/${REBASE_WORKFLOW}/dispatches`), r.path);
    eq(JSON.parse(r.body).ref, 'main');
  });

  test('저장소 이름이 이상하면 부르지 않는다', () => {
    let threw = false;
    try { rebaseDispatchRequest('nope'); } catch { threw = true; }
    eq(threw, true);
  });

}
