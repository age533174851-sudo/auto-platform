// 매매 복기(JournalReviewPage)의 「최고 수익」·「최대 손실」 카드.
//
// 예전에는 전체 거래에서 손익이 가장 큰 줄을 「최고 수익」, 가장 작은 줄을
// 「최대 손실」로 골랐다. 그래서
//   · 전부 손실인 일지 → 「최고 수익」 칸에 손실 거래가 초록색 **"+-₩5,000"**
//   · 전부 수익인 일지 → 「최대 손실」 칸에 수익 거래가 빨간색으로
//   · 거래가 하나뿐 → 같은 거래가 두 칸에 동시에
// 가 그려졌다. 수익 거래가 없으면 「최고 수익」은 **없는 것**이다.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = Module.createRequire(import.meta.url);
const ts = require('typescript');
const root = resolve(import.meta.dirname, '..');
const HELPER = resolve(root, 'src/lib/ui/journalExtremes.ts');
const PAGE = resolve(root, 'src/components/pages/JournalReviewPage.tsx');

function load() {
  const src = readFileSync(HELPER, 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const m = new Module(HELPER);
  m._compile(js, HELPER);
  return m.exports;
}

const t = (id, netPnL) => ({ id, netPnL });

test('★ 전부 손실이면 「최고 수익」은 없다 — 손실 거래를 수익 칸에 넣지 않는다', () => {
  const { pickJournalExtremes } = load();
  const r = pickJournalExtremes([t('a', -5000), t('b', -1200), t('c', -300)]);
  assert.equal(r.best, undefined);
  assert.equal(r.worst?.id, 'a');
});

test('★ 전부 수익이면 「최대 손실」은 없다 — 수익 거래를 손실 칸에 넣지 않는다', () => {
  const { pickJournalExtremes } = load();
  const r = pickJournalExtremes([t('a', 5000), t('b', 1200)]);
  assert.equal(r.best?.id, 'a');
  assert.equal(r.worst, undefined);
});

test('★ 본전(0) 거래는 수익도 손실도 아니다', () => {
  const { pickJournalExtremes } = load();
  const r = pickJournalExtremes([t('z', 0)]);
  assert.equal(r.best, undefined);
  assert.equal(r.worst, undefined);
});

test('섞여 있으면 가장 큰 수익과 가장 큰 손실을 고른다', () => {
  const { pickJournalExtremes } = load();
  const r = pickJournalExtremes([t('a', 300), t('b', -900), t('c', 4500), t('d', -100)]);
  assert.equal(r.best?.id, 'c');
  assert.equal(r.worst?.id, 'b');
});

test('목록이 아니거나 손익이 수가 아닌 줄은 고르지 않는다', () => {
  const { pickJournalExtremes } = load();
  assert.deepEqual(pickJournalExtremes(null), { best: undefined, worst: undefined });
  const r = pickJournalExtremes([t('n', NaN), t('s', '900'), null, t('ok', 10)]);
  assert.equal(r.best?.id, 'ok');
  assert.equal(r.worst, undefined);
});

test('배선 — 화면이 이 판정을 쓰고, 전체에서 최댓값·최솟값을 직접 고르지 않는다', () => {
  const page = readFileSync(PAGE, 'utf8');
  assert.match(page, /pickJournalExtremes\(/, '화면이 pickJournalExtremes 를 부르지 않는다');
  assert.doesNotMatch(page, /t\.netPnL\s*>\s*best\.netPnL/, '옛 전체 최댓값 선택이 남아 있다');
  assert.doesNotMatch(page, /t\.netPnL\s*<\s*worst\.netPnL/, '옛 전체 최솟값 선택이 남아 있다');
});
