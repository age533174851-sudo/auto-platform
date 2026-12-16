// scripts/test-worker-selfheal-insert.mjs
//
// **킬스위치 자가복구가 넣은 잡을 "넣었다"고 믿지 않는다.**
//
// 워커 `monitorConnections()`는 킬스위치가 켜져 있고 기존 잡이 없으면
// KILL_SWITCH_EXECUTE를 하나 넣는다. 예전에는 그 줄이
//
//     await sb().from('jobs').insert({ ... });
//
// 였다. supabase-js는 거부를 던지지 않고 `{ error }`로 돌려준다 — 결과를
// 버리면 제약 위반·권한·연결 오류로 생성이 거부돼도 워커는 넣었다고
// 믿는다. 켜진 킬스위치가 실행되지 않고, 매 회차 같은 실패가 아무
// 알림 없이 되풀이된다.
//
// 판정 자체(`selfHealInsertVerdict`)는 `src/lib/risk/killSwitchSelfHeal.test.ts`
// 가 본다. 여기서는 **워커가 그 판정을 실제로 부르는지**(배선)만 센다 —
// `npm test`는 `src/`만 복사해 돌려 `worker/`를 읽을 수 없다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync('worker/src/index.ts', 'utf8');

function insertSite() {
  const at = src.indexOf("action: 'KILL_SWITCH_EXECUTE'");
  assert.ok(at > 0, '워커에서 KILL_SWITCH_EXECUTE 생성 지점을 찾지 못했습니다');
  const ins = src.lastIndexOf(".from('jobs').insert(", at);
  assert.ok(ins > 0 && at - ins < 800, '생성 지점 바로 앞의 jobs.insert를 찾지 못했습니다');
  return { at, ins };
}

test('★ 잡 생성 결과를 받지 않고 await만 하지 않는다', () => {
  const { ins } = insertSite();
  const head = src.slice(Math.max(0, ins - 200), ins);
  assert.ok(!/\n\s*await sb\(\)\s*$/.test(head),
    'jobs.insert 결과를 버립니다 — 거부된 생성을 성공으로 읽습니다');
});

test('★ 생성 결과를 selfHealInsertVerdict로 판정하고, attention이면 알린다', () => {
  const { at } = insertSite();
  const tail = src.slice(at, at + 1500);
  assert.match(tail, /selfHealInsertVerdict\(/, '생성 결과를 판정하지 않습니다');
  assert.match(tail, /if \(iv\.attention\)\s*\{\s*await alert\(/,
    '생성 실패를 알리지 않습니다 — 조용한 실패가 남습니다');
});

test('판정은 정본 모듈에서 가져온다 (워커에 복제하지 않는다)', () => {
  assert.match(src, /selfHealInsertVerdict,?[\s\S]{0,200}from '\.\.\/\.\.\/src\/lib\/risk\/killSwitchSelfHeal'/);
  assert.ok(!/function selfHealInsertVerdict/.test(src), '워커가 판정을 복제했습니다');
});
