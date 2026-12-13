// scripts/test-watchlist-search-db.mjs
//
// 관심종목 검색 목록(`WL_DB`)의 종목 id는 **한 번씩만** 있어야 한다.
//
// 무엇이 실제로 일어났나
// ──────────────────────
// `WL_DB`에 MSTR 줄이 두 번 들어 있었다. 「MSTR」·「마이크로」로 검색하면
// 같은 종목이 두 줄 뜨고, 두 줄이 같은 React key(`a.id`)를 써서 목록
// 재조정이 어긋난다(중복 key 경고 · 한 줄만 갱신). `searchWL`은 이 표를
// 그대로 걸러 내므로 표에 있는 중복이 화면으로 그대로 나간다.
//
// 이 시험은 화면 파일에서 표를 읽어 id 중복을 센다 — 표를 복제하지 않는다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const FILE = 'src/components/pages/WatchlistPage.tsx';

function wlDbIds(src) {
  const start = src.indexOf('const WL_DB = [');
  assert.ok(start >= 0, `${FILE}에서 WL_DB를 찾지 못했습니다 — 검사할 것이 없는 것이 아니라 못 본 것입니다`);
  const end = src.indexOf('];', start);
  assert.ok(end > start, 'WL_DB의 끝을 찾지 못했습니다');
  const body = src.slice(start, end);
  return [...body.matchAll(/\{\s*id:\s*'([^']+)'/g)].map((m) => m[1]);
}

test('WL_DB: 종목 id가 중복되지 않는다 (검색 결과 중복 줄 · 중복 React key)', () => {
  const ids = wlDbIds(readFileSync(FILE, 'utf8'));
  assert.ok(ids.length >= 20, `WL_DB 종목을 ${ids.length}개만 읽었습니다 — 표 모양이 바뀌었으면 이 시험도 고쳐야 합니다`);
  const seen = new Set();
  const dups = [];
  for (const id of ids) { if (seen.has(id)) dups.push(id); seen.add(id); }
  assert.deepEqual(dups, [], `중복 id: ${dups.join(', ')}`);
});

test('자기점검: 중복이 있는 표를 실제로 잡는다', () => {
  const fake = "const WL_DB = [\n {id:'A', x:1},\n {id:'B'},\n {id:'A'},\n ];";
  const ids = wlDbIds(fake);
  assert.deepEqual(ids, ['A', 'B', 'A']);
});
