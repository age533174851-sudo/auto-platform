#!/usr/bin/env node
// scripts/check-function-body-parser.mjs
//
// **검사기가 함수 본문을 정확히 읽는지 검사한다.**
//
// 검사기가 틀린 곳을 보고 있으면 그 검사기는 초록을 켤 뿐 아무것도 지키지
// 않는다. 예전 `fnBodyAt()`이 그랬다 — 반환 타입이 직접 객체면 타입 블록을
// 본문으로 읽었다. 여기서 그 자리를 닫는다.
//
// 아래 픽스처는 전부 **실제로 겪었거나 겪을 수 있는 모양**이다. 통과하는
// 것만 넣지 않았다: F3은 옛 구현이 실패하던 바로 그 모양이고, F12·F13은
// "못 읽었다"를 조용히 빈 본문으로 넘기지 않는지 본다.
//
// **세 판정을 전부 본다 — 전에는 하나만 봤다.**
// ──────────────────────────────────────────
// 모듈은 셋을 내보내는데 이 검사는 `functionBody`만 봤다:
//
//   functionBody          ← 픽스처 15건
//   variableFunctionBody  ← 0건.  check-ui-truth-claims 가 쓴다
//   functionBodyOrFail    ← 0건.  check-paper-open-atomic ·
//                                 check-paper-capacity 가 쓴다
//
// 모의 원자적 진입·계좌 용량·UI 사실성을 지키는 판정 둘이 픽스처 0건이었다.
// "검사기가 본문을 정확히 읽는지 검사한다"면서 셋 중 하나만 본 것이다.
//
// 그 빈자리 때문에 실제 결함 하나가 살아 있었다. 본문을 `node.pos`부터
// 떴는데 `pos`는 **선행 trivia(주석)를 포함**하고 `trimStart()`는 공백만
// 지운다. 그래서 서명과 `{` 사이의 주석이 본문으로 들어왔다:
//
//   function f(): void /* X */ { … }        → 본문 "/* X */ { … }"
//   const f = useCallback(() => /* X */ {…}) → 본문 "/* X */ {…}"
//
// 요구 앵커를 보는 소비자에게는 주석에 적어 둔 글자가 본문에 있는 것이
// 된다. **지금 소비자 넷은 모두 받은 본문에서 주석을 벗기므로 측정된
// 노출은 0이다** — 과장하지 않는다. 하지만 그것은 소비자가 매번 기억해야
// 하는 규율이고, 계약은 모듈에서 지켜야 한다. T1~T3이 그 자리를 닫는다.
import { functionBody, functionBodyOrFail, variableFunctionBody } from './lib/function-body.mjs';

let bad = 0;
const err = (m) => { console.error(`::error::${m}`); bad += 1; };

/** 본문 안에 BODY 표식이 있고, 타입 조각이 섞여 들어오지 않아야 한다 */
function wantBody(label, src, name, mustHave = 'BODY', mustNotHave = null) {
  const r = functionBody(src, name);
  if (!r.ok) { err(`${label}: 본문을 읽지 못했습니다 — ${r.reason}`); return; }
  if (!r.body.includes(mustHave)) {
    err(`${label}: 본문에 ${mustHave}가 없습니다 — 읽은 것: ${JSON.stringify(r.body.slice(0, 70))}`);
    return;
  }
  if (mustNotHave && r.body.includes(mustNotHave)) {
    err(`${label}: 본문에 ${mustNotHave}가 섞였습니다 — 타입을 본문으로 읽었을 수 있습니다`);
    return;
  }
  console.log(`  ✓ ${label}`);
}

function wantFailure(label, src, name) {
  const r = functionBody(src, name);
  if (r.ok) {
    err(`${label}: 실패해야 하는데 본문을 돌려줬습니다 — ${JSON.stringify(r.body.slice(0, 70))}`);
    return;
  }
  console.log(`  ✓ ${label} (${r.reason})`);
}

