// scripts/lib/function-body.mjs
//
// **함수 본문을 중괄호 세기로 찾지 않는다.**
//
// 검사기 둘이 거의 같은 `fnBodyAt()`을 각자 갖고 있었다. 둘 다 매개변수
// `)` 뒤 첫 `{…}`를 잡고, 닫는 `}` 다음 글자가 `>` `,` `|` `&`이면 반환
// 타입이라고 **추측해서** 건너뛰었다.
//
// 그 추측은 이런 모양에서 깨진다:
//
//   function f(): { ok: boolean } {
//     REAL_BODY
//   }
//
// 첫 `{ ok: boolean }`의 다음 글자가 실제 본문의 `{`라서 위 네 글자에
// 해당하지 않는다. 그래서 **반환 타입을 함수 본문으로 읽는다.** 지금
// `openPaperPosition`이 멀쩡한 것은 반환 타입이 우연히 `Promise<{…}>`라
// `>`가 뒤에 오기 때문일 뿐이다. 누가 그 타입을 직접 객체로 바꾸는 순간
// 검사기는 타입 블록을 보고 초록을 켠다 — 실제 본문은 보지도 않고.
//
// 규칙을 하나 더 붙이는 방식으로는 끝나지 않는다. 제네릭, 유니온,
// 교차 타입, 주석 속 가짜 선언, 문자열 속 중괄호가 전부 같은 종류의
// 예외를 만든다. 그래서 **TypeScript 자신에게 묻는다.** 이 저장소에는
// 이미 typescript가 devDependency로 있으므로 새로 받을 것이 없다.
//
// 못 읽으면 못 읽었다고 한다
// ──────────────────────────
// 소스가 문법적으로 깨졌거나, 이름이 없거나, 본문 있는 구현이 둘 이상이면
// **빈 문자열을 돌려주지 않고 실패를 돌려준다.** "비슷한 것 중 첫 번째"를
// 고르면 검사기는 엉뚱한 함수를 보고 통과시킨다.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let ts = null;
function typescript() {
  if (ts) return ts;
  ts = require('typescript');
  return ts;
}

/**
 * @param {string} source  파일 원문. **stripJs를 먼저 돌리지 말 것** —
 *                         주석·문자열을 지운 소스를 파서에 넣으면 위치가
 *                         어긋난다. 본문을 뽑은 뒤에 지운다.
 * @param {string} name    함수 이름 (`openPaperPosition`). 선언 문자열이 아니다.
 * @returns {{ ok: true, body: string, start: number, end: number }
 *          | { ok: false, reason: string }}
 */
export function functionBody(source, name) {
  const T = typescript();
  const src = String(source ?? '');
  if (!src.trim()) return { ok: false, reason: '소스가 비어 있습니다' };
  if (!name) return { ok: false, reason: '함수 이름이 없습니다' };

  const file = T.createSourceFile(
    'input.ts', src, T.ScriptTarget.Latest, /* setParentNodes */ true, T.ScriptKind.TS);

  // **문법이 깨졌으면 거기서 끝이다.** 반쯤 읽은 트리에서 찾은 본문은
  // 본문이 아니라 추측이다.
  const diags = file.parseDiagnostics ?? [];
  if (diags.length > 0) {
    const first = T.flattenDiagnosticMessageText(diags[0].messageText, ' ');
    return { ok: false, reason: `TypeScript가 소스를 읽지 못했습니다: ${first}` };
  }

  /** @type {import('typescript').FunctionDeclaration[]} */
  const found = [];
  const walk = (node) => {
    if (T.isFunctionDeclaration(node) && node.name && node.name.text === name && node.body) {
      found.push(node);
    }
    T.forEachChild(node, walk);
  };
  walk(file);

  if (found.length === 0) {
    return { ok: false, reason: `본문이 있는 function ${name} 선언을 찾지 못했습니다` };
  }
  if (found.length > 1) {
    // 오버로드 시그니처는 body가 없어 위에서 이미 걸러졌다. 그런데도 둘 이상이면
    // 어느 것을 볼지 우리가 정할 문제가 아니다.
    return { ok: false, reason: `본문이 있는 function ${name} 구현이 ${found.length}개입니다 — 어느 것인지 정할 수 없습니다` };
  }

  return sliceBody(src, file, found[0].body);
}

