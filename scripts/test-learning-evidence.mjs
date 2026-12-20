// 「AI 자기학습」이 근거 없는 매매로 학습을 만들고 Tactical 비중에 넣지 않는다.
//
// 무엇이 있었나
// ─────────────
// `LearningPanel`은 브라우저의 옛 원화 장부(`tg_paper_account_v1`)에서
// 매매가 5건 안 되면 **코드에 박힌 데모 매매**(「횡보 Trend 승률 25%」,
// 건당 +150,000원 같은 값)로 승률 표와 인사이트를 그렸다. 화면 어디에도
// 데모라는 표시가 없었고, 「학습을 Tactical에 반영」을 누르면 그 지어낸
// 표가 `tg_regime_learning_v1`에 저장되어 `computeTactical`이 AI Tactical
// 비중을 곱하는 데 썼다.
//
// 옛 장부 자체도 근거가 아니다. 정본 `legacyLedger.ts`가
// `LOCAL_KRW_PAPER.usableForStats: false`로 적어 두었다 — 같은 판단이
// 이 패널에서만 갈려 있었다.
//
// 모듈을 복제하지 않고 **같은 파일을 컴파일해서** 부른다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const ts = require_('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function load(rel) {
  const abs = path.join(ROOT, rel);
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => { throw new Error('unexpected require: ' + id); };
  new Function('require', 'module', 'exports', js)(req, mod, mod.exports);
  return mod.exports;
}

const L = load('src/lib/autotrade/learning.ts');
const PANEL = fs.readFileSync(path.join(ROOT, 'src/components/LearningPanel.tsx'), 'utf8');

const t = (regime, family, win, pnl) => ({ regime, family, win, pnl });
const MANY = [
  t('RANGE', 'trend', false, -1), t('RANGE', 'trend', false, -1), t('RANGE', 'trend', true, 2),
  t('TREND_UP', 'trend', true, 3), t('TREND_UP', 'trend', true, 3), t('TREND_UP', 'trend', true, 3),
];

test('근거를 판정하는 정본이 learning.ts 에 있다', () => {
  assert.equal(typeof L.learningEvidence, 'function');
});

test('★ 통계 근거가 아닌 장부의 매매는 학습 근거가 아니다 — 표본이 많아도', () => {
  const ev = L.learningEvidence(MANY, { usableForStats: false });
  assert.equal(ev.code, 'NO_EVIDENCE');
  assert.deepEqual(ev.trades, []);
  assert.ok(ev.reason && ev.reason.length > 0, '왜 학습하지 않는지 적어야 한다');
});

test('★ 표본이 모자라면 아무것도 채워 넣지 않는다 (데모로 대신하지 않는다)', () => {
  for (const n of [0, 1, 4]) {
    const ev = L.learningEvidence(MANY.slice(0, n), { usableForStats: true });
    assert.equal(ev.code, 'NO_EVIDENCE', `${n}건`);
    assert.deepEqual(ev.trades, [], `${n}건인데 매매를 지어냈다`);
  }
});

test('통계에 쓸 수 있는 장부에서 표본이 충분하면 그 매매 그대로 학습한다', () => {
  const ev = L.learningEvidence(MANY, { usableForStats: true });
  assert.equal(ev.code, 'LEDGER');
  assert.deepEqual(ev.trades, MANY);
});

test('목록이 아닌 입력은 근거 없음이다', () => {
  for (const bad of [null, undefined, 'x', {}]) {
    assert.equal(L.learningEvidence(bad, { usableForStats: true }).code, 'NO_EVIDENCE');
  }
});

test('★ 패널에 지어낸 데모 매매가 없다', () => {
  assert.doesNotMatch(PANEL, /demoTrades/);
  assert.doesNotMatch(PANEL, /add\('RANGE', 'trend'/);
});

test('★ 패널이 옛 장부의 통계 근거 여부를 정본(legacyLedger)에서 읽는다', () => {
  assert.match(PANEL, /legacyLedgerInfo\('LOCAL_KRW_PAPER'\)/);
  assert.match(PANEL, /learningEvidence\(/);
});

test('★ 근거가 없으면 「Tactical에 반영」을 누를 수 없다', () => {
  assert.match(PANEL, /disabled=\{!canApply\}/);
  assert.match(PANEL, /if \(!canApply\) return;/);
});

test('★ 예전 키(v1)에 남은 학습 — 데모에서 나왔을 수 있다 — 을 Tactical 이 읽지 않는다', () => {
  const store = new Map([['tg_regime_learning_v1', JSON.stringify({
    RANGE: { trend: { trades: 8, wins: 2, winRate: 25, totalPnl: -400000, adjust: 0.5 } },
  })]]);
  const realWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, v); },
    },
  };
  try {
    const m = L.loadLearning();
    assert.equal(L.getAdjust(m, 'RANGE', 'trend'), 1, '예전 키의 조정계수가 비중에 들어갔다');
    // 예전 값을 지우지도 않는다 — 사용자 기록을 우리가 정리할 근거가 없다.
    assert.ok(store.has('tg_regime_learning_v1'));
  } finally {
    if (realWindow === undefined) delete globalThis.window; else globalThis.window = realWindow;
  }
});