/** `const 이름 = () => {…}` 쪽. 같은 규율을 같은 모양으로 본다. */
function wantVarBody(label, src, name, mustHave = 'BODY', mustNotHave = null) {
  const r = variableFunctionBody(src, name);
  if (!r.ok) { err(`${label}: 본문을 읽지 못했습니다 — ${r.reason}`); return; }
  if (!r.body.includes(mustHave)) {
    err(`${label}: 본문에 ${mustHave}가 없습니다 — 읽은 것: ${JSON.stringify(r.body.slice(0, 70))}`);
    return;
  }
  if (mustNotHave && r.body.includes(mustNotHave)) {
    err(`${label}: 본문에 ${mustNotHave}가 섞였습니다`);
    return;
  }
  console.log(`  ✓ ${label}`);
}

function wantVarFailure(label, src, name) {
  const r = variableFunctionBody(src, name);
  if (r.ok) {
    err(`${label}: 실패해야 하는데 본문을 돌려줬습니다 — ${JSON.stringify(r.body.slice(0, 70))}`);
    return;
  }
  console.log(`  ✓ ${label} (${r.reason})`);
}

/** 본문이 **여는 중괄호에서 시작**해야 한다 — 그 앞의 주석은 본문이 아니다. */
function wantStartsAtBrace(label, read) {
  const r = read();
  if (!r.ok) { err(`${label}: 본문을 읽지 못했습니다 — ${r.reason}`); return; }
  if (!r.body.startsWith('{')) {
    err(`${label}: 본문이 '{'에서 시작하지 않습니다 — ${JSON.stringify(r.body.slice(0, 60))}`
      + ' (서명과 중괄호 사이의 주석이 본문으로 들어왔습니다)');
    return;
  }
  if (r.body.includes('ANCHOR_IN_COMMENT')) {
    err(`${label}: 주석에 적어 둔 글자가 본문에 섞였습니다 — 요구 앵커가 주석으로 만족됩니다`);
    return;
  }
  console.log(`  ✓ ${label}`);
}

console.log('함수 본문 파서:');

// F1 단순 반환 타입
wantBody('F1 단순 반환 타입', 'function f(): number {\n  const BODY = 1;\n}', 'f');

// F2 매개변수가 inline object
wantBody('F2 inline object 매개변수',
  'function f(i: { a: number; b?: { c: string } }): number {\n  const BODY = 1;\n}', 'f', 'BODY', 'c: string');

// F3 **이번에 고친 구멍** — 반환 타입이 직접 객체
wantBody('F3 직접 inline object 반환 타입',
  'function f(): {\n  ok: boolean;\n  nested: { n: number };\n} {\n  const BODY = 1;\n}', 'f', 'BODY', 'ok: boolean');

// F4 Promise<{…}>
wantBody('F4 Promise inline object',
  'async function f(): Promise<{ ok: boolean }> {\n  const BODY = 1;\n}', 'f', 'BODY', 'ok: boolean');

// F5 유니온 객체 반환
wantBody('F5 유니온 객체 반환',
  'function f(): { a: 1 } | { b: 2 } {\n  const BODY = 1;\n}', 'f', 'BODY', 'b: 2');

// F6 교차 타입 + 중첩 제네릭
wantBody('F6 교차 타입·중첩 제네릭',
  'function f(): Promise<Map<string, { a: 1 }> & { b: 2 }> {\n  const BODY = 1;\n}', 'f', 'BODY', 'b: 2');

// F7 본문 안 중첩 객체 — 본문 전체가 와야 한다
{
  const src = 'function f() {\n  const x = { a: { b: 1 } };\n  return x;\n}';
  const r = functionBody(src, 'f');
  if (!r.ok) err(`F7: ${r.reason}`);
  else if (!r.body.includes('return x')) err('F7: 본문이 중첩 객체에서 잘렸습니다');
  else console.log('  ✓ F7 본문 안 중첩 객체');
}

