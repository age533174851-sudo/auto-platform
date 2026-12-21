// 마켓 스캐너 「거래량」 탭은 **표시용 문자열로 순위를 매기지 않는다.**
//
// 고치기 전 실행 측정(main 9ba32c72):
//   ① 배포된 기본 데이터 그대로 → ETH(412B) > ... > AVAX(2.8B) > **BTC(1.24T)**
//      `parseFloat('1.24T')` 가 1.24 라서 거래량이 가장 큰 종목이 맨 아래였다.
//   ② 거래량을 못 받은 줄(`/api/prices` 가 넣는 `'-'`) 이 섞이면
//      입력 A=100 B=- C=50 D=200 → 화면 A(100) > B(-) > D(200) > C(50)
//      `NaN` 비교자가 **그 줄과 무관한 종목의 순서까지** 뒤집었다.
//
// 이 시험은 화면 소스에서 정렬 블록을 **그대로 뽑아** 돌린다 — 로직을
// 베껴 적으면 소스가 바뀌어도 시험만 통과한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SCANNER = path.join(ROOT, 'src/components/pages/ScannerPage.tsx');
const HOOKS   = path.join(ROOT, 'src/lib/api/hooks.ts');
const TYPES   = path.join(ROOT, 'src/types/index.ts');

const stripComments = (t) => t
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

function filteredOf() {
  const txt = fs.readFileSync(SCANNER, 'utf8');
  const m = txt.match(/const filtered = useMemo\(\(\) => \{([\s\S]*?)\n  \}, \[src, active\]\);/);
  assert.ok(m, 'ScannerPage 의 filtered useMemo 블록을 못 찾았다 — 앵커가 깨졌다');
  // 타입 표기만 걷어낸다 (JS 로 실행하기 위해)
  const body = m[1]
    .replace(/\(x: Asset\): number \| null =>/g, '(x) =>')
    .replace(/: Asset\b/g, '').replace(/: number \| null\b/g, '');
  return new Function('src', 'active', body + '\n');
}

const row = (id, v, vNum) => ({
  id, sym: `${id}/USDT`, nameKr: id, name: id, p: 100, c: 1,
  v, t: 'coin', clr: '#111', ...(vNum === undefined ? {} : { vNum }),
});

test('거래량 순위는 vNum(숫자)으로 매긴다 — 큰 것이 위다', () => {
  const f = filteredOf();
  const out = f([row('A', '100', 1e8), row('B', '2.8B', 2.8e9), row('C', '1.24T', 1.24e12)], '거래량');
  assert.deepEqual(out.map((x) => x.id), ['C', 'B', 'A'],
    '단위가 큰 쪽이 위여야 한다 — parseFloat 로 읽으면 C 가 맨 아래로 간다');
});

test('거래량을 모르는 줄은 0으로 치지 않고 뒤로 간다', () => {
  const f = filteredOf();
  const out = f([row('U1', '-', null), row('K', '900', 900), row('U2', 'undefined'), row('L', '10', 10)], '거래량');
  assert.deepEqual(out.slice(0, 2).map((x) => x.id), ['K', 'L'], '아는 것이 먼저다');
  assert.deepEqual(out.slice(2).map((x) => x.id).sort(), ['U1', 'U2'], '모르는 것이 뒤다');
});

test('모르는 줄이 섞여도 아는 줄끼리의 순서는 깨지지 않는다 (NaN 비교자 회귀)', () => {
  const f = filteredOf();
  const out = f([row('A', '100', 100), row('B', '-', null), row('C', '50', 50), row('D', '200', 200)], '거래량');
  assert.deepEqual(out.filter((x) => x.vNum != null).map((x) => x.vNum), [200, 100, 50],
    '200 > 100 > 50 이 지켜져야 한다 — 고치기 전에는 200 이 100 아래였다');
});

test('거래량이 **진짜 0** 인 줄은 모르는 줄보다 위다 — 0 과 모름은 다른 사실이다', () => {
  const f = filteredOf();
  // 모르는 줄을 앞에 두고 넣는다. 제대로면 뒤로 가고, `null` 을 0 으로
  // 접는 구현에서는 0 인 줄과 비겨서 **입력 순서 그대로 앞에 남는다.**
  const out = f([row('UNK', '-', null), row('ZERO', '0', 0)], '거래량');
  assert.deepEqual(out.map((x) => x.id), ['ZERO', 'UNK'],
    '거래량 0 은 확인된 사실이고, 모르는 것은 그보다 뒤다');
});

test('vNum 이 NaN 이면 모르는 것으로 본다 (유한성 가드)', () => {
  const f = filteredOf();
  const out = f([row('NAN', '-', NaN), row('K', '5', 5)], '거래량');
  assert.deepEqual(out.map((x) => x.id), ['K', 'NAN'],
    'NaN 을 아는 값으로 두면 비교자가 다시 NaN 을 돌려준다');
});

test('비교자는 어떤 입력에도 NaN 을 돌려주지 않는다', () => {
  const txt = stripComments(fs.readFileSync(SCANNER, 'utf8'));
  assert.ok(!/parseFloat\(String\([ab]\.v\)\)/.test(txt),
    '표시용 문자열 v 를 parseFloat 로 읽는 자리가 남아 있다');
  const f = filteredOf();
  // 전부 모르는 경우에도 던지지 않고 목록을 돌려준다
  const out = f([row('X', '-'), row('Y', '-')], '거래량');
  assert.equal(out.length, 2);
});

test('숫자 거래량이 화면까지 배선돼 있다 — hooks 가 vNum 을 채운다', () => {
  const h = stripComments(fs.readFileSync(HOOKS, 'utf8'));
  assert.ok(/vNum:\s*positionAmountOrNull\(match\.volume\)/.test(h),
    'hooks 가 vNum 을 정본으로 채우지 않는다');
  assert.ok(/from '@\/lib\/engine\/closeEvidence'/.test(h), '정본 import 가 없다');
  const t = stripComments(fs.readFileSync(TYPES, 'utf8'));
  assert.ok(/vNum\?:\s*number \| null/.test(t), 'Asset 에 vNum 칸이 없다');
});

test('다른 탭은 건드리지 않았다', () => {
  const f = filteredOf();
  const rows = [row('A', '1', 1), row('B', '1', 1), row('C', '1', 1)];
  rows[0].c = -5; rows[1].c = 3; rows[2].c = 1;
  assert.deepEqual(f(rows, '급등').map((x) => x.c), [3, 1, -5]);
  assert.deepEqual(f(rows, '급락').map((x) => x.c), [-5, 1, 3]);
});
