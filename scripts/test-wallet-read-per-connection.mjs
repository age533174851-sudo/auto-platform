// 한 연결의 조회가 던져도 지갑 목록 전체가 사라지지 않는다.
//
// `walletRead.ts`의 주석은 **"하나가 실패해도 나머지는 보여준다"**고
// 약속한다. 그런데 그 아래 `Promise.all`에는 try도 catch도 없었다 —
// `readConnectionWallet`이 reject하면 이미 읽은 연결까지 함께 사라져
// 호출부(`/api/wallets/overview` · `/api/wallets/snapshot`)가 받는 것은
// "연결된 계좌가 없습니다"였다. 연결이 풀린 것과 구분되지 않는다.
//
// 여기서 재는 것은 **그 약속이 코드로 지켜지는가** 하나다.
// 거래소는 부르지 않는다(`fetch`는 던지도록 막아 둔다).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src/lib/portfolio/walletRead.ts');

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

// **거래소를 부르면 시험이 틀린 것이다.** 아래 행들은 전부 조회 단계에서
// 결론이 나므로 네트워크가 필요 없다.
globalThis.fetch = async () => { throw new Error('이 시험은 네트워크를 쓰면 안 된다'); };

const { readUserWallets } = require(SRC);

const ROWS = [
  { id: 'A', exchange_id: 'binance', label: '첫째', is_testnet: true, is_active: true },
  { id: 'B', exchange_id: 'gate', label: '둘째', is_testnet: false, is_active: true },
];

/**
 * 가짜 Supabase.
 * - 연결 목록 조회는 정상(`rows`)
 * - `throwIds`에 든 연결의 **행 조회만** 던진다
 * - 나머지 연결은 `{ data: null }` → `connection_not_found` (거래소 호출 0)
 */
const mkSb = (rows, throwIds = [], listThrows = false) => ({
  from() {
    const q = {
      select() { return q; },
      eq(col, val) { if (col === 'id') q._id = String(val); return q; },
      async maybeSingle() {
        if (throwIds.includes(q._id)) throw new Error(`supabase: ${q._id} 행 조회 실패`);
        return { data: null };
      },
      then(res, rej) {
        if (listThrows) return Promise.resolve({ data: null, error: { message: '목록 조회 실패' } }).then(res, rej);
        return Promise.resolve({ data: rows, error: null }).then(res, rej);
      },
    };
    return q;
  },
});

const byId = (r, id) => r.reads.find(x => x.connectionId === id);

test('연결 하나의 조회가 던져도 나머지 연결이 목록에 남는다', async () => {
  const r = await readUserWallets(mkSb(ROWS, ['B']), 'u1');
  assert.equal(r.ok, true, '연결 목록은 읽었으므로 ok=true');
  assert.equal(r.reads.length, 2, '던진 연결 하나 때문에 목록 전체가 사라지면 안 된다');
  assert.ok(byId(r, 'A'), '던지지 않은 연결 A 가 남아 있어야 한다');
  assert.ok(byId(r, 'B'), '던진 연결 B 도 자리를 남겨야 한다');
});

test('던진 연결은 ok:false 이고 이유가 남는다', async () => {
  const r = await readUserWallets(mkSb(ROWS, ['B']), 'u1');
  const b = byId(r, 'B');
  assert.equal(b.ok, false);
  assert.ok(b.error != null && String(b.error).length > 0, '이유를 비워 두지 않는다');
  assert.match(String(b.error), /B 행 조회 실패/, '던진 원인이 그대로 남아야 한다');
});

test('던진 연결을 0 으로 채우지 않는다', async () => {
  const r = await readUserWallets(mkSb(ROWS, ['B']), 'u1');
  const b = byId(r, 'B');
  assert.equal(b.futures, null, '선물 칸을 0 짜리 객체로 만들지 않는다');
  assert.equal(b.spot, null, '현물 칸을 0 짜리 객체로 만들지 않는다');
  const d = r.detail['B'];
  assert.ok(d, '상세 칸 자리는 있어야 한다');
  assert.deepEqual(d.spotAssets, [], '못 읽은 현물 자산은 빈 목록으로 남긴다');
  assert.equal(d.futures, null, '못 읽은 선물 상세를 0 으로 적지 않는다');
});

test('던진 연결의 행 정보(거래소·이름·환경)는 보존된다', async () => {
  const r = await readUserWallets(mkSb(ROWS, ['B']), 'u1');
  const b = byId(r, 'B');
  assert.equal(b.exchangeId, 'gate');
  assert.equal(b.label, '둘째');
  assert.equal(b.testnet, false, 'is_testnet === false 일 때만 실전이다');
});

test('is_testnet 을 모르는 행이 던지면 환경을 false 로 적지 않는다', async () => {
  const rows = [{ id: 'X', exchange_id: 'binance', label: null, is_active: true }];
  const r = await readUserWallets(mkSb(rows, ['X']), 'u1');
  assert.equal(r.reads.length, 1);
  assert.equal(byId(r, 'X').testnet, null, '모르는 환경은 null 이지 LIVE 가 아니다');
  assert.deepEqual(r.connectionIdsByEnv, { LIVE: [], TESTNET: [] },
    '환경을 모르는 연결은 어느 집합에도 넣지 않는다');
});

