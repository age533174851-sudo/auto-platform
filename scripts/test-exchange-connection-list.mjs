// 거래소 연결 화면이 **못 읽은 연결 목록을 「연결된 거래소가 없습니다」로
// 그리지 않는다.**
//
// 무엇이 고장이었나
// ─────────────────
// `ExchangeConnectPage`는 `/api/exchange?action=list`의 응답을
//
//   const d = await r.json();
//   setConnections(Array.isArray(d.connections) ? d.connections : []);
//
// 로 읽었다. `r.ok`를 보지 않는다. 그런데 그 라우트는 DB 조회가 실패하면
// **HTTP 500과 함께 `connections: []`** 를 돌려준다. 그래서 DB가 잠깐
// 실패하면 화면은
//
//   🔌 연결된 거래소가 없습니다 · 거래소 카드를 눌러 API 키를 연결하세요
//
// 와 모든 거래소 카드에 「미연결」을 그렸다. 연결은 그대로 있는데 사용자는
// 키가 지워진 줄 알고 **같은 키를 한 번 더 등록**한다.
//
// 판정은 `src/lib/ui/connectionList.ts` 한 곳에 있다. 이 시험은 그 파일을
// **실제로 컴파일해서** 부르고, 화면이 그 판정을 거치는지도 소스로 확인한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { stripJsComments } from './lib/strip-comments.mjs';

const require_ = createRequire(import.meta.url);
const ts = require_('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const JUDGE = 'src/lib/ui/connectionList.ts';
const PAGE = 'src/components/ExchangeConnectPage.tsx';
const ROUTE = 'src/app/api/exchange/route.ts';

function loadJudge() {
  const abs = path.join(ROOT, JUDGE);
  assert.ok(fs.existsSync(abs), `${JUDGE}이 없습니다 — 연결 목록 판정 정본이 없습니다`);
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => { throw new Error('unexpected require: ' + id); };
  new Function('require', 'module', 'exports', js)(req, mod, mod.exports);
  return mod.exports;
}

const CONN = { id: 'c1', exchange: 'binance', label: 'main' };

test('★ HTTP 500 + connections: [] 는 「연결 0개」가 아니라 UNREADABLE 이다', () => {
  const { readConnectionList } = loadJudge();
  // 라우트가 DB 조회 실패 때 실제로 내는 모양 그대로
  const r = readConnectionList({ ok: false, status: 500 },
    { error: 'canceling statement due to statement timeout', connections: [] });
  assert.equal(r.state, 'UNREADABLE');
  assert.equal(r.connections, null, '못 읽었으면 목록을 내지 않는다 — 빈 배열은 「없음」으로 읽힌다');
  assert.match(r.reason, /500/);
  assert.match(r.reason, /연결이 없다는 뜻이 아닙니다/);
});

test('본문이 목록이 아니면 UNREADABLE (200 이어도)', () => {
  const { readConnectionList } = loadJudge();
  for (const body of [null, undefined, 'oops', 42, {}, { connections: null }, { connections: 'x' }]) {
    const r = readConnectionList({ ok: true, status: 200 }, body);
    assert.equal(r.state, 'UNREADABLE', `body=${JSON.stringify(body)}`);
    assert.equal(r.connections, null);
  }
});

test('응답 자체를 못 받았으면(네트워크·JSON 실패) UNREADABLE', () => {
  const { readConnectionList } = loadJudge();
  const r = readConnectionList(null, null);
  assert.equal(r.state, 'UNREADABLE');
  assert.equal(r.connections, null);
});

test('서버 오류 문구는 잘라서만 싣는다 — 긴 원문을 화면에 쏟지 않는다', () => {
  const { readConnectionList } = loadJudge();
  const r = readConnectionList({ ok: false, status: 503 }, { error: 'x'.repeat(5000) });
  assert.equal(r.state, 'UNREADABLE');
  assert.ok(r.reason.length < 300, `reason 길이 ${r.reason.length}`);
});

test('대조군: 정상 응답은 READY — 빈 목록도 진짜 「없음」이다', () => {
  const { readConnectionList } = loadJudge();
  const one = readConnectionList({ ok: true, status: 200 }, { connections: [CONN] });
  assert.equal(one.state, 'READY');
  assert.deepEqual(one.connections, [CONN]);
  assert.equal(one.reason, null);

  const none = readConnectionList({ ok: true, status: 200 }, { connections: [] });
  assert.equal(none.state, 'READY');
  assert.deepEqual(none.connections, []);
});

test('전제: 라우트는 DB 조회 실패 때 500 + connections: [] 를 낸다 (이 시험이 막는 모양)', () => {
  const src = stripJsComments(fs.readFileSync(path.join(ROOT, ROUTE), 'utf8'));
  assert.match(src, /connections:\s*\[\]\s*\}\s*,\s*\{\s*status:\s*500\s*\}/,
    '라우트의 실패 모양이 바뀌었다 — 이 시험의 전제를 다시 확인하세요');
});

test('★ 배선: 거래소 연결 화면은 응답을 정본 판정으로 읽는다', () => {
  const src = stripJsComments(fs.readFileSync(path.join(ROOT, PAGE), 'utf8'));
  assert.match(src, /from\s+['"]@\/lib\/ui\/connectionList['"]/,
    `${PAGE}가 ${JUDGE}를 가져오지 않는다`);
  assert.match(src, /readConnectionList\(/, `${PAGE}가 readConnectionList를 부르지 않는다`);
  // 예전 한 줄 — r.ok 를 보지 않고 목록만 집던 것
  assert.doesNotMatch(src, /setConnections\(\s*Array\.isArray\(\s*d\.connections\s*\)/,
    'r.ok 를 보지 않고 connections 만 집는 옛 읽기가 남아 있다');
});

test('★ 배선: 못 읽었을 때는 「연결된 거래소가 없습니다」·「미연결」 대신 확인 불가를 그린다', () => {
  const src = stripJsComments(fs.readFileSync(path.join(ROOT, PAGE), 'utf8'));
  // 빈 상태 문구는 목록을 **읽었고** 0개일 때만 나와야 한다
  assert.match(src, /\)\s*:\s*listErr\s*\?[\s\S]{0,800}\{listErr\}[\s\S]{0,400}지워진 것이 아니니[\s\S]{0,800}\)\s*:\s*connections\.length\s*===\s*0\s*\?[\s\S]{0,300}연결된 거래소가 없습니다/,
    '못 읽은 상태를 빈 상태보다 먼저 가르지 않는다');
  assert.match(src, /확인 불가/, '거래소 카드가 못 읽은 상태를 「미연결」로 그린다');
});
