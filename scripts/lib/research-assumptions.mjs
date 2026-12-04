// scripts/lib/research-assumptions.mjs
//
// **연구 가정값의 이름을 한 곳에 둔다.**
//
// 이 목록은 두 검사기가 쓴다:
//
//   · `check-research-isolation.mjs` — 실행 경로가 연구 모듈·가정값을
//     읽는지 본다 (가정값이 실제 주문 크기를 정하는 것을 막는다)
//   · `check-research-kernel.mjs`    — 연구와 실행이 **함께 쓰는 커널**에
//     가정값이 들어오는지 본다 (커널은 양쪽이 믿는 바닥이다)
//
// 두 곳에 같은 배열을 적으면 언젠가 한쪽에만 이름이 추가되고, 그때
// 추가되지 않은 쪽은 **막는 것처럼 보이면서 아무것도 막지 않는다**
// (`CLAUDE.md`: 같은 판단이 두 곳에 있으면 언젠가 갈린다).

/** 연구·시뮬레이션 전용 모듈. 실행이 읽으면 안 된다 */
export const RESEARCH_MODULES = [
  'simModel', 'profileMonteCarlo', 'profileSim', 'monteCarlo', 'edgeSweep',
];

/** 가정값의 이름들 — 잰 값이 아니라 넣은 값이다 */
export const ASSUMPTION_NAMES = [
  { needle: 'edgePp', why: '몬테카를로에서 승률을 임의로 올려 넣는 가정값입니다' },
  { needle: 'assumedWinRate', why: '가정한 승률입니다 — 실제로 잰 값이 아닙니다' },
  { needle: 'assumedEdge', why: '가정한 우위입니다 — 실행이 읽으면 안 됩니다' },
  { needle: 'AssumedEdge', why: '가정 우위 타입입니다 — 실행 경로에 오면 안 됩니다' },
];

/**
 * 실제 돈이 움직이는 경로의 뿌리.
 *
 * `check-research-isolation.mjs`의 `EXECUTION_GLOBS`와 같은 집합을
 * 가리킨다 — 그쪽은 파일을 모으기 위한 glob이고, 이쪽은 **경로가 그
 * 안에 드는지 판정**하기 위한 접두어다. 커널이 이 중 하나라도 읽으면
 * "양쪽이 믿는 바닥"이 아니라 실행 경로의 일부가 된다.
 */
export const EXECUTION_ROOTS = [
  'src/app/api/autotrade/',
  'src/app/api/binance/',
  'src/app/api/gate/',
  'src/app/api/orders/',
  'src/lib/engine/',
  'src/lib/exchanges/',
  'src/lib/risk/',
  'worker/src/',
];

// ── 연구에 **닿는가** — 한 걸음 건너까지 본다 ─────────────────────
//
// ★ `check-research-isolation.mjs` 는 import 명세의 **글자**를 줄 단위로
//   봤다. 두 가지를 놓쳤다. 실제 실행 파일에 넣고 검사기를 돌려서 얻은
//   값이다 (대조 rc=0 · **삭제 대조(직접 import) rc=1** 로 탐침 유효):
//
//     import … from '@/lib/strategies/simModel'       rc=1  옳다
//     import … from '@/lib/strategies/costAnalysis'   rc=0  구멍
//     import … from '@/lib/strategies/simModel.js'    rc=0  구멍
//
//   첫 구멍이 **한 걸음 건너**다. `costAnalysis.ts` 는 `./simModel` 을
//   불러온다(오늘 저장소에 있는 간선이다). 실행 경로가 `costAnalysis` 를
//   불러오면 연구 코드가 실행 런타임에 들어온다 — 이 검사가 막으려는
//   "연구가 깨지면 실제 매매까지 같이 멈춘다" 그 상태인데, 검사기는
//   통과라고 적었다.
//
//   둘째는 **확장자**다. 예전 정규식은 모듈 이름이 닫는 따옴표 바로 앞에
//   있어야 맞았다. `'…/simModel.js'` 는 끝이 `.js` 라서 한 글자도 맞지
//   않는다. 지금 저장소의 실행 경로에는 확장자 import 가 0곳이라 아직
//   쓰이지 않은 모양이지만, 쓰이는 순간 조용히 통과한다.
//
// 거짓 RED 위험을 먼저 쟀다: 실행 경로 **233개 중 연구에 닿는 것 0개**.
// 그래서 이 강화로 main 이 빨강이 되지 않는다.
//
// 판정을 여기 두는 이유는 이 파일의 머리말 그대로다 — 두 검사기가 같은
// 목록을 쓰는데 판정이 각자 있으면 언젠가 갈린다.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

