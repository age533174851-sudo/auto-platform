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
// 가 본다. 여기서는 배선과 **실제 워커의 삽입·알림 결과**를 센다 —
// `npm test`는 `src/`만 복사해 돌려 `worker/`를 읽을 수 없다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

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

// 실제 monitorConnections 함수와 판정 모듈을 실행한다. 워커의 시작 루프·
// 인증·거래소·DB·알림 전송은 실행하지 않고 경계만 합성 응답으로 바꾼다.
// 23505는 jobs_pkey 등 어느 UNIQUE에서도 올 수 있다. 같은 연결의 활성
// KILL_SWITCH_EXECUTE가 있다는 되읽기 없이 조용한 성공으로 읽으면 안 된다.
function compile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}
const helper = { exports: {} };
new Function('module', 'exports', compile(readFileSync('src/lib/risk/killSwitchSelfHeal.ts', 'utf8')))(helper, helper.exports);
const workerAst = ts.createSourceFile('worker.ts', src, ts.ScriptTarget.Latest, true);
const monitor = workerAst.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'monitorConnections');
assert.ok(monitor, '실제 모니터 함수를 찾지 못했습니다');

async function runMonitor(insertResult, { active = true, existing = [], stateError = null } = {}) {
  const alerts = [], inserted = [];
  const connection = { id: 'fixture-connection', user_id: 'fixture-owner', exchange_id: 'gate' };
  const sb = () => ({
    from(table) {
      const query = {
        select() { return query; }, in() { return query; }, eq() { return query; }, limit() { return query; },
        maybeSingle() { return Promise.resolve({ data: { active, action_mode: 'BC' }, error: stateError }); },
        then(resolve, reject) {
          const data = table === 'exchange_connections' ? [connection] : existing;
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        },
        async insert(payload) {
          inserted.push(payload);
          if (insertResult instanceof Error) throw insertResult;
          return insertResult;
        },
      };
      return query;
    },
  });
  const names = ['sb', 'SUPPORTED_EXCHANGE_IDS', 'resolveExecExchange', 'connCreds',
    'futuresListPositions', 'alert', 'connectionScanVerdict', 'killSwitchSelfHealVerdict', 'selfHealInsertVerdict'];
  const factory = new Function(...names, 'let errorCount = 0; const prevPos = {};\n'
    + compile(monitor.getText(workerAst)) + '\nreturn monitorConnections;');
  const fn = factory(sb, ['binance', 'gate'], () => ({ exchange: 'gate', message: 'fixture' }),
    () => ({ key: 'fixture-only', secret: 'fixture-only', testnet: true }),
    async () => ({ ok: true, positions: [] }), async (...args) => { alerts.push(args); },
    helper.exports.connectionScanVerdict, helper.exports.killSwitchSelfHealVerdict, helper.exports.selfHealInsertVerdict);
  await fn();
  return { alerts, inserted };
}

for (const code of ['23514', '42501', 'PGRST204', '23505']) {
  test(`실제 워커: 삽입 거부 ${code}는 활성 잡 확인 없이 조용히 성공하지 않는다`, async () => {
    const r = await runMonitor({ data: null, error: { code,
      message: 'duplicate key violates jobs_pkey; password=fixture-only' }, status: 409 });
    assert.equal(r.inserted.length, 1);
    assert.equal(r.alerts.length, 1);
    assert.equal(r.alerts[0][4], 'selfheal_insert_failed:fixture-connection');
    assert.doesNotMatch(JSON.stringify(r.alerts), /password|fixture-only/);
  });
}
test('실제 워커: 삽입 성공은 원래 TESTNET/Gate 잡 한 번만 넣고 조용하다', async () => {
  const r = await runMonitor({ data: null, error: null, status: 201 });
  assert.equal(r.alerts.length, 0);
  assert.equal(r.inserted.length, 1);
  assert.equal(r.inserted[0].mode, 'TESTNET');
  assert.equal(r.inserted[0].exchange, 'gate');
  assert.equal(r.inserted[0].action, 'KILL_SWITCH_EXECUTE');
});
for (const [label, result] of [['throw', new Error('password=fixture-only')], ['null', null]]) {
  test(`실제 워커: 삽입 응답 ${label}은 한 번 알리고 재삽입하지 않는다`, async () => {
    const r = await runMonitor(result);
    assert.equal(r.inserted.length, 1);
    assert.equal(r.alerts.length, 1);
    assert.doesNotMatch(JSON.stringify(r.alerts), /password|fixture-only/);
  });
}
test('실제 워커: 기존 활성 잡을 읽었으면 새 잡을 넣지 않는다', async () => {
  const r = await runMonitor(null, { existing: [{ id: 'existing-owned-job' }] });
  assert.equal(r.inserted.length, 0);
  assert.equal(r.alerts.length, 0);
});
test('실제 워커: 꺼짐 또는 상태 조회 실패에서 새 잡을 넣지 않는다', async () => {
  const off = await runMonitor(null, { active: false });
  const unknown = await runMonitor(null, { stateError: { code: '42501' } });
  assert.equal(off.inserted.length, 0);
  assert.equal(off.alerts.length, 0);
  assert.equal(unknown.inserted.length, 0);
  assert.equal(unknown.alerts.length, 1);
});