// F8 문자열·템플릿 안의 중괄호
{
  const src = 'function f() {\n  const a = "{ not a body }";\n  const b = `value ${ { x: 1 }.x }`;\n  const BODY = 1;\n}';
  const r = functionBody(src, 'f');
  if (!r.ok) err(`F8: ${r.reason}`);
  else if (!r.body.includes('BODY')) err('F8: 문자열 속 중괄호에서 본문이 잘렸습니다');
  else console.log('  ✓ F8 문자열·템플릿 속 중괄호');
}

// F9 주석 속 가짜 선언
wantBody('F9 주석 속 가짜 선언',
  '// function f(): { fake: true } {}\nfunction f() {\n  const BODY = 1;\n}', 'f', 'BODY', 'fake');

// F10 문자열 속 가짜 선언
wantBody('F10 문자열 속 가짜 선언',
  'const s = "function f() { FAKE }";\nfunction f() {\n  const BODY = 1;\n}', 'f', 'BODY', 'FAKE');

// F11 오버로드 — 본문 있는 구현을 고른다
wantBody('F11 오버로드',
  'function f(x: string): string;\nfunction f(x: number): number;\nfunction f(x: string | number) {\n  const BODY = 1;\n  return x;\n}', 'f');

// F12 없는 함수 — 빈 본문을 조용히 성공으로 넘기지 않는다
wantFailure('F12 없는 함수', 'function g() { const BODY = 1; }', 'f');

// F13 문법이 깨진 소스 — fail-closed
wantFailure('F13 문법 깨진 소스', 'function f(: { const BODY = 1;', 'f');

// F14 export async
wantBody('F14 export async',
  'export async function f(): Promise<void> {\n  const BODY = 1;\n}', 'f');

// F15 본문 있는 구현이 둘 — 어느 것인지 정하지 않는다
wantFailure('F15 같은 이름 구현 둘',
  'function f() { const A = 1; }\nfunction f() { const B = 2; }', 'f');

// ── T 선행 trivia: 서명과 `{` 사이의 주석은 본문이 아니다 ──
wantStartsAtBrace('T1 function: ) 와 { 사이 주석',
  () => functionBody('function f(): void /* ANCHOR_IN_COMMENT */ {\n  const BODY = 1;\n}', 'f'));
wantStartsAtBrace('T2 const arrow: => 와 { 사이 주석',
  () => variableFunctionBody('const f = async () => /* ANCHOR_IN_COMMENT */ {\n  const BODY = 1;\n};', 'f'));
wantStartsAtBrace('T3 useCallback: => 와 { 사이 주석',
  () => variableFunctionBody(
    'const f = useCallback(async () => /* ANCHOR_IN_COMMENT */ {\n  const BODY = 1;\n}, []);', 'f'));
wantStartsAtBrace('T4 줄 주석도 같다',
  () => functionBody('function f()\n  // ANCHOR_IN_COMMENT\n{\n  const BODY = 1;\n}', 'f'));

console.log('const 함수 본문 파서:');

// ── V variableFunctionBody: 픽스처가 0건이던 자리 ──
wantVarBody('V1 화살표', 'const f = () => {\n  const BODY = 1;\n};', 'f');
wantVarBody('V2 async 화살표', 'const f = async () => {\n  const BODY = 1;\n};', 'f');
wantVarBody('V3 function 식', 'const f = function () {\n  const BODY = 1;\n};', 'f');
wantVarBody('V4 useCallback', 'const f = useCallback(async () => {\n  const BODY = 1;\n}, [a, b]);', 'f');
wantVarBody('V5 useMemo 중첩', 'const f = useMemo(() => () => {\n  const BODY = 1;\n}, []);', 'f');
wantVarBody('V6 as 단정', 'const f = (() => {\n  const BODY = 1;\n}) as Handler;', 'f');
wantVarBody('V7 반환 타입이 inline object',
  'const f = (): { ok: boolean } => {\n  const BODY = 1;\n};', 'f', 'BODY', 'ok: boolean');
wantVarBody('V8 본문 안 문자열 속 중괄호',
  'const f = () => {\n  const a = "{ not a body }";\n  const BODY = 1;\n};', 'f');
