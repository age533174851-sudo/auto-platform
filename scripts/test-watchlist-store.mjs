// 관심종목 화면이 들고 있던 옛 목록을 통째로 다시 써서, 상세 창(★)에서
// 넣거나 뺀 종목을 되돌리던 것
//
// 재현 경로 (main 7ffae39d):
//   1. 관심종목 화면에 [AAPL, TSLA]가 있다. 화면은 처음 뜰 때 이 목록을
//      상태로 읽어 둔다(`WatchlistPage` useState 초기값).
//   2. TSLA 줄을 누르면 — 주식은 코인 증거가 없어 `detailTargetOf`가 null —
//      `AssetDetailModal`이 뜬다. ★를 눌러 TSLA를 뺀다. 모달은 저장소를
//      직접 고친다 → 저장소 [AAPL].
//   3. 창을 닫는다. 화면은 여전히 [AAPL, TSLA]를 그린다(알림이 없다).
//   4. 화면에서 NVDA를 추가한다. 화면은 **자기 상태** [AAPL, TSLA] 앞에
//      NVDA를 붙여 저장한다 → 저장소 [NVDA, AAPL, TSLA]. **뺀 TSLA가
//      되살아났다.** 거꾸로 모달에서 넣은 종목은 다음 화면 쓰기에 지워진다.
//
// 이 시험은 두 겹을 본다.
//   ① 정본(`src/lib/ui/watchlistStore.ts`)이 위 경로에서 옳게 답한다 —
//      실제 파일을 컴파일해 가짜 window 위에서 돌린다(네트워크 0).
//   ② 두 화면이 **그 정본만** 쓴다 — 저장소 키를 직접 쓰는 길이 남아
//      있으면 정본이 옳아도 고장은 그대로다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const STORE_SRC = path.join(ROOT, 'src/lib/ui/watchlistStore.ts');

/** 가짜 브라우저 — localStorage와 사건만 있다 */
function fakeWindow(initial) {
  const data = new Map();
  if (initial !== undefined) data.set('tg_watchlist_v2', JSON.stringify(initial));
  const target = new EventTarget();
  return {
    localStorage: {
      getItem: (k) => (data.has(k) ? data.get(k) : null),
      setItem: (k, v) => { data.set(k, String(v)); },
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    _raw: () => data.get('tg_watchlist_v2'),
  };
}

/** 정본을 그 가짜 window 위에서 새로 평가한다 */
function loadStore(win) {
  assert.ok(fs.existsSync(STORE_SRC), '관심종목 정본(src/lib/ui/watchlistStore.ts)이 없다');
  const js = ts.transpileModule(fs.readFileSync(STORE_SRC, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', 'window', js)(require, mod, mod.exports, win);
  return mod.exports;
}

const ids = (list) => list.map((w) => w.id ?? w.sym);

test('★ 모달에서 뺀 종목이 화면의 다음 추가로 되살아나지 않는다', () => {
  const win = fakeWindow([{ id: 'AAPL' }, { id: 'TSLA' }]);
  const s = loadStore(win);

  // 화면이 뜬다 — 지금 목록을 읽고 바뀜을 구독한다
  let pageState = s.readWatchlist();
  const stop = s.subscribeWatchlist((l) => { pageState = l; });
  assert.deepEqual(ids(pageState), ['AAPL', 'TSLA']);

  // 모달 ★ — TSLA를 뺀다
  s.removeWatch('TSLA');
  // 화면이 알림을 받아 새 목록을 그린다
  assert.deepEqual(ids(pageState), ['AAPL']);

  // 화면에서 NVDA를 추가한다
  s.addWatch({ id: 'NVDA' });
  assert.deepEqual(ids(JSON.parse(win._raw())), ['NVDA', 'AAPL'], 'TSLA가 되살아나면 안 된다');
  assert.deepEqual(ids(pageState), ['NVDA', 'AAPL']);
  stop();
});

test('★ 모달에서 넣은 종목이 화면의 다음 제거로 지워지지 않는다', () => {
  const win = fakeWindow([{ id: 'AAPL' }, { id: 'TSLA' }]);
  const s = loadStore(win);
  let pageState = s.readWatchlist();
  const stop = s.subscribeWatchlist((l) => { pageState = l; });

  s.addWatch({ id: 'XAUUSD', sym: 'XAUUSD' }, s.WATCHLIST_MAX); // 모달 ★
  s.removeWatch('AAPL');                                         // 화면 제거
  assert.deepEqual(ids(JSON.parse(win._raw())), ['XAUUSD', 'TSLA']);
  assert.deepEqual(ids(pageState), ['XAUUSD', 'TSLA']);
  stop();
});

test('같은 종목 판정은 하나다 — id가 없으면 sym, 둘 다 없으면 아무것도 아니다', () => {
  const s = loadStore(fakeWindow([{ sym: 'SPX' }]));
  assert.equal(s.watchKey({ id: 'BTC', sym: 'XBT' }), 'BTC');
  assert.equal(s.watchKey({ sym: 'SPX' }), 'SPX');
  assert.equal(s.watchKey({}), null);
  assert.equal(s.watchKey({ id: '  ' }), null);
  // 이미 있으면 두 번 넣지 않는다
  s.addWatch({ sym: 'SPX' });
  assert.equal(s.readWatchlist().length, 1);
  // 열쇠가 없는 것은 넣지도 지우지도 않는다 — 빈 열쇠끼리 같다고 하지 않는다
  s.addWatch({});
  s.removeWatch(null);
  assert.deepEqual(ids(s.readWatchlist()), ['SPX']);
});

test('상한은 준 쪽(모달)만 자른다 — 화면 추가는 예전처럼 버리지 않는다', () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ id: `S${i}` }));
  const a = loadStore(fakeWindow(full));
  a.addWatch({ id: 'NEW' });
  assert.equal(a.readWatchlist().length, 101);
  const b = loadStore(fakeWindow(full));
  b.addWatch({ id: 'NEW' }, b.WATCHLIST_MAX);
  assert.equal(b.readWatchlist().length, 100);
  assert.equal(b.readWatchlist()[0].id, 'NEW');
});

test('다른 탭의 변경(storage 사건)도 화면에 닿고, 구독을 풀면 멈춘다', () => {
  const win = fakeWindow([{ id: 'AAPL' }]);
  const s = loadStore(win);
  let calls = 0;
  const stop = s.subscribeWatchlist(() => { calls++; });
  win.localStorage.setItem('tg_watchlist_v2', JSON.stringify([]));
  const ev = new Event('storage'); ev.key = 'tg_watchlist_v2';
  win.dispatchEvent(ev);
  const other = new Event('storage'); other.key = 'some_other_key';
  win.dispatchEvent(other);
  assert.equal(calls, 1);
  stop();
  s.removeWatch('AAPL');
  assert.equal(calls, 1);
});

// ── ② 배선: 두 화면이 정본만 쓴다 ─────────────────────────────
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
for (const rel of ['src/components/pages/WatchlistPage.tsx', 'src/components/AssetDetailModal.tsx']) {
  test(`배선: ${rel}는 관심종목 키를 직접 읽고 쓰지 않는다`, () => {
    const code = strip(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    assert.ok(!code.includes('tg_watchlist_v2'), '저장소 키를 직접 쓰면 정본을 우회한다');
    assert.match(code, /from '@\/lib\/ui\/watchlistStore'/);
  });
}
test('배선: 관심종목 화면은 바뀜을 구독한다', () => {
  const code = strip(fs.readFileSync(path.join(ROOT, 'src/components/pages/WatchlistPage.tsx'), 'utf8'));
  assert.match(code, /subscribeWatchlist\(/);
});
