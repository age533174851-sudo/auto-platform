// 오늘치 주문 이력이 상한에서 잘리면 "다 봤다"로 치지 않는다.
//
// `.limit()`은 가장 최근 줄부터 준다. 상한을 넘으면 오래된 줄이 조용히
// 빠지고, 하루 진입 횟수가 덜 세어지고, 그 창 밖으로 밀려난 종목은
// "오늘 진입한 적 없음"이 되어 쿨다운이 통째로 사라진다.
//
// 이 파일은 조회 실패·목록 아님·줄별 판독 실패를 전부 `known:false`나
// `unreadableRows`로 돌려주는데 **잘림만** 빠져 있었다.
//
// 앵커가 아니라 `collectTradingHistory`를 **실제로 돌려서** 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const ts = require_('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cache = new Map();
function load(rel) {
  if (cache.has(rel)) return cache.get(rel);
  const abs = path.join(ROOT, rel);
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  cache.set(rel, mod.exports);
  const req = (id) => {
    let p = null;
    if (id.startsWith('@/')) p = path.join(ROOT, 'src', id.slice(2)) + '.ts';
    else if (id.startsWith('.')) p = path.resolve(path.dirname(abs), id) + '.ts';
    if (p && fs.existsSync(p)) return load(path.relative(ROOT, p));
    return {};
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(
    req, mod, mod.exports, abs, path.dirname(abs),
  );
  cache.set(rel, mod.exports);
  return mod.exports;
}

const hist = load('src/lib/risk/tradingHistory.ts');
const conv = load('src/lib/risk/conviction.ts');
const CAP = hist.TRADING_HISTORY_ROW_CAP;

const NOW = Date.parse('2026-12-17T12:00:00Z');

/** 거래소 장부를 흉내 낸다. 질의가 요청한 limit 을 그대로 지킨다. */
function fakeSb(allRows, { error = null, notArray = false, serverCap = Infinity, count = allRows.length, omitCount = false } = {}) {
  const seen = { limit: null, eqs: [], table: null };
  const builder = {
    select: (_columns, options) => { seen.selectOptions = options; return builder; },
    eq: (k, v) => { seen.eqs.push([k, v]); return builder; },
    gte: () => builder,
    order: () => builder,
    limit: (n) => { seen.limit = n; return builder; },
    then: (res) => {
      if (error) return res({ data: null, error });
      if (notArray) return res({ data: { not: 'an array' }, error: null });
      return res({ data: allRows.slice(0, Math.min(seen.limit ?? allRows.length, serverCap)), error: null, ...(omitCount ? {} : { count }) });
    },
  };
  return { sb: { from: (t) => { seen.table = t; return builder; } }, seen };
}

/** 오늘 진입 n 건 (가장 최근부터 1초 간격). */
function todayEntries(n, symbol = 'ETHUSDT') {
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({ symbol, side: 'BUY', reduce_only: false, status: 'ACKED',
      created_at: new Date(NOW - (i + 1) * 1000).toISOString() });
  }
  return rows;
}

const ARGS = { userId: 'u1', connectionId: 'c1', symbol: 'ETHUSDT', nowMs: NOW };

// ── 잘림 감지 ───────────────────────────────────────────────────────────
test('상한보다 한 줄 더 요청한다 — 그래야 잘렸는지 알 수 있다', async () => {
  const { sb, seen } = fakeSb(todayEntries(10));
  await hist.collectTradingHistory(sb, ARGS);
  assert.equal(seen.limit, CAP + 1, `${CAP}+1 줄을 요청해야 한다 (지금 ${seen.limit})`);
  assert.deepEqual(seen.selectOptions, { count: 'exact' });
});

test('서버 상한500이 요청501보다 작아도 잘린501번째 줄을 감지한다', async () => {
  const { sb } = fakeSb(todayEntries(CAP + 1), { serverCap: CAP });
  const r = await hist.collectTradingHistory(sb, ARGS);
  assert.equal(r.known, false);
  assert.equal(r.history.entriesToday, 0);
  assert.match(r.reason, /건수|다 읽/);
});

test('서버 상한과 정확한 전체 건수가500이면 기존 판독을 유지한다', async () => {
  const { sb } = fakeSb(todayEntries(CAP), { serverCap: CAP });
  const r = await hist.collectTradingHistory(sb, ARGS);
  assert.equal(r.known, true);
  assert.equal(r.history.entriesToday, CAP);
});

for (const count of [null, NaN, Infinity, -1, 1.5, '3']) {
  test(`정확한 전체 건수를 읽지 못하면 알려진 이력으로 확정하지 않는다: ${String(count)}`, async () => {
    const { sb } = fakeSb(todayEntries(3), { count });
    const r = await hist.collectTradingHistory(sb, ARGS);
    assert.equal(r.known, false);
    assert.equal(r.history.entriesToday, 0);
  });
}

for (const count of [2, 4]) {
  test(`전체 건수${count}와 수신3줄이 다르면 완전한 목록이 아니다`, async () => {
    const { sb } = fakeSb(todayEntries(3), { count });
    const r = await hist.collectTradingHistory(sb, ARGS);
    assert.equal(r.known, false);
  });
}

test('전체 건수 칸이 아예 없으면 완전한 이력으로 확정하지 않는다', async () => {
  const { sb } = fakeSb(todayEntries(3), { omitCount: true });
  assert.equal((await hist.collectTradingHistory(sb, ARGS)).known, false);
});

