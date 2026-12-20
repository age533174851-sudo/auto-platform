// 지갑 조회가 **연결을 못 읽은 것**을 「연결이 없다」로 답하지 않는다.
//
// `readConnectionWallet`(그리고 그 앞의 `/api/wallets` 라우트)은
// `exchange_connections` 조회의 `error`를 버리고 `data`만 봤다. DB가 잠깐
// 실패하면 `data`가 null이고, 그 null을 "행이 없음"과 같이 읽어
// 404 `connection_not_found` — 화면 문장으로는
// **「거래소 연결을 찾지 못했습니다 — 지워졌거나 내 연결이 아닙니다」**를 냈다.
//
// 지갑 개요(`walletRead.ts`)는 방금 **연결 목록에서 읽은** 연결 id로 이 함수를
// 부르므로, 그 자리의 "없다"는 언제나 거짓이다. 그 말을 믿은 사용자는 키를
// 다시 발급하거나 연결을 다시 만든다. 현물 주문 경로(`spotOrderExecutor`)가
// 같은 모양을 `connection_unreadable`·503으로 이미 고쳤다 — 같은 코드를 쓴다.
//
// 거래소는 부르지 않는다(`fetch`는 던지도록 막아 둔다).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src/lib/markets/readWallet.ts');
const ROUTE = path.join(ROOT, 'src/app/api/wallets/route.ts');

const orig = Module._resolveFilename;
Module._resolveFilename = function (req, ...a) {
  let p = null;
  if (req.startsWith('@/')) p = path.join(ROOT, 'src', req.slice(2));
  else if (req.startsWith('.')) p = path.resolve(path.dirname(a[0]?.filename || ROOT), req);
  if (p) for (const c of [p, p + '.ts', p + '.tsx', path.join(p, 'index.ts')])
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return orig.call(this, req, ...a);
};
for (const ext of ['.ts', '.tsx']) Module._extensions[ext] = (m, f) => {
  m._compile(ts.transpileModule(fs.readFileSync(f, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React,
    },
  }).outputText, f);
};

globalThis.fetch = async () => { throw new Error('이 시험은 네트워크를 쓰면 안 된다'); };

const { readConnectionWallet } = require(SRC);

/** `exchange_connections` 조회 한 번만 답하는 최소 가짜 */
function sbWithConnRead(res) {
  const q = { select: () => q, eq: () => q, maybeSingle: async () => res };
  return { from: () => q };
}

test('★ 연결 조회가 실패하면 「연결 없음」(404)으로 답하지 않는다', async () => {
  const r = await readConnectionWallet(
    sbWithConnRead({ data: null, error: { message: 'timeout' } }), 'u1', 'c1');
  assert.equal(r.ok, false);
  assert.notEqual(r.error, 'connection_not_found',
    '조회 실패를 연결 없음으로 적었다');
  assert.equal(r.error, 'connection_unreadable');
  assert.equal(r.status, 503);
  assert.match(String(r.message), /읽지 못/);
  assert.doesNotMatch(String(r.message), /찾지 못|찾을 수 없|지워졌/);
});

test('★ 응답 자체가 깨져도(null) 「연결 없음」으로 답하지 않는다', async () => {
  const sb = { from: () => {
    const q = { select: () => q, eq: () => q, maybeSingle: async () => null };
    return q;
  } };
  const r = await readConnectionWallet(sb, 'u1', 'c1');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'connection_unreadable');
  assert.equal(r.status, 503);
});

test('대조군: 행이 정말 없으면 그대로 connection_not_found · 404', async () => {
  const r = await readConnectionWallet(
    sbWithConnRead({ data: null, error: null }), 'u1', 'c1');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'connection_not_found');
  assert.equal(r.status, 404);
});

test('★ /api/wallets 라우트가 연결을 따로 읽어 같은 거짓을 다시 만들지 않는다', () => {
  // 라우트에 자기 조회가 남아 있으면 함수를 고쳐도 라우트가 먼저 404를 낸다
  // — 경로가 둘인데 한쪽만 고친 것이 된다. 판단은 readConnectionWallet 한 곳.
  const code = fs.readFileSync(ROUTE, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /exchange_connections/,
    '라우트가 exchange_connections를 직접 읽는다');
  assert.match(code, /readConnectionWallet\(/);
  assert.match(code, /status:\s*r\.status/, '라우트가 함수의 상태 코드를 옮기지 않는다');
});
