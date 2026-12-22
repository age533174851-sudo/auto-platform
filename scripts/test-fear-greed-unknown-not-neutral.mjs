// 공포·탐욕 지수를 **못 읽은 것을 「중립 50」으로 적지 않는다.**
//
// 무엇이 문제였나
// ───────────────
// `/api/feargreed`는 공급원이 실패하면 `crypto: null`로 502를 준다. 그 라우트의
// 머리말이 직접 적는다: "못 읽은 값을 50(중립)으로 꾸며서 통과시키지 않는다."
//
// 그런데 그 값을 읽는 카드 다섯 곳이 전부
//
//   setFg(d?.crypto?.value ?? d?.value ?? 50)      ← 못 읽으면 50
//   useState<number>(50)                           ← 읽기 전에도 50
//
// 이었다. 그리고 `committee.ts`의 시장심리 위원은 `fearGreed ?? 50`으로 다시
// 한 번 50을 채운다. 그래서 공급원이 죽어 있어도 「AI 투자위원회」 카드는
//
//   시장심리 AI · 보유 50 · 「중립(F&G 50) — 관망」 · 위원회 가중치 20%
//
// 를 **관측한 근거처럼** 적고, 그 표가 합의 강도·방향 bias·배분·레버리지까지
// 흘러 들어갔다. 관측하지 않은 지수가 "관망" 한 표로 세어진 것이다.
//
// 고친 뒤의 규칙
// ──────────────
// ① 응답 판정은 `lib/dca/aiDca.ts`의 `readFearGreedValue` **한 곳**이다(「AI 매수 DCA」
//    카드는 이미 그것으로 고쳐졌고, 나머지 다섯 카드만 남아 있었다). 카드들은
//    `lib/ui/fearGreed.ts`의 `fetchFearGreedValue`로 그것을 부른다.
// ② 지수를 모르면 시장심리 위원은 **기권**한다 — 가중치 0, 「미확인」.
//    나머지 위원의 표만으로 집계한다. 0과 100은 실제 값이므로 기권이 아니다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const Module = require('module');
const root = resolve(import.meta.dirname, '..');

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (req.startsWith('@/')) req = join(root, 'src', req.slice(2));
  return origResolve.call(this, req, parent, ...rest);
};
for (const ext of ['.ts', '.tsx']) {
  Module._extensions[ext] = function (mod, filename) {
    mod._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
      fileName: filename,
    }).outputText, filename);
  };
}
const R = (p) => require(resolve(root, 'src', p));
const src = (p) => readFileSync(resolve(root, 'src', p), 'utf8');

const { convene } = R('lib/autotrade/committee.ts');

/** 꾸준히 오르는 봉 — 퀀트 위원이 매수로 기우는 입력 */
const UP = Array.from({ length: 120 }, (_, i) => 100 + i * 0.8 + Math.sin(i / 3) * 0.4);
const sentiment = (r) => r.members.find((m) => m.id === 'sentiment');