test(`정확히 ${CAP}건이면 다 읽은 것이다`, async () => {
  const { sb } = fakeSb(todayEntries(CAP));
  const r = await hist.collectTradingHistory(sb, ARGS);
  assert.equal(r.known, true);
  assert.equal(r.history.entriesToday, CAP);
});

test(`${CAP}건을 넘으면 통과시키지 않는다`, async () => {
  const { sb } = fakeSb(todayEntries(CAP + 1));
  const r = await hist.collectTradingHistory(sb, ARGS);
  assert.equal(r.known, false, '잘린 목록을 known:true 로 주면 안 된다');
  assert.match(r.reason, new RegExp(String(CAP)), '사유에 상한을 적어야 한다');
  assert.equal(r.history.entriesToday, 0, '세지 않은 값은 비워 둔다');
  assert.equal(r.history.lastEntryOnSymbolMs, null);
});

test('훨씬 많아도 같다 (상한 + 100)', async () => {
  const { sb } = fakeSb(todayEntries(CAP + 100));
  const r = await hist.collectTradingHistory(sb, ARGS);
  assert.equal(r.known, false);
});

// ── 기존 보장은 그대로다 ────────────────────────────────────────────────
test('조회 오류는 여전히 known:false 다', async () => {
  const { sb } = fakeSb([], { error: { message: '연결 끊김' } });
  const r = await hist.collectTradingHistory(sb, ARGS);
  assert.equal(r.known, false);
  assert.match(r.reason, /읽지 못했습니다/);
});

test('목록이 아닌 응답은 여전히 known:false 다', async () => {
  const { sb } = fakeSb([], { notArray: true });
  const r = await hist.collectTradingHistory(sb, ARGS);
  assert.equal(r.known, false);
  assert.match(r.reason, /진입 0회로 판단하지 않습니다/);
});

test('사용자를 모르면 known:false 다', async () => {
  const { sb } = fakeSb(todayEntries(3));
  const r = await hist.collectTradingHistory(sb, { ...ARGS, userId: '' });
  assert.equal(r.known, false);
});

test('계좌를 가린다 — connection_id 로 거른다 (바뀌지 않은 동작)', async () => {
  const { sb, seen } = fakeSb(todayEntries(3));
  await hist.collectTradingHistory(sb, ARGS);
  assert.ok(seen.eqs.some(([k, v]) => k === 'connection_id' && v === 'c1'),
    '테스트넷 주문이 실전 상한을 깎으면 안 된다');
});

test('빈 하루는 known:true · 진입 0회다', async () => {
  const { sb } = fakeSb([]);
  const r = await hist.collectTradingHistory(sb, ARGS);
  assert.equal(r.known, true);
  assert.equal(r.history.entriesToday, 0);
});

// ── 왜 중요한가 — 잘린 목록이 관문을 연다 ───────────────────────────────
test('잘린 목록은 하루 진입 상한을 연다 (판정까지 돌려서 확인)', () => {
  const rows = todayEntries(CAP + 1);
  const policy = { maxEntriesPerDay: CAP + 1, sameSymbolCooldownMin: null,
                   afterLossCooldownMin: null, maxConsecutiveLosses: null };
  const cut = conv.overtradingGate(policy,
    hist.historyFromOrders(rows.slice(0, CAP), { nowMs: NOW, symbol: 'ETHUSDT' }));
  const all = conv.overtradingGate(policy,
    hist.historyFromOrders(rows, { nowMs: NOW, symbol: 'ETHUSDT' }));
  assert.equal(cut.allowed, true, '잘린 쪽은 통과시킨다 — 이것이 결함이다');
  assert.equal(all.allowed, false);
  assert.equal(all.blocked, 'DAILY_CAP');
});

test('잘린 목록은 종목 쿨다운을 통째로 없앤다 (판정까지 돌려서 확인)', () => {
  const rows = [
    { symbol: 'BTCUSDT', side: 'BUY', reduce_only: false, status: 'ACKED',
      created_at: new Date(NOW - 30 * 60_000).toISOString() },
    ...todayEntries(CAP),
  ].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const policy = { maxEntriesPerDay: null, sameSymbolCooldownMin: 60,
                   afterLossCooldownMin: null, maxConsecutiveLosses: null };
  const cutH = hist.historyFromOrders(rows.slice(0, CAP), { nowMs: NOW, symbol: 'BTCUSDT' });
  const allH = hist.historyFromOrders(rows, { nowMs: NOW, symbol: 'BTCUSDT' });
  assert.equal(cutH.lastEntryOnSymbolMs, null, '잘린 쪽은 오늘 BTCUSDT 진입을 못 본다');
  assert.notEqual(allH.lastEntryOnSymbolMs, null);
  assert.equal(conv.overtradingGate(policy, cutH).allowed, true);
  assert.equal(conv.overtradingGate(policy, allH).blocked, 'SYMBOL_COOLDOWN');
});

// ── 소스 앵커 (주석은 빼고 본다) ────────────────────────────────────────
test('상한은 한 곳에서만 선언되고 조회가 그것을 쓴다', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/risk/tradingHistory.ts'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.equal((code.match(/export const TRADING_HISTORY_ROW_CAP/g) || []).length, 1);
  assert.ok(/\.limit\(TRADING_HISTORY_ROW_CAP \+ 1\)/.test(code), '상한+1 로 조회해야 한다');
  assert.ok(!/\.limit\(500\)/.test(code), '날 숫자 상한이 남아 있으면 안 된다');
});