test('환경 요약이 「연결 없음」이 아니라 「못 읽음」으로 적힌다', async () => {
  const r = await readUserWallets(mkSb(ROWS, ['B']), 'u1');
  const live = r.envs.find(e => e.env === 'LIVE');
  assert.equal(live.connections, 1, '연결이 1개 있다는 사실이 사라지면 안 된다');
  assert.equal(live.read, 0, '그 1개를 못 읽었다');
  assert.equal(live.total.value, null, '총자산을 0 으로 적지 않는다');
  assert.equal(live.total.readiness, 'FAILED');
  assert.equal(live.total.text, '확인 불가');
});

test('모든 연결이 던져도 목록 자체는 남는다', async () => {
  const r = await readUserWallets(mkSb(ROWS, ['A', 'B']), 'u1');
  assert.equal(r.ok, true);
  assert.equal(r.reads.length, 2);
  assert.deepEqual(r.reads.map(x => x.ok), [false, false]);
  assert.deepEqual(r.connectionIdsByEnv, { LIVE: ['B'], TESTNET: ['A'] },
    '대조의 기대 집합은 읽기 성공 여부와 무관하게 활성 연결 전부다');
});

test('연결 목록 자체를 못 읽는 경우는 전과 같다 (reads 빈 목록 · 기대 집합 null)', async () => {
  const r = await readUserWallets(mkSb(ROWS, [], true), 'u1');
  assert.equal(r.ok, false, '목록을 못 읽었으면 아래 값을 사실로 쓰면 안 된다');
  assert.equal(r.connections, null);
  assert.deepEqual(r.reads, []);
  assert.equal(r.connectionIdsByEnv, null, '빈 배열로 두면 대조가 언제나 통과한다');
});

test('아무도 던지지 않으면 기존 동작 그대로다', async () => {
  const r = await readUserWallets(mkSb(ROWS, []), 'u1');
  assert.equal(r.ok, true);
  assert.equal(r.reads.length, 2);
  for (const x of r.reads) {
    assert.equal(x.ok, false, '행이 없으므로 connection_not_found');
    assert.equal(String(x.error), 'connection_not_found');
  }
});

test('소스 앵커 — readConnectionWallet 호출이 try 안에 있다', () => {
  const txt = fs.readFileSync(SRC, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  const i = txt.indexOf('connections.map(');
  const j = txt.indexOf('readConnectionWallet(sb', i);
  assert.ok(i >= 0 && j > i, '목록 매핑 안에서 연결을 읽는다');
  const between = txt.slice(i, j);
  assert.match(between, /try\s*\{/, '읽기가 try 안에 있어야 한다');
  assert.match(txt.slice(j), /catch\s*\(/, 'catch 가 따라와야 한다');
});


for (const [label, data] of [['null', null], ['undefined', undefined], ['object', {}], ['string', '[]'], ['boolean', false]]) {
  test(`unreadable connection list ${label} is not confirmed zero accounts`, async () => {
    const r = await readUserWallets(mkSb(data), 'u1');
    assert.equal(r.ok, false, 'non-array list cannot establish absence');
    assert.equal(r.error, 'connection_list_unreadable');
    assert.equal(r.connections, null);
    assert.equal(r.connectionIdsByEnv, null, 'expected ledger set remains unknown');
    assert.deepEqual(r.reads, []);
    assert.deepEqual(r.envs, [], 'do not emit factual NO_ACCOUNT environments');
    assert.deepEqual(r.detail, {});
  });
}

test('confirmed empty array still establishes no connections', async () => {
  const r = await readUserWallets(mkSb([]), 'u1');
  assert.equal(r.ok, true);
  assert.deepEqual(r.connections, []);
  assert.deepEqual(r.connectionIdsByEnv, { LIVE: [], TESTNET: [] });
  assert.ok(r.envs.every(e => e.connections === 0));
});

test('thrown connection-list read preserves unknown expectation', async () => {
  const r = await readUserWallets({ from() { throw new Error('synthetic list unavailable'); } }, 'u1');
  assert.equal(r.ok, false);
  assert.equal(r.connectionIdsByEnv, null);
  assert.match(r.error, /synthetic list unavailable/);
});

test('array together with query error is not accepted as complete', async () => {
  const sb = { from() { const q = { select() { return q; }, eq() { return q; },
    then(resolve, reject) { return Promise.resolve({ data: [], error: { message: 'synthetic list error' } }).then(resolve, reject); } }; return q; } };
  const r = await readUserWallets(sb, 'u1');
  assert.equal(r.ok, false);
  assert.equal(r.connectionIdsByEnv, null);
  assert.equal(r.error, 'synthetic list error');
});