test('★★ 지수를 모르면 시장심리 위원은 「중립(F&G 50)」을 적지 않고 기권한다', () => {
  for (const fg of [undefined, null, Number.NaN, -1, 101, Infinity]) {
    const r = convene({ prices: UP, fearGreed: fg });
    const s = sentiment(r);
    assert.ok(s, '시장심리 위원이 목록에서 사라지면 기권이 보이지 않는다');
    assert.equal(s.abstained, true, `fearGreed=${fg}: 기권으로 표시해야 한다`);
    assert.equal(s.weight, 0, `fearGreed=${fg}: 관측하지 않은 지수가 표로 세어졌다`);
    // 「중립이라는 뜻이 아닙니다」는 괜찮다 — 막는 것은 중립을 **관측했다**는 문장이다
    assert.doesNotMatch(s.rationale, /F&G\s*50|중립\(/, `fearGreed=${fg}: 「${s.rationale}」`);
    assert.match(s.rationale, /읽지 못/);
    assert.equal(r.buyPct + r.holdPct + r.sellPct, 100);
  }
});

test('★ 기권한 위원의 표는 집계에 들어가지 않는다 — 50을 넣은 결과와 달라야 한다', () => {
  const unknown = convene({ prices: UP });
  const fifty = convene({ prices: UP, fearGreed: 50 });
  // 50이면 시장심리가 「보유」 한 표(가중치 20%)를 낸다. 모르면 그 표가 없다.
  assert.equal(sentiment(fifty).abstained, undefined);
  assert.equal(sentiment(fifty).weight, 0.2);
  assert.ok(unknown.holdPct < fifty.holdPct,
    `미확인 지수가 여전히 보유 표로 세어진다 (미확인 ${unknown.holdPct}% · 50 ${fifty.holdPct}%)`);
  assert.match(unknown.summary, /시장심리 미확인/);
});

test('대조군: 0과 100은 실제 관측값이다 — 기권이 아니다', () => {
  const r0 = sentiment(convene({ prices: UP, fearGreed: 0 }));
  const r100 = sentiment(convene({ prices: UP, fearGreed: 100 }));
  assert.equal(r0.abstained, undefined);
  assert.equal(r0.vote, 'buy');
  assert.match(r0.rationale, /F&G 0/);
  assert.equal(r100.abstained, undefined);
  assert.equal(r100.vote, 'sell');
});

test('응답 읽기 한 곳: 카드용 호출은 정본 판정(aiDca)을 그대로 쓴다', async () => {
  // 판정 자체는 `aiDca.test.ts`가 시험한다. 여기서는 **카드가 실제로 받는 값**을 본다.
  const { fetchFearGreedValue } = R('lib/ui/fearGreed.ts');
  const orig = globalThis.fetch;
  const reply = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  try {
    // 라우트의 실패 응답 그대로 — 502 · crypto:null
    globalThis.fetch = reply(502, { crypto: null, error: 'fear_greed_unavailable' });
    assert.equal(await fetchFearGreedValue(), null);
    // 502 인데 값처럼 보이는 칸이 있어도 읽지 않는다
    globalThis.fetch = reply(502, { crypto: { value: 30 } });
    assert.equal(await fetchFearGreedValue(), null);
    // 라우트가 보낸 적 없는 모양(`d.value`)
    globalThis.fetch = reply(200, { value: 50 });
    assert.equal(await fetchFearGreedValue(), null);
    globalThis.fetch = async () => { throw new Error('network'); };
    assert.equal(await fetchFearGreedValue(), null);
    globalThis.fetch = reply(200, { crypto: { value: 0 } });
    assert.equal(await fetchFearGreedValue(), 0, '0 은 실제 지수다');
    globalThis.fetch = reply(200, { crypto: { value: 23 } });
    assert.equal(await fetchFearGreedValue(), 23);
  } finally {
    globalThis.fetch = orig;
  }
  const helper = src('lib/ui/fearGreed.ts');
  assert.match(helper, /from '\.\.\/dca\/aiDca'/, '판정을 복제하지 않고 정본을 부른다');
  assert.doesNotMatch(helper, /export function readFearGreedValue/, '판정이 두 곳이 된다');
});

test('★ 배정 시장도 모르는 지수에 50을 채우지 않는다', () => {
  const s = src('lib/autotrade/strategyMarket.ts');
  assert.doesNotMatch(s, /fearGreed\s*=\s*50/, 'strategyMarket.ts 가 기본값 50 으로 지수를 지어낸다');
});

const PANELS = [
  'components/CommitteePanel.tsx',
  'components/AllocationPanel.tsx',
  'components/AdaptiveLeveragePanel.tsx',
  'components/StrategyMarketPanel.tsx',
  'components/TacticalPanel.tsx',
];

test('★★ 지수를 읽는 카드 다섯이 모두 정본으로 읽고 50을 채우지 않는다', () => {
  for (const p of PANELS) {
    const s = src(p);
    assert.match(s, /from '@\/lib\/ui\/fearGreed'/, `${p}: 응답을 카드마다 따로 읽는다`);
    assert.doesNotMatch(s, /fetch\('\/api\/feargreed'/, `${p}: 정본을 거치지 않고 직접 읽는다`);
    assert.doesNotMatch(s, /\?\?\s*50\b/, `${p}: 못 읽은 지수를 50 으로 채운다`);
    assert.doesNotMatch(s, /setFg\(\s*50\s*\)/, `${p}: 실패를 50 으로 적는다`);
    assert.doesNotMatch(s, /useState<number>\(\s*50\s*\)/, `${p}: 읽기 전부터 50 이다`);
  }
});

test('위원 카드가 기권을 「보유」로 그리지 않는다', () => {
  const s = src('components/CommitteePanel.tsx');
  assert.match(s, /abstained/, 'CommitteePanel 이 기권을 구분하지 않는다 — 「보유 0」으로 보인다');
});
