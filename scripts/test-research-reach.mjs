// scripts/test-research-reach.mjs
//
// **직접 불러오지 않아도 한 걸음 건너 닿으면 같은 고장이다.**
//
// `node --test scripts/test-*.mjs` (ci.yml의 글롭)에 자동으로 걸린다.
//
// 무엇이 실제로 이랬나 (기준 main ed00c1a4 · 격리 worktree 에서 실제
// 실행 파일에 import 를 넣고 `check-research-isolation.mjs` 를 돌렸다)
// ───────────────────────────────────────────────────────────────────
// 그 검사기는 import 명세의 **글자**를 줄 단위로 봤다:
//
//   new RegExp(`from\s+['"][^'"]*${m}['"]`)
//
// 모듈 이름이 닫는 따옴표 **바로 앞**에 있어야 맞는다. 돌려서 얻은 값
// (대조 rc=0 · **삭제 대조(직접 import) rc=1** 로 탐침 유효):
//
//   '@/lib/strategies/simModel'       rc=1  옳다
//   '@/lib/strategies/costAnalysis'   rc=0  구멍 — 한 걸음 건너
//   '@/lib/strategies/simModel.js'    rc=0  구멍 — 확장자
//
// 첫 구멍이 중요하다. `costAnalysis.ts` 는 `./simModel` 을 불러온다 —
// **오늘 저장소에 있는 간선이다.** 실행 경로가 `costAnalysis` 를 불러오면
// 연구 코드가 실행 런타임에 들어오고, 연구가 깨지면 실제 매매가 같이
// 멈춘다. 그것이 이 검사가 막으려는 바로 그 상태인데 통과라고 적혔다.
//
// 거짓 RED 위험은 먼저 쟀다: 실행 경로 **233개 중 연구에 닿는 것 0개**.
// 그래서 이 강화로 main 이 빨강이 되지 않는다. 아래 마지막 시험이 그
// 사실을 실제 검사기로 고정한다 — 진짜 누출이 생기면 거기서 깨진다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  importSpecs,
  isResearchFile,
  researchPathFrom,
} from './lib/research-assumptions.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 합성 그래프 — 실제 파일을 쓰지 않는다 */
const graph = (files) => ({
  read: (p) => {
    if (!(p in files)) throw new Error(`없음: ${p}`);
    return files[p];
  },
  exists: (p) => p in files,
  memo: new Map(),
});

// ── ★ 한 걸음 건너 ────────────────────────────────────────────────
test('★ 한 걸음 건너 닿는 것을 잡는다', () => {
  const g = graph({
    'src/lib/engine/a.ts': "import { x } from '@/lib/strategies/costAnalysis';",
    'src/lib/strategies/costAnalysis.ts': "import { y } from './simModel';",
    'src/lib/strategies/simModel.ts': 'export const y = 1;',
  });
  const p = researchPathFrom('src/lib/engine/a.ts', g);
  assert.deepStrictEqual([...p], [
    'src/lib/engine/a.ts',
    'src/lib/strategies/costAnalysis.ts',
    'src/lib/strategies/simModel.ts',
  ], '거쳐 간 자리를 전부 적어야 어디를 끊을지 안다');
});

test('★ 두 걸음 건너도 잡는다', () => {
  const g = graph({
    'src/lib/engine/a.ts': "import { x } from './b';",
    'src/lib/engine/b.ts': "import { y } from '../strategies/costAnalysis';",
    'src/lib/strategies/costAnalysis.ts': "import { z } from './monteCarlo';",
    'src/lib/strategies/monteCarlo.ts': 'export const z = 1;',
  });
  const p = researchPathFrom('src/lib/engine/a.ts', g);
  assert.equal(p?.length, 4, p ? p.join(' → ') : '못 찾았다');
  assert.ok(isResearchFile(p.at(-1)), '끝은 연구 모듈이어야 한다');
});

// ── ★ 확장자 ──────────────────────────────────────────────────────
for (const [how, spec] of [
  ['.js', "import { y } from '@/lib/strategies/simModel.js';"],
  ['.ts', "import { y } from '@/lib/strategies/simModel.ts';"],
  ['.mjs', "import { y } from '@/lib/strategies/simModel.mjs';"],
]) {
  test(`★ 확장자(${how})가 붙은 직접 import 도 잡는다`, () => {
    const g = graph({
      'src/lib/engine/a.ts': spec,
      'src/lib/strategies/simModel.ts': 'export const y = 1;',
    });
    const p = researchPathFrom('src/lib/engine/a.ts', g);
    assert.ok(p, `예전 정규식은 끝이 모듈 이름이어야 맞았다: ${spec}`);
    assert.equal(p.at(-1), 'src/lib/strategies/simModel.ts');
  });
}

