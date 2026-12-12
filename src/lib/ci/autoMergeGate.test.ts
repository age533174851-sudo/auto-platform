// src/lib/ci/autoMergeGate.test.ts
//
// **이 판정이 틀리면 빨간 검사 위로 실주문 코드가 main에 들어간다.**
//
// 자동 머지는 편해지자고 만드는 것인데, 편해지는 대가로 "검사가 실제로
// 통과했는가"를 아무도 안 보게 되면 안 만든 것만 못하다. 그래서 이
// 파일은 **통과하는 경로가 하나뿐**이라는 것을 값으로 못 박는다.

import { test, eq, assert } from '../../test/harness';
import {
  autoMergeGate, autoMergeTechnicalGate, gateComment,
  AUTO_MERGE_LABEL, SELF_CHECK_NAME, REQUIRED_CHECKS,
  type PrFacts, type GateCode,
} from './autoMergeGate';

/** 모든 조건을 만족하는 상태. 각 테스트는 여기서 하나씩만 망가뜨린다 */
const good = (over: Partial<PrFacts> = {}): PrFacts => ({
  number: 1,
  draft: false,
  labels: [AUTO_MERGE_LABEL],
  baseRef: 'main',
  headSha: 'abc1234def5678',
  baseSha: 'base999',
  headContainsBase: true,
  mergeable: true,
  mergeableState: 'clean',
  checks: [
    { name: 'verify', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
  ],
  statuses: [{ context: 'Vercel', state: 'success' }],
  unresolvedThreads: 0,
  changesRequested: 0,
  ...over,
});

export function runAutoMergeGateTests() {
  console.log('[자동 머지 — 통과하는 길은 하나뿐이다]');

  test('모든 조건을 만족하면 합친다', () => {
    const v = autoMergeGate(good());
    eq(v.merge, true, v.reason);
    eq(v.code, 'OK');
  });

  console.log('[자동 머지 — 라벨이 유일한 스위치다]');

  test('라벨이 없으면 다른 조건이 아무리 좋아도 안 합친다', () => {
    const v = autoMergeGate(good({ labels: [] }));
    eq(v.merge, false); eq(v.code, 'NO_LABEL');
  });

  test('비슷한 라벨로는 안 된다', () => {
    for (const l of ['automerge', 'auto merge', 'Auto-Merge', 'auto-merge-please']) {
      eq(autoMergeGate(good({ labels: [l] })).merge, false, `${l}가 통과했다`);
    }
  });

  test('초안은 안 합친다', () => {
    eq(autoMergeGate(good({ draft: true })).code, 'DRAFT');
  });

  console.log('[자동 머지 — stacked PR은 순서를 지킨다]');

  test('base가 main이 아니면 안 합친다', () => {
    const v = autoMergeGate(good({ baseRef: 'claude/other-branch' }));
    eq(v.merge, false); eq(v.code, 'STACKED');
    assert(v.reason.includes('먼저'), v.reason);
  });

  test('base가 main이어도 브랜치가 뒤처져 있으면 안 합친다 — 이전 base의 성공을 재사용하지 않는다', () => {
    // stacked PR의 base가 바뀌면 GitHub은 이전 검사 결과를 그대로 남긴다.
    // 그걸 쓰면 "합쳐진 적 없는 조합"을 검사 없이 main에 넣게 된다.
    const v = autoMergeGate(good({ headContainsBase: false }));
    eq(v.merge, false); eq(v.code, 'BEHIND_BASE');
    assert(v.reason.includes('이전 base의 성공은 쓰지 않습니다'), v.reason);
  });

  test('포함 여부를 못 읽었으면 안 합친다', () => {
    eq(autoMergeGate(good({ headContainsBase: null })).merge, false);
  });

  console.log('[자동 머지 — 충돌과 모름]');

  test('충돌이 있으면 안 합친다', () => {
    eq(autoMergeGate(good({ mergeable: false })).code, 'CONFLICT');
    eq(autoMergeGate(good({ mergeableState: 'dirty' })).code, 'CONFLICT');
  });

  test('병합 가능 여부를 계산 중이면 안 합친다 — 모르면 안 한다', () => {
    const v = autoMergeGate(good({ mergeable: null }));
    eq(v.merge, false); eq(v.code, 'MERGEABILITY_UNKNOWN');
  });

  console.log('[자동 머지 — 검사]');

  test('실패·취소·타임아웃·조치필요는 전부 막는다', () => {
    for (const c of ['failure', 'cancelled', 'timed_out', 'action_required', 'stale']) {
      const v = autoMergeGate(good({
        checks: [{ name: 'verify', status: 'completed', conclusion: c, headSha: 'abc1234def5678' }],
      }));
      eq(v.merge, false, `${c}가 통과했다`);
      eq(v.code, 'CHECKS_FAILED');
      assert(v.reason.includes(c), v.reason);
    }
  });

  test('성공 하나 + 실패 하나면 막는다 — 하나라도 빨가면 끝이다', () => {
    const v = autoMergeGate(good({
      checks: [
        { name: 'verify', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
        { name: 'fly-deploy', status: 'completed', conclusion: 'failure', headSha: 'abc1234def5678' },
      ],
    }));
    eq(v.code, 'CHECKS_FAILED');
    assert(v.reason.includes('fly-deploy'), v.reason);
  });

  test('아직 도는 검사가 있으면 기다린다', () => {
    const v = autoMergeGate(good({
      checks: [{ name: 'verify', status: 'in_progress', conclusion: null, headSha: 'abc1234def5678' }],
    }));
    eq(v.merge, false); eq(v.code, 'CHECKS_PENDING');
  });

  test('Vercel 상태가 실패면 막는다', () => {
    eq(autoMergeGate(good({ statuses: [{ context: 'Vercel', state: 'failure' }] })).code, 'CHECKS_FAILED');
    eq(autoMergeGate(good({ statuses: [{ context: 'Vercel', state: 'error' }] })).code, 'CHECKS_FAILED');
  });

  test('Vercel이 배포 중이면 기다린다', () => {
    eq(autoMergeGate(good({ statuses: [{ context: 'Vercel', state: 'pending' }] })).code, 'CHECKS_PENDING');
  });

  test('이 커밋에서 돈 검사가 하나도 없으면 안 합친다', () => {
    const v = autoMergeGate(good({ checks: [], statuses: [] }));
    eq(v.merge, false); eq(v.code, 'CHECKS_MISSING');
  });

  test('다른 커밋의 성공은 세지 않는다', () => {
    // 이전 커밋에서 초록이었다고 지금 커밋이 안전한 것이 아니다.
    const v = autoMergeGate(good({
      checks: [{ name: 'verify', status: 'completed', conclusion: 'success', headSha: '옛커밋' }],
      statuses: [],
    }));
    eq(v.merge, false); eq(v.code, 'CHECKS_MISSING');
  });

  test('이전 커밋 검사가 섞여 있으면 세지 않고 그 사실을 적는다', () => {
    const v = autoMergeGate(good({
      checks: [
        { name: 'verify', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
        { name: 'verify', status: 'completed', conclusion: 'failure', headSha: '옛커밋' },
      ],
    }));
    eq(v.merge, true, `이전 커밋의 실패가 지금을 막았다: ${v.reason}`);
    assert(v.details.some(d => d.includes('이전 커밋')), v.details.join(' / '));
  });

  test('결론이 null인데 완료로 표시된 검사는 막는다 — 모르는 값을 통과로 세지 않는다', () => {
    const v = autoMergeGate(good({
      checks: [
        { name: 'verify', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
        { name: 'weird', status: 'completed', conclusion: null, headSha: 'abc1234def5678' },
      ],
    }));
    eq(v.merge, false); eq(v.code, 'CHECKS_FAILED');
  });

  test('skipped·neutral은 막지 않는다 — 안 돌았지만 실패도 아니다', () => {
    for (const c of ['skipped', 'neutral']) {
      eq(autoMergeGate(good({
        checks: [
          { name: 'verify', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
          { name: 'x', status: 'completed', conclusion: c, headSha: 'abc1234def5678' },
        ],
      })).merge, true, `${c}가 막았다`);
    }
  });

  console.log('[자동 머지 — 자기 자신을 기다리지 않는다]');

  test('자기 판정 검사가 도는 중이어도 그것 때문에 막히지 않는다', () => {
    // 라벨을 붙이면 이 워크플로가 깨어나면서 head 커밋에 자기 이름의
    // check run을 만든다. 그걸 세면 **자기가 끝나기를 자기가 기다린다.**
    const v = autoMergeGate(good({
      checks: [
        { name: 'verify', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
        { name: SELF_CHECK_NAME, status: 'in_progress', conclusion: null, headSha: 'abc1234def5678' },
      ],
    }));
    eq(v.merge, true, v.reason);
    assert(v.details.some(x => x.includes('자신의 검사')), v.details.join(' / '));
  });

  test('자기 판정 검사가 실패로 남아 있어도 그것 때문에 막히지 않는다', () => {
    // 이전 판정 실행이 취소되면 conclusion이 cancelled로 남는다.
    // 그것을 세면 **다시는 합쳐지지 않는다.**
    const v = autoMergeGate(good({
      checks: [
        { name: 'verify', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
        { name: SELF_CHECK_NAME, status: 'completed', conclusion: 'cancelled', headSha: 'abc1234def5678' },
      ],
    }));
    eq(v.merge, true, v.reason);
  });

  test('자기 검사만 있으면 검사가 없는 것이다 — 합치지 않는다', () => {
    const v = autoMergeGate(good({
      checks: [{ name: SELF_CHECK_NAME, status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' }],
      statuses: [],
    }));
    eq(v.merge, false); eq(v.code, 'CHECKS_MISSING');
  });

  test('이름이 비슷할 뿐인 검사는 빼지 않는다 — 정확히 일치할 때만이다', () => {
    for (const n of ['gate', 'auto-merge', 'auto-merge-gate-2', 'AUTO-MERGE-GATE']) {
      const v = autoMergeGate(good({
        checks: [
          { name: 'verify', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
          { name: n, status: 'completed', conclusion: 'failure', headSha: 'abc1234def5678' },
        ],
      }));
      eq(v.merge, false, `${n}이 제외됐다`);
      eq(v.code, 'CHECKS_FAILED', n);
    }
  });

  console.log('[자동 머지 — 돌아야 할 검사가 실제로 돌았는가]');

  test('필수 검사가 아예 없으면 다른 검사가 초록이어도 안 합친다', () => {
    // PR #119에서 실제로 났다. ci 워크플로 실행이 생성되지 않았고,
    // 같은 커밋에 Vercel 체크 두 건만 붙어 있었다. 둘 다 통과라
    // '있는 것이 다 초록'이 되어 통과할 뻔했다 — 유닛 테스트가 한 번도
    // 안 돈 실주문 코드였다.
    const v = autoMergeGate(good({
      checks: [{ name: 'Vercel Preview Comments', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' }],
      statuses: [{ context: 'Vercel', state: 'success' }],
    }));
    eq(v.merge, false);
    eq(v.code, 'REQUIRED_CHECK_MISSING');
    assert(v.reason.includes('verify'), v.reason);
  });

  test('필수 검사가 이전 커밋에서만 돌았으면 안 합친다', () => {
    const v = autoMergeGate(good({
      checks: [{ name: 'verify', status: 'completed', conclusion: 'success', headSha: '옛커밋' }],
    }));
    eq(v.merge, false); eq(v.code, 'REQUIRED_CHECK_MISSING');
  });

  test('필수 검사가 있으면 통과한다', () => {
    eq(autoMergeGate(good()).merge, true);
    assert(REQUIRED_CHECKS.includes('verify'), '필수 검사 목록에 verify가 있어야 한다');
  });

  test('필수 검사가 도는 중이면 기다린다 — 없는 것과 다르다', () => {
    const v = autoMergeGate(good({
      checks: [{ name: 'verify', status: 'in_progress', conclusion: null, headSha: 'abc1234def5678' }],
    }));
    eq(v.code, 'CHECKS_PENDING');
  });

  test('필수 검사가 실패면 실패로 막는다', () => {
    const v = autoMergeGate(good({
      checks: [{ name: 'verify', status: 'completed', conclusion: 'failure', headSha: 'abc1234def5678' }],
    }));
    eq(v.code, 'CHECKS_FAILED');
  });

  test('이름이 비슷할 뿐인 검사는 필수 검사로 세지 않는다', () => {
    for (const n of ['verify-2', 'Verify', 'ci / verify', 'verified']) {
      const v = autoMergeGate(good({
        checks: [{ name: n, status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' }],
      }));
      eq(v.code, 'REQUIRED_CHECK_MISSING', n);
    }
  });

  test('필수 verify의 skipped·neutral은 성공이 아니다', () => {
    for (const conclusion of ['skipped', 'neutral']) {
      const pr = good({ checks: [{ name: 'verify', status: 'completed', conclusion, headSha: 'abc1234def5678' }] });
      const v = autoMergeGate(pr); eq(v.merge, false); eq(v.code, 'CHECKS_FAILED');
      eq(autoMergeTechnicalGate(pr).merge, false);
    }
  });
  const mutationChecks = () => [
    ...good().checks,
    ...Array.from({ length: 8 }, (_, i) => ({ name: `100X 전수 변이 shard ${i}/8`, status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' })),
  ];
  test('샤드가 모두 성공해도 전수 합산 검사가 아직 없으면 기다린다', () => {
    const v = autoMergeGate(good({ checks: mutationChecks() }));
    eq(v.merge, false); eq(v.code, 'REQUIRED_CHECK_MISSING');
    assert(v.reason.includes('100X 전수 합산'), v.reason);
  });
  test('이전 SHA의 합산 성공은 현재 샤드의 완료 증거가 아니다', () => {
    const v = autoMergeGate(good({ checks: [...mutationChecks(),
      { name: '100X 전수 합산 · 누락 0 증명', status: 'completed', conclusion: 'success', headSha: 'old-sha' }] }));
    eq(v.merge, false); eq(v.code, 'REQUIRED_CHECK_MISSING');
  });
  test('전수 합산은 완료 success만 인정하고 pending·skip·neutral·failure를 합치지 않는다', () => {
    for (const conclusion of ['skipped', 'neutral', 'failure']) {
      const v = autoMergeGate(good({ checks: [...mutationChecks(),
        { name: '100X 전수 합산 · 누락 0 증명', status: 'completed', conclusion, headSha: 'abc1234def5678' }] }));
      eq(v.merge, false); eq(v.code, 'CHECKS_FAILED');
    }
    const v = autoMergeGate(good({ checks: [...mutationChecks(),
      { name: '100X 전수 합산 · 누락 0 증명', status: 'in_progress', conclusion: null, headSha: 'abc1234def5678' }] }));
    eq(v.merge, false); eq(v.code, 'CHECKS_PENDING');
  });
  test('샤드가 발생한 현재 HEAD의 합산 success와 선택 검사 skip은 통과한다', () => {
    const v = autoMergeGate(good({ checks: [...mutationChecks(),
      { name: '100X 전수 합산 · 누락 0 증명', status: 'completed', conclusion: 'success', headSha: 'abc1234def5678' },
      { name: 'Supabase Preview', status: 'completed', conclusion: 'skipped', headSha: 'abc1234def5678' }] }));
    eq(v.merge, true, v.reason);
    eq(autoMergeGate(good()).merge, true, '100X 경로 필터 밖 변경에 합산을 요구하지 않는다');
  });

  console.log('[자동 머지 — 리뷰]');

  test('변경 요청이 있으면 안 합친다', () => {
    eq(autoMergeGate(good({ changesRequested: 1 })).code, 'CHANGES_REQUESTED');
  });

  test('해결 안 된 리뷰 스레드가 있으면 안 합친다', () => {
    eq(autoMergeGate(good({ unresolvedThreads: 2 })).code, 'REVIEW_UNRESOLVED');
  });

  test('리뷰 상태를 못 읽었으면 안 합친다', () => {
    eq(autoMergeGate(good({ unresolvedThreads: null })).code, 'REVIEW_UNKNOWN');
    eq(autoMergeGate(good({ changesRequested: null })).code, 'REVIEW_UNKNOWN');
  });

  console.log('[자동 머지 — 강제 경로가 없다]');

  test('어떤 입력으로도 실패한 검사를 통과시킬 수 없다', () => {
    // 라벨을 여러 개 붙이든, 리뷰가 승인이든, mergeable이 clean이든
    // 검사가 실패면 결과는 하나다.
    const v = autoMergeGate(good({
      labels: [AUTO_MERGE_LABEL, 'urgent', 'hotfix', 'force'],
      mergeableState: 'clean',
      unresolvedThreads: 0, changesRequested: 0,
      checks: [{ name: 'verify', status: 'completed', conclusion: 'failure', headSha: 'abc1234def5678' }],
    }));
    eq(v.merge, false);
    eq(v.code, 'CHECKS_FAILED');
  });

  console.log('[자동 머지 — 왜 안 합쳤는지가 PR에 남는다]');

  test('판정 코멘트에 이유와 커밋이 들어간다', () => {
    const v = autoMergeGate(good({ checks: [], statuses: [] }));
    const c = gateComment({ number: 1, headSha: 'abc1234def5678' }, v);
    assert(c.includes('<!-- traigo-auto-merge -->'), '같은 코멘트를 갱신할 표식이 필요하다');
    assert(c.includes('abc1234'), '어느 커밋 기준인지 남아야 한다');
    assert(c.includes(v.reason), '이유가 그대로 들어가야 한다');
    assert(c.includes('강제로 합치는 경로는 없습니다'), c);
  });

  test('통과했을 때는 다른 문구다', () => {
    const c = gateComment({ number: 1, headSha: 'abc1234def5678' }, autoMergeGate(good()));
    assert(c.includes('✅'), c);
  });

  // ─────────────────────────────────────────────────────────────────────
  // **스위치와 기술 판정을 가른다.**
  //
  // 왜 필요한가: `autoMergeGate`는 라벨이 없으면 거기서 돌아선다. 그게
  // 맞다 — 라벨이 유일한 스위치다. 그런데 **그래서 열린 PR 100개의
  // 판정이 전부 `NO_LABEL`이고, 그중 무엇이 기술적으로 올릴 만한지
  // 아무도 알 수 없다.** 사람은 100개를 하나씩 열어 봐야 한다.
  //
  // 그래서 기술 판정부만 따로 부를 수 있게 한다. 이것은 **보고용**이고
  // 아무것도 합치지 않는다. 스위치는 `autoMergeGate`에만 남는다.
  //
  // 이 묶음에서 가장 중요한 테스트는 마지막 것이다 — 두 함수의 판정이
  // **값으로 같다**는 것을 못 박는다. 로직을 복제하면 언젠가 갈리고,
  // 갈리면 보고서가 "올려도 된다"고 한 PR을 게이트가 막는다.
  // ─────────────────────────────────────────────────────────────────────

  console.log('[자동 머지 — 스위치와 기술 판정을 가른다]');

  test('기술 판정은 라벨·초안을 보지 않는다', () => {
    // 라벨 없고 초안인데 나머지는 완벽한 PR — 사람이 알고 싶은 바로 그 경우
    const facts = good({ labels: [], draft: true });
    eq(autoMergeGate(facts).code, 'NO_LABEL', '게이트는 그대로 스위치에서 멈춘다');
    const t = autoMergeTechnicalGate(facts);
    eq(t.code, 'OK', t.reason);
    eq(t.merge, true, '기술적으로는 올릴 수 있다는 뜻이다');
  });

  test('기술 판정은 NO_LABEL·DRAFT를 절대 돌려주지 않는다', () => {
    const cases: Partial<PrFacts>[] = [
      { labels: [] }, { draft: true }, { labels: [], draft: true },
      { labels: [], draft: true, mergeable: false },
      { labels: [], draft: true, checks: [], statuses: [] },
    ];
    for (const over of cases) {
      const c = autoMergeTechnicalGate(good(over)).code;
      assert(c !== 'NO_LABEL' && c !== 'DRAFT',
        `기술 판정이 스위치를 봤다: ${c} (${JSON.stringify(over)})`);
    }
  });

  // ★ **못 읽은 것을 "없다"로 읽지 않는다.**
  //
  //   사실을 만드는 쪽(`scripts/lib/pr-facts.mjs`)이 조회 실패를 **빈
  //   배열**로 적고 있었다. 검사 쪽은 아래 `REQUIRED_CHECKS` 가 우연히
  //   막아 줬지만 **상태 쪽은 막는 것이 없었다.** 실제 `buildFacts` +
  //   이 판정기로 돌려서 얻은 값 (검사는 `verify` 초록, GitHub 에는
  //   `vercel/deploy(failure)` 가 그대로 있는 상황):
  //
  //     ① 상태 조회 성공            merge=false  CHECKS_FAILED
  //     ② 상태 조회 실패 (HTTP 502) **merge=true  OK**
  //                                 "모든 조건을 만족합니다 — squash로 합칩니다"
  //
  //   502 하나가 실패한 상태를 지웠다. 그래서 null 은 여기서 막고,
  //   빈 배열("읽었고 없다")은 그대로 `CHECKS_MISSING` 이다.
  test('★ 검사·상태를 못 읽으면(null) 막는다 — 빈 배열과 다른 뜻이다', () => {
    const a = autoMergeTechnicalGate(good({ statuses: null }));
    eq(a.merge, false); eq(a.code, 'CHECKS_UNREADABLE');
    assert(/커밋 상태/.test(a.reason), `이유에 무엇을 못 읽었는지 적어야 한다: ${a.reason}`);

    const b = autoMergeTechnicalGate(good({ checks: null }));
    eq(b.merge, false); eq(b.code, 'CHECKS_UNREADABLE');
    assert(/검사/.test(b.reason), b.reason);

    const c = autoMergeTechnicalGate(good({ checks: null, statuses: null }));
    eq(c.code, 'CHECKS_UNREADABLE');
    assert(/검사 · 커밋 상태/.test(c.reason), `둘 다면 둘 다 적는다: ${c.reason}`);
  });

  // 이어지는 자리(`buildFacts` → 이 판정기)는 **한 시험으로 덮지 못했다.**
  // `scripts/run-tests.mjs` 가 TS 를 임시 디렉터리로 옮겨 컴파일하므로
  // 그 안에서 `scripts/lib/pr-facts.mjs` 를 상대 경로로 못 찾는다(시도해
  // 보고 확인했다). 그래서 이 파일은 "판정기가 null 을 막는가"만,
  // `scripts/test-pr-facts.mjs` 는 "조회 실패가 null 이 되는가"만 잰다.
  // 둘이 만나는 자리는 실제 두 모듈로 **손으로 돌려** 확인했고 그 값이
  // 위 주석의 ①② 다.
  test('대조 — 읽었고 비어 있으면 CHECKS_MISSING 이다 (뜻을 섞지 않는다)', () => {
    const v = autoMergeTechnicalGate(good({ checks: [], statuses: [] }));
    eq(v.code, 'CHECKS_MISSING');
  });

  // 거짓 RED 방향 — **읽혔고 정상적으로 비어 있는 상태 목록**은 막지 않는다.
  // 커밋 상태를 하나도 붙이지 않는 PR 은 흔하다(Vercel 이 꺼져 있거나
  // 외부 앱이 없을 때). null 판정을 넣으면서 그쪽까지 막으면 멀쩡한 PR 이
  // 영원히 안 합쳐진다. Codex 의 독립 대조가 이 칸을 짚어 줘서 박아 둔다.
  test('대조 — 검사는 초록이고 상태가 정상적으로 비어 있으면 통과한다', () => {
    const v = autoMergeTechnicalGate(good({ statuses: [] }));
    eq(v.merge, true); eq(v.code, 'OK');
  });

  test('대조 — 대기 중인 상태는 그대로 잡힌다', () => {
    const v = autoMergeTechnicalGate(good({ statuses: [{ context: 'vercel/deploy', state: 'pending' }] }));
    eq(v.merge, false); eq(v.code, 'CHECKS_PENDING');
  });

  test('대조 — 실패한 상태는 그대로 잡힌다 (null 판정이 가리지 않는다)', () => {
    const v = autoMergeTechnicalGate(good({ statuses: [{ context: 'vercel/deploy', state: 'failure' }] }));
    eq(v.merge, false); eq(v.code, 'CHECKS_FAILED');
  });

  test('기술 결함은 스위치가 꺼져 있어도 그대로 잡힌다', () => {
    const off = { labels: [], draft: true };
    eq(autoMergeTechnicalGate(good({ ...off, baseRef: 'other' })).code, 'STACKED');
    eq(autoMergeTechnicalGate(good({ ...off, mergeable: false })).code, 'CONFLICT');
    eq(autoMergeTechnicalGate(good({ ...off, mergeable: null })).code, 'MERGEABILITY_UNKNOWN');
    eq(autoMergeTechnicalGate(good({ ...off, headContainsBase: false })).code, 'BEHIND_BASE');
    eq(autoMergeTechnicalGate(good({ ...off, checks: [], statuses: [] })).code, 'CHECKS_MISSING');
    eq(autoMergeTechnicalGate(good({ ...off, checks: null })).code, 'CHECKS_UNREADABLE');
    eq(autoMergeTechnicalGate(good({ ...off, statuses: null })).code, 'CHECKS_UNREADABLE');
    eq(autoMergeTechnicalGate(good({ ...off, changesRequested: null })).code, 'REVIEW_UNKNOWN');
    eq(autoMergeTechnicalGate(good({ ...off, unresolvedThreads: null })).code, 'REVIEW_UNKNOWN');
    eq(autoMergeTechnicalGate(good({ ...off, changesRequested: 1 })).code, 'CHANGES_REQUESTED');
  });

  test('**두 함수의 판정이 값으로 같다** — 스위치를 켠 게이트와 기술 판정', () => {
    // 스위치가 켜진 PR에서는 `autoMergeGate`가 곧 기술 판정이어야 한다.
    // 하나라도 다르면 판단이 두 곳에 갈린 것이다.
    const defects: Partial<PrFacts>[] = [
      {},
      { baseRef: 'release' },
      { mergeable: false },
      { mergeableState: 'dirty' },
      { mergeable: null },
      { headContainsBase: false },
      { headContainsBase: null },
      { checks: [], statuses: [] },
      { checks: [{ name: 'verify', status: 'completed', conclusion: 'failure', headSha: 'abc1234def5678' }] },
      { checks: [{ name: 'verify', status: 'in_progress', conclusion: null, headSha: 'abc1234def5678' }] },
      { checks: [{ name: 'verify', status: 'completed', conclusion: 'cancelled', headSha: 'abc1234def5678' }] },
      { statuses: [{ context: 'Vercel', state: 'failure' }] },
      { statuses: [{ context: 'Vercel', state: 'pending' }] },
      { changesRequested: 1 },
      { changesRequested: null },
      { unresolvedThreads: 1 },
      { unresolvedThreads: null },
    ];
    for (const over of defects) {
      const on = good(over);                                   // 스위치 켜짐
      const off = good({ ...over, labels: [], draft: true });   // 스위치 꺼짐
      const a = autoMergeGate(on);
      const b = autoMergeTechnicalGate(off);
      eq(b.code, a.code as GateCode,
        `판정이 갈렸다: 게이트=${a.code} 기술=${b.code} (${JSON.stringify(over)})`);
      eq(b.merge, a.merge, `merge가 갈렸다 (${JSON.stringify(over)})`);
      eq(b.reason, a.reason, `이유 문구가 갈렸다 (${JSON.stringify(over)})`);
    }
  });
}
