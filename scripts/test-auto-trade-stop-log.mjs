import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// Execute the actual client component's effect/tick with notifications unavailable.
// These fixtures stop at the risk branch; evaluation/order transport is forbidden.
const source = readFileSync(new URL('../src/components/AutoTradeEngine.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

async function stopTick(outcome) {
  let effect, tick;
  const logs = [];
  const forbiddenRequests = [];
  const modules = {
    react: { useRef: current => ({ current }), useEffect: fn => { effect = fn; } },
    '@/lib/http/errorText': { errorTextOf: String },
    '@/lib/strategies/store': { listStrategies: () => [{ id: 'fixture', enabled: true }] },
    '@/lib/autotrade/store': { saveLog: log => logs.push(log) },
    '@/lib/risk/guard': {
      checkRiskGuard: () => ({ pass: false, shouldDisable: true, reason: 'fixture loss limit' }),
      autoDisableAllStrategies: async () => outcome,
    },
  };
  const context = vm.createContext({
    window: {}, Date, Math,
    setTimeout: fn => { tick = fn; return 1; }, setInterval: () => 2,
    clearTimeout: () => {}, clearInterval: () => {},
    fetch: async url => {
      if (url !== '/api/fx') { forbiddenRequests.push(url); throw Error('Evaluation/order transport forbidden'); }
      return { json: async () => ({ rates: { USDKRW: 1375 } }) };
    },
  });
  const module = { exports: {} };
  vm.runInContext('(function(require,module,exports){' + compiled + '\n})', context)(
    name => { assert.ok(name in modules, `Unexpected dependency: ${name}`); return modules[name]; },
    module, module.exports,
  );
  module.exports.default();
  const cleanup = effect();
  try { await tick(); } finally { cleanup(); }
  assert.deepEqual(forbiddenRequests, []);
  assert.equal(logs.length, 1);
  return logs[0];
}

test('read failure is logged without relying on browser notifications', async () => {
  const log = await stopTick({ attempted: 0, disabled: 0, failed: [], listReadFailed: true, note: '목록 읽기 실패' });
  assert.equal(log.status, 'error');
  assert.match(log.reason, /목록 읽기 실패/);
  assert.doesNotMatch(log.reason, /전체 정지:/);
});

test('partial disable persistence failure reaches the execution log', async () => {
  const log = await stopTick({ attempted: 2, disabled: 1, failed: ['b'], listReadFailed: false, note: '전략 1\/2개 저장 실패' });
  assert.equal(log.status, 'error');
  assert.match(log.reason, /1\/2개 저장 실패/);
});

test('confirmed disables retain the existing blocked-entry log', async () => {
  const log = await stopTick({ attempted: 2, disabled: 2, failed: [], listReadFailed: false, note: '' });
  assert.equal(log.status, 'blocked');
  assert.match(log.reason, /전체 정지:/);
});

test('an empty active list reports entry blocking without claiming disables', async () => {
  const log = await stopTick({ attempted: 0, disabled: 0, failed: [], listReadFailed: false, note: '' });
  assert.equal(log.status, 'blocked');
  assert.match(log.reason, /신규 진입 차단:/);
  assert.doesNotMatch(log.reason, /전체 정지:/);
});