// ── ★ 동적 import · 부수효과 import · 재수출 ──────────────────────
for (const [how, line] of [
  ['동적', "const m = await import('@/lib/strategies/simModel');"],
  ['부수효과', "import '@/lib/strategies/simModel';"],
  ['재수출', "export { y } from '@/lib/strategies/simModel';"],
  ['index 경유', "import { y } from '@/lib/strategies';"],
]) {
  test(`★ ${how} 로 닿아도 잡는다`, () => {
    const g = graph({
      'src/lib/engine/a.ts': line,
      'src/lib/strategies/index.ts': "export { y } from './simModel';",
      'src/lib/strategies/simModel.ts': 'export const y = 1;',
    });
    assert.ok(researchPathFrom('src/lib/engine/a.ts', g), `놓치면 안 된다: ${line}`);
  });
}

// ── 대조 ──────────────────────────────────────────────────────────
test('대조 — 연구와 무관한 사슬은 null 이다', () => {
  const g = graph({
    'src/lib/engine/a.ts': "import { x } from './b';\nimport React from 'react';",
    'src/lib/engine/b.ts': "import { y } from '../strategies/exitPolicy';",
    'src/lib/strategies/exitPolicy.ts': 'export const y = 1;',
  });
  assert.equal(researchPathFrom('src/lib/engine/a.ts', g), null,
    '멀쩡한 import 를 막으면 거짓 RED 다');
});

test('대조 — 외부 패키지는 보지 않는다', () => {
  assert.deepStrictEqual(
    importSpecs("import React from 'react';\nimport { x } from './b';"),
    ['react', './b'], '명세는 다 모으고, 해석 단계에서 패키지를 버린다');
});

test('대조 — 순환이 있어도 멈추지 않는다', () => {
  const g = graph({
    'src/lib/engine/a.ts': "import { x } from './b';",
    'src/lib/engine/b.ts': "import { x } from './a';",
  });
  assert.equal(researchPathFrom('src/lib/engine/a.ts', g), null);
});

test('대조 — 시험 파일은 건너뛴다', () => {
  const g = graph({
    'src/lib/engine/a.ts': "import { y } from '../strategies/simModel.test';",
    'src/lib/strategies/simModel.test.ts': "export { y } from './simModel';",
    'src/lib/strategies/simModel.ts': 'export const y = 1;',
  });
  assert.equal(researchPathFrom('src/lib/engine/a.ts', g), null,
    '시험 파일을 통해 닿는 것은 런타임 의존이 아니다');
});

test('대조 — 읽지 못한 파일을 "닿는다"로 적지 않는다', () => {
  const g = graph({ 'src/lib/engine/a.ts': "import { x } from './gone';" });
  assert.equal(researchPathFrom('src/lib/engine/a.ts', g), null);
});

// ── 지금 저장소 — 실제 검사기로 고정한다 ──────────────────────────
test('대조 — 지금 저장소에는 누출이 없다 (실제 검사기를 돌린다)', () => {
  // 목록 사본을 만들지 않기 위해 검사기를 그대로 부른다.
  const out = execFileSync('node', ['scripts/check-research-isolation.mjs'],
    { cwd: ROOT, encoding: 'utf8' });
  assert.match(out, /연구 모듈 유입 0건/, out);
});

test('대조 — costAnalysis 는 지금도 simModel 을 불러온다 (전제)', () => {
  // 이 간선이 사라지면 위의 ★ 시험들이 "오늘 있는 모양"이 아니게 된다.
  // 사라졌다면 머리말의 측정 설명을 같이 고쳐야 한다.
  const p = researchPathFrom(join(ROOT, 'src/lib/strategies/costAnalysis.ts'), { memo: new Map() });
  assert.ok(p, 'costAnalysis → simModel 간선이 사라졌다 — 머리말을 고쳐라');
  assert.ok(p.at(-1).endsWith('/simModel.ts'), p.join(' → '));
});