wantVarBody('V9 문자열 속 가짜 선언',
  'const s = "const f = () => { FAKE }";\nconst f = () => {\n  const BODY = 1;\n};', 'f', 'BODY', 'FAKE');
wantVarBody('V10 주석 속 가짜 선언',
  '// const f = () => { FAKE }\nconst f = () => {\n  const BODY = 1;\n};', 'f', 'BODY', 'FAKE');
wantVarBody('V11 let 도 본다', 'let f = () => {\n  const BODY = 1;\n};', 'f');
wantVarFailure('V12 없는 이름', 'const g = () => { const BODY = 1; };', 'f');
wantVarFailure('V13 문법 깨진 소스', 'const f = () => { ;', 'f');
wantVarFailure('V14 같은 이름 둘',
  'const f = () => { const A = 1; };\nconst f = () => { const B = 2; };', 'f');
wantVarFailure('V15 함수가 아닌 값', 'const f = 42;', 'f');
wantVarFailure('V16 객체 속성은 변수가 아니다', 'const o = { f: () => { const BODY = 1; } };', 'f');

// 화살표 식 본문(중괄호 없음)은 **본문이 식 그대로**다. 중괄호를 요구하면
// 못 읽었다고 적게 되고, 그러면 검사기가 조용히 통과한다.
{
  const r = variableFunctionBody('const f = () => doThing();', 'f');
  if (!r.ok) err(`V17: 식 본문을 읽지 못했습니다 — ${r.reason}`);
  else if (r.body !== 'doThing()') err(`V17: 식 본문이 어긋났습니다 — ${JSON.stringify(r.body)}`);
  else console.log('  ✓ V17 화살표 식 본문');
}

console.log('실패를 조용히 넘기지 않는가:');

// ── O functionBodyOrFail: 픽스처가 0건이던 자리 ──
{
  const calls = [];
  const body = functionBodyOrFail('function f() {\n  const BODY = 1;\n}', 'f',
    (m) => calls.push(m), 'WHERE');
  if (calls.length !== 0) err(`O1: 성공인데 fail을 ${calls.length}번 불렀습니다`);
  else if (!body.includes('BODY')) err(`O1: 본문을 돌려주지 않았습니다 — ${JSON.stringify(body)}`);
  else console.log('  ✓ O1 성공이면 본문만 돌려준다');
}
{
  const calls = [];
  const body = functionBodyOrFail('function g() {}', 'f', (m) => calls.push(m), 'WHERE');
  if (calls.length !== 1) err(`O2: 실패인데 fail을 ${calls.length}번 불렀습니다 — 조용히 넘어갑니다`);
  else if (!calls[0].startsWith('WHERE: ')) err(`O2: 어디서 실패했는지 적지 않습니다 — ${JSON.stringify(calls[0])}`);
  else if (body !== '') err(`O2: 실패인데 빈 문자열이 아닙니다 — ${JSON.stringify(body)}`);
  else console.log('  ✓ O2 실패하면 fail을 부르고 빈 문자열을 준다');
}
{
  // **빈 문자열이 통과가 되지 않는다**는 것까지 본다. 소비자는 받은 본문에
  // 앵커가 있는지 보므로, 빈 문자열은 요구 앵커를 만족시키지 못해야 한다.
  const calls = [];
  const body = functionBodyOrFail('function f(: broken', 'f', (m) => calls.push(m), 'WHERE');
  if (calls.length !== 1) err(`O3: 문법 깨짐에 fail을 ${calls.length}번 불렀습니다`);
  else if (body.includes('{')) err(`O3: 반쯤 읽은 본문을 돌려줬습니다 — ${JSON.stringify(body)}`);
  else console.log('  ✓ O3 문법이 깨지면 추측한 본문을 주지 않는다');
}

if (bad) {
  console.error(`\n함수 본문 파서 계약 위반 ${bad}건.`);
  process.exit(1);
}
console.log('함수 본문 파서 확인 완료 — 반환 타입을 본문으로 읽지 않습니다');