/**
 * 본문을 **여는 중괄호부터** 뜬다.
 *
 * 전에는 `src.slice(body.pos, body.end).trimStart()`였다. `node.pos`는
 * 앞 토큰이 끝난 자리라서 **선행 trivia(주석)를 포함**하고, `trimStart()`는
 * 공백만 지운다. 그래서 서명과 `{` 사이의 주석이 본문으로 들어왔다 —
 * 실제로 돌려 확인한 모양:
 *
 *   function f(): void /* X *\/ { … }
 *   const f = useCallback(async () => /* X *\/ { … }, []);
 *     → 본문 = "/* X *\/ { … }"
 *
 * 요구 앵커를 보는 소비자에게는 **주석에 적어 둔 글자가 본문에 있는 것**이
 * 된다. 지금 소비자 네 곳은 모두 받은 본문에서 주석을 벗기므로 측정된
 * 노출은 0이지만, 그것은 **소비자가 매번 기억해야 하는 규율**이다. 계약을
 * 여기서 바로잡는다.
 *
 * `getStart(file)`은 trivia를 건너뛴 첫 토큰 자리다. `start`도 같이
 * 바로잡는다 — 지금 쓰는 소비자는 없지만 틀린 값을 내보내지 않는다.
 */
function sliceBody(src, file, body) {
  const start = body.getStart(file);
  return { ok: true, body: src.slice(start, body.end), start, end: body.end };
}

/**
 * 검사기에서 쓰기 편한 형태. 실패하면 `fail`을 부르고 빈 문자열을 준다.
 * **실패를 조용히 통과로 만들지 않기 위해** fail을 반드시 받는다.
 */
export function functionBodyOrFail(source, name, fail, where) {
  const r = functionBody(source, name);
  if (!r.ok) { fail(`${where}: ${r.reason}`); return ''; }
  return r.body;
}

/**
 * `const 이름 = () => {...}` 형태의 본문을 뽑는다.
 *
 * **왜 따로 필요한가**
 * ────────────────────
 * 리액트 화면의 처리기는 대부분 `function`이 아니라 변수다:
 *
 *   const handleGlobalStop = useCallback(async () => { ... }, [deps]);
 *
 * `functionBody`는 `function` 선언만 본다. 검사기가 이 모양을 만날 때마다
 * 각자 중괄호를 세면, 문자열 속 `}`나 중첩 객체에서 한 번씩 어긋나고
 * 그때 검사기는 **엉뚱한 범위를 보고 통과시킨다.** 그래서 여기서
 * 파서에게 묻는다.
 *
 * `useCallback` / `useMemo` 처럼 함수를 감싸는 호출은 첫 인자를 본다 —
 * 감싼 함수를 못 찾으면 검사기가 "본문 없음"으로 읽고 조용히 통과할 수
 * 있기 때문이다.
 *
 * @param {string} source 파일 원문 (주석을 지우지 않은 것)
 * @param {string} name   변수 이름
 * @returns {{ ok: true, body: string } | { ok: false, reason: string }}
 */
export function variableFunctionBody(source, name) {
  const T = typescript();
  const src = String(source ?? '');
  if (!src.trim()) return { ok: false, reason: '소스가 비어 있습니다' };
  if (!name) return { ok: false, reason: '변수 이름이 없습니다' };

  const file = T.createSourceFile(
    'input.tsx', src, T.ScriptTarget.Latest, true, T.ScriptKind.TSX);
  const diags = file.parseDiagnostics ?? [];
  if (diags.length > 0) {
    const first = T.flattenDiagnosticMessageText(diags[0].messageText, ' ');
    return { ok: false, reason: `TypeScript가 소스를 읽지 못했습니다: ${first}` };
  }

  /** 함수를 감싼 호출(useCallback 등)은 벗겨 낸다. */
  const unwrap = (node) => {
    let n = node;
    for (let i = 0; i < 4 && n; i += 1) {
      if (T.isArrowFunction(n) || T.isFunctionExpression(n)) return n;
      if (T.isCallExpression(n) && n.arguments.length > 0) { n = n.arguments[0]; continue; }
      if (T.isAsExpression(n) || T.isParenthesizedExpression(n)) { n = n.expression; continue; }
      return null;
    }
    return null;
  };

  const found = [];
  const walk = (node) => {
    if (T.isVariableDeclaration(node) && node.name && node.name.text === name && node.initializer) {
      const fn = unwrap(node.initializer);
      if (fn && fn.body) found.push(fn);
    }
    T.forEachChild(node, walk);
  };
  walk(file);

  if (found.length === 0) return { ok: false, reason: `함수를 담은 const ${name} 선언을 찾지 못했습니다` };
  if (found.length > 1) return { ok: false, reason: `const ${name}이 ${found.length}개입니다 — 어느 것인지 정할 수 없습니다` };

  const { body, start, end } = sliceBody(src, file, found[0].body);
  return { ok: true, body, start, end };
}