/** 한 파일이 가리키는 import·export 명세 (정적 · 부수효과 · 동적) */
export function importSpecs(src) {
  const out = [];
  for (const re of [
    /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const m of String(src).matchAll(re)) out.push(m[1]);
  }
  return [...new Set(out)];
}

/**
 * `@/…` · 상대 경로 → 저장소 경로. **확장자가 붙어 있어도 찾는다.**
 * 외부 패키지와 찾지 못한 것은 null (이 판정의 대상이 아니다).
 */
export function resolveSpec(fromFile, spec) {
  let base;
  if (spec.startsWith('@/')) base = `src/${spec.slice(2)}`;
  else if (spec.startsWith('.')) base = normalize(join(dirname(fromFile), spec)).replaceAll('\\', '/');
  else return null;
  const bare = base.replace(/\.(m?[jt]sx?)$/, '');
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${bare}.ts`, `${bare}.tsx`,
                   join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(c)) return String(c).replaceAll('\\', '/');
  }
  return null;
}

/** 이 경로가 연구 모듈 자신인가 */
export function isResearchFile(file) {
  const f = String(file).replaceAll('\\', '/');
  return RESEARCH_MODULES.some(m => f.endsWith(`/${m}.ts`) || f.endsWith(`/${m}.tsx`));
}

/**
 * `file` 에서 연구 모듈까지 가는 경로. 없으면 null.
 *
 * 돌려주는 것은 `[시작, …, 연구모듈]` 이다 — 길이 2면 직접 import 고,
 * 3 이상이면 한 걸음 건너다. **무엇을 거쳐 닿았는지 적어야** 고칠 자리를
 * 안다.
 *
 * 시험이 바꿔 넣을 수 있게 `read` · `exists` 를 받는다.
 */
export function researchPathFrom(file, {
  memo = new Map(),
  read = (p) => readFileSync(p, 'utf8'),
  exists = existsSync,
  skip = (p) => p.includes('.test.'),
} = {}) {
  const walk = (cur, stack) => {
    const key = cur;
    if (memo.has(key)) return memo.get(key);
    if (stack.has(cur)) return null;              // 순환 — 이 갈래로는 못 닿는다
    if (isResearchFile(cur)) { memo.set(key, [cur]); return [cur]; }
    let src;
    try { src = read(cur); } catch { memo.set(key, null); return null; }
    stack.add(cur);
    for (const spec of importSpecs(src)) {
      let next;
      if (spec.startsWith('@/')) next = `src/${spec.slice(2)}`;
      else if (spec.startsWith('.')) next = normalize(join(dirname(cur), spec)).replaceAll('\\', '/');
      else continue;
      const bare = next.replace(/\.(m?[jt]sx?)$/, '');
      let hit = null;
      for (const c of [next, `${next}.ts`, `${next}.tsx`, `${bare}.ts`, `${bare}.tsx`,
                       join(next, 'index.ts'), join(next, 'index.tsx')]) {
        if (exists(c)) { hit = String(c).replaceAll('\\', '/'); break; }
      }
      if (!hit || skip(hit)) continue;
      const rest = walk(hit, stack);
      if (rest) { stack.delete(cur); const r = [cur, ...rest]; memo.set(key, r); return r; }
    }
    stack.delete(cur);
    memo.set(key, null);
    return null;
  };
  return walk(String(file).replaceAll('\\', '/'), new Set());
}
