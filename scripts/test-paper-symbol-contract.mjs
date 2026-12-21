#!/usr/bin/env node
// 모의 봇 종목 — **코드와 표가 같은 말을 하는지** 대조한다.
// 파일 두 개를 읽을 뿐 네트워크·DB·자격증명이 없다.
// 사용: node --test scripts/test-paper-symbol-contract.mjs
//
// 왜 이 대조가 필요한가 — 실제로 갈라져 있었다
// ────────────────────────────────────────────
// 실제 PostgreSQL 16 에서 `099` 의 CHECK 를 그대로 만든 표에 넣어 본 결과:
//
//     BTCUSDT  ○ 들어감
//     ETHUSDT  ○ 들어감
//     SOLUSDT  ✗ ERROR: new row for relation "paper_automation_settings"
//                violates check constraint "paper_automation_settings_symbol_check"
//
// 화면 드롭다운과 앱 검증은 SOL 을 받는데 표가 거절했다. 사용자는 409
// "기본 모의 계좌를 먼저 시작하세요" 를 본다 — 계좌 문제가 아닌데.
//
// `src/lib/engine/paperSymbols.test.ts` 는 이 대조를 못 한다. 그 하네스는
// `src` 만 임시 폴더로 복사하므로 `supabase/migrations` 가 보이지 않는다.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const MIG_DIR = join(process.cwd(), 'supabase', 'migrations');
const CODE = join(process.cwd(), 'src', 'lib', 'engine', 'paperSymbols.ts');

/** 주석 줄을 뺀다 — 설명문 안의 SQL 예시를 실제 문장으로 읽지 않는다 */
const stripComments = (sql) =>
  sql.split('\n').filter(l => !l.trim().startsWith('--')).join('\n');

/** 마이그레이션 전부를 **순서대로** 읽어 지금 표에 걸린 CHECK 를 재현한다 */
function effectiveSymbolChecks() {
  const files = readdirSync(MIG_DIR).filter(f => f.endsWith('.sql')).sort();
  assert.ok(files.length > 50, `마이그레이션을 거의 못 읽었다: ${files.length}개`);
  let shape = null;
  let valueList = null;
  let sawTable = false;
  for (const f of files) {
    const code = stripComments(readFileSync(join(MIG_DIR, f), 'utf8'));
    if (!/paper_automation_settings/i.test(code)) continue;
    sawTable = true;
    const inList = code.match(/symbol\s+text[^,]*?CHECK\s*\(\s*symbol\s+IN\s*\(([^)]*)\)/i);
    if (inList) valueList = inList[1].trim();
    if (/DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+paper_automation_settings_symbol_check/i.test(code)) {
      valueList = null;
    }
    const m = code.match(
      /ADD\s+CONSTRAINT\s+paper_automation_settings_symbol_shape\s+CHECK\s*\(\s*symbol\s*~\s*'([^']+)'/i);
    if (m) shape = m[1];
  }
  assert.ok(sawTable, 'paper_automation_settings 를 만드는 마이그레이션을 못 찾았다');
  return { shape, valueList };
}

/** 코드 쪽 정규식 리터럴 */
function codeShape() {
  const src = readFileSync(CODE, 'utf8');
  const m = src.match(/export const PAPER_BOT_SYMBOL_SHAPE\s*=\s*\/(.+?)\/\s*;/);
  assert.ok(m, 'paperSymbols.ts 에서 PAPER_BOT_SYMBOL_SHAPE 를 못 찾았다');
  return m[1];
}

/** 코드 쪽 허용 종목 */
function codeSymbols() {
  const src = readFileSync(CODE, 'utf8');
  const m = src.match(/export const PAPER_BOT_SYMBOLS\s*=\s*\[([^\]]*)\]/);
  assert.ok(m, 'paperSymbols.ts 에서 PAPER_BOT_SYMBOLS 를 못 찾았다');
  const list = m[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  assert.ok(list.length > 0, '허용 종목이 비어 있다');
  return list;
}

test('★ 표가 값 목록을 박아 두지 않는다 (종목 추가에 마이그레이션이 필요 없다)', () => {
  const { valueList } = effectiveSymbolChecks();
  assert.equal(valueList, null,
    `표가 아직 값 목록을 박아 두고 있다: ${valueList}`
    + ' — 코드에 종목을 더해도 DB 가 거절한다 (SOLUSDT 에서 실제로 그랬다)');
});

test('★ 표의 모양 검사와 코드의 모양 검사가 글자 그대로 같다', () => {
  const { shape } = effectiveSymbolChecks();
  assert.ok(shape, '표에 모양 검사가 없다 — 쓰레기가 들어갈 수 있다');
  // 두 곳에 적는 대신 **대조한다.** 한쪽만 고치면 여기서 빨개진다.
  assert.equal(shape, codeShape());
});

test('★ 코드가 허용하는 종목이 전부 표의 모양 검사를 통과한다', () => {
  const { shape } = effectiveSymbolChecks();
  const re = new RegExp(shape);
  for (const s of codeSymbols()) {
    assert.ok(re.test(s), `${s} 는 코드가 허용하는데 표가 거절한다 — 같은 고장이 반대 방향으로 재현된다`);
  }
});

test('★ 모양 검사는 쓰레기를 여전히 막는다 (대조군)', () => {
  // PostgreSQL 에서 직접 확인한 것과 같은 입력들.
  const { shape } = effectiveSymbolChecks();
  // **모양 검사가 아예 없을 때 통과해 버리면 안 된다.** 기준 SHA 에서
  // 재 보니 `shape` 가 null 이라 `new RegExp(null)` 이 `/null/` 이 되고,
  // 그 정규식이 아래 쓰레기를 전부 거절해서 **틀린 이유로 초록**이었다.
  assert.ok(shape, '표에 모양 검사가 없다 — 이 대조군은 그때 아무것도 지키지 못한다');
  const re = new RegExp(shape);
  for (const bad of ['sol usdt', '', '   ', 'btcusdt', 'SOL-USDT', 'A', 'X'.repeat(21)]) {
    assert.ok(!re.test(bad), `'${bad}' 가 통과했다 — 막는 것을 너무 넓게 풀었다`);
  }
});

test('마이그레이션은 되돌릴 수 있게 DROP 을 IF EXISTS 로 쓴다', () => {
  const files = readdirSync(MIG_DIR).filter(f => f.includes('paper_bot_symbol_list_in_code'));
  assert.equal(files.length, 1, `마이그레이션 파일이 ${files.length}개다`);
  const sql = stripComments(readFileSync(join(MIG_DIR, files[0]), 'utf8'));
  const drops = sql.match(/DROP\s+CONSTRAINT[^;]*/gi) ?? [];
  assert.ok(drops.length >= 1, 'DROP CONSTRAINT 가 없다');
  for (const d of drops) {
    assert.match(d, /IF\s+EXISTS/i, `IF EXISTS 없이 지운다 — 이미 없는 계정에서 실패한다: ${d}`);
  }
  // 표를 지우거나 비우지 않는다.
  assert.doesNotMatch(sql, /DROP\s+TABLE|TRUNCATE|DELETE\s+FROM/i, '파괴적 문장이 섞였다');
});
