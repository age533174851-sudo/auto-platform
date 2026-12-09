// scripts/test-paper-account-sql-scope.mjs
//
// **SQL 계약을 주석으로도, 흩어진 조각으로도 만족시킬 수 없다.**
//
// `scripts/check-paper-account-identity.mjs`가 보는 것은 "계좌가 여럿이 되어도
// 기존 경로가 기본 계좌로 가는가"다. 그 안에 DB가 **코드의 실수와 무관하게**
// 막아 주는 것이 하나 있다 — 사용자당 기본 계좌는 최대 하나라는 부분 유니크
// 인덱스다. 검사기 자신이 이렇게 적어 두었다:
//
//   코드가 실수해도 두 개가 될 수 없어야 한다 — 부분 유니크 인덱스가
//   그것만 DB에서 막는다.
//
// 그 판정이 마이그레이션 **원문 글자**를 `[\s\S]*?` 정규식에 넣고 있었다.
// 그래서 두 가지가 통과했다:
//
//   ① 그 문장을 **지우고** 같은 글을 `--` 주석으로 적어 두면 통과
//   ② 그 정규식의 네 조각을 **서로 무관한 네 문장**에서 하나씩 집어 와도 통과
//
// 둘 다 DB에 인덱스가 **없는** 상태다.
//
// 이 시험은 **실제 검사기를 하위 프로세스로 돌리고** 종료 코드를 본다.
// 저장소 트리는 건드리지 않는다 — 검사기가 읽는 파일만 임시 디렉터리에
// 복사해 거기서 변이시킨다. 변이가 정말로 적용됐는지 매번 확인한다.
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 글롭에 자동으로 걸린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  someStatement, someCommandStatement, statementCommand,
  maskSqlStrings, sqlStatements, stripSqlComments, selfTest,
} from './lib/sql-scope.mjs';

const REPO = join(dirname(new URL(import.meta.url).pathname), '..');
const CHECKER = 'scripts/check-paper-account-identity.mjs';
const SUPPORT = ['scripts/lib/sql-scope.mjs'];
const MIG = 'supabase/migrations/081_paper_account_identity.sql';
const IDX = 'paper_accounts_one_default_per_user';

/**
 * 검사기가 읽는 파일 **전부**. 추측하지 않고 검사기의 경로 리터럴을 그대로
 * 옮겨 적었다 — 하나만 빠져도 "없습니다"로 실패해 대조군이 깨지고, 그러면
 * 아래 rc=1 들은 구멍의 증거가 아니라 그냥 깨진 샌드박스가 된다.
 * (처음에 디렉터리 셋만 추측해서 복사했고, 실제로 그렇게 깨졌다.)
 */
const SOURCES = [
  MIG,
  'supabase/migrations/082_paper_rpc_account_id.sql',
  'src/app/api/paper/account/route.ts',
  'src/app/api/paper/order/route.ts',
  'src/app/api/paper/run/route.ts',
  'src/app/api/portfolio/allocation/route.ts',
  'src/lib/engine/paperCapacity.ts',
  'src/lib/engine/paperStore.ts',
  'src/lib/portfolio/paperAccount.ts',
  'src/lib/portfolio/paperRead.ts',
  'src/lib/risk/lossStreakCheck.ts',
];

function sandbox(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'pai-scope-'));
  try {
    for (const rel of [CHECKER, ...SUPPORT, ...SOURCES]) {
      mkdirSync(join(dir, dirname(rel)), { recursive: true });
      copyFileSync(join(REPO, rel), join(dir, rel));
    }
    const edit = (fn) => {
      const p = join(dir, MIG);
      const before = readFileSync(p, 'utf8');
      const after = fn(before);
      assert.notEqual(after, before, '변이가 적용되지 않았다 — 측정이 무의미하다');
      writeFileSync(p, after);
    };
    if (mutate) mutate(edit);
    const r = spawnSync(process.execPath, [CHECKER], { cwd: dir, encoding: 'utf8' });
    return { rc: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 부분 유니크 인덱스 문장을 **정말로** 지운다 */
function dropIndex(s) {
  const lines = s.split('\n');
  const i = lines.findIndex((l) => l.includes(IDX));
  assert.ok(i >= 0, '부분 유니크 인덱스를 찾지 못했다');
  let j = i;
  while (j < lines.length && !lines[j].includes(';')) j += 1;
  lines.splice(i, j - i + 1);
  const out = lines.join('\n');
  assert.ok(!out.includes(IDX), '인덱스가 남아 있다 — 변이가 무효다');
  return out;
}

// ── 판단 모듈 자체 ──
test('sql-scope 자기 점검이 전부 통과한다', () => {
  const st = selfTest();
  assert.equal(st.pass, st.total, `자기 점검 실패: ${st.bad.join(' / ')}`);
});

test('plpgsql 본문의 세미콜론은 문장 경계가 아니다', () => {
  const sql = 'CREATE FUNCTION f() RETURNS void AS $$ BEGIN a; b; c; END $$ LANGUAGE plpgsql;';
  assert.equal(sqlStatements(sql).length, 1, '함수 하나가 여러 조각으로 쪼개졌다');
});

test('문자열 안의 -- 는 주석이 아니다', () => {
  assert.match(stripSqlComments("SELECT 'a -- b';"), /'a -- b'/);
});

test('조각이 문장을 넘나들면 맞지 않는다', () => {
  const scattered = 'CREATE UNIQUE INDEX a ON t (c);\nCREATE INDEX b ON paper_accounts (user_id);\n'
    + 'UPDATE t SET x = 1 WHERE is_default;';
  assert.equal(
    someStatement(scattered, /CREATE UNIQUE INDEX[\s\S]*?paper_accounts[\s\S]*?\(user_id\)[\s\S]*?WHERE is_default/i),
    false, '네 조각을 여러 문장에서 집어 왔다');
});

// ── 대조군 ──
test('대조군 ① — 손대지 않은 원본은 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(null);
  assert.equal(rc, 0, `원본이 통과하지 않는다 — 이 시험의 모든 판정이 무의미해진다:\n${out.slice(0, 1200)}`);
});

test('대조군 ② — 부분 유니크 인덱스를 실제로 지우면 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit(dropIndex));
  assert.equal(rc, 1, '인덱스를 지웠는데 통과한다');
  assert.match(out, /기본 계좌가 둘이 되는 것을 DB가 막지 않습니다/);
});

// ── 구멍 ①: 주석이 계약을 대신한다 ──
test('SQL 주석은 계약이 아니다 — 지우고 주석으로 적어도 잡는다', () => {
  const { rc, out } = sandbox((edit) => edit((s) => `${dropIndex(s)}
-- CREATE UNIQUE INDEX IF NOT EXISTS ${IDX}
--   ON public.paper_accounts (user_id) WHERE is_default;
`));
  assert.equal(rc, 1,
    '주석이 부분 유니크 인덱스를 대신했다 — 기본 계좌가 둘이 되는 것을 DB가 막지 못하는데 CI가 초록이다');
  assert.match(out, /기본 계좌가 둘이 되는 것을 DB가 막지 않습니다/);
});

test('블록 주석도 계약이 아니다', () => {
  const { rc } = sandbox((edit) => edit((s) => `${dropIndex(s)}
/* CREATE UNIQUE INDEX IF NOT EXISTS ${IDX}
     ON public.paper_accounts (user_id) WHERE is_default; */
`));
  assert.equal(rc, 1, '블록 주석이 계약을 대신했다');
});

// ── 구멍 ②: 조각이 문장을 넘나든다 ──
test('조각을 무관한 문장들에 흩어 놓아도 잡는다', () => {
  const { rc, out } = sandbox((edit) => edit((s) => `${dropIndex(s)}
CREATE UNIQUE INDEX IF NOT EXISTS unrelated_idx ON public.other_tbl (col);
CREATE TABLE IF NOT EXISTS paper_accounts_notes (note TEXT);
CREATE INDEX IF NOT EXISTS some_idx ON public.paper_accounts (user_id);
UPDATE public.paper_accounts SET is_default = TRUE WHERE is_default IS NULL;
`));
  assert.equal(rc, 1,
    '네 문장에서 조각을 집어 와 통과했다 — 어느 문장도 그 인덱스를 만들지 않는다');
  assert.match(out, /기본 계좌가 둘이 되는 것을 DB가 막지 않습니다/);
});

// ── 구멍 ③: 문자열에 적어 둔 계약은 계약이 아니다 ──
//
// 검토에서 들어온 반례다. 주석을 벗기고 문장으로 쪼개도, 문장 **안의 문자열**에
// 계약을 적어 두면 정규식이 그것을 맞췄다. 그 SELECT 는 인덱스를 **만들지
// 않는다.** 세 대조를 그대로 박아 둔다.
const QUOTED_DDL = "SELECT 'CREATE UNIQUE INDEX IF NOT EXISTS "
  + IDX + " ON public.paper_accounts (user_id) WHERE is_default';";

test('반례 대조 ① — 원문 그대로는 통과한다 (rc=0)', () => {
  const { rc } = sandbox(null);
  assert.equal(rc, 0);
});

test('반례 대조 ② — 인덱스 문장을 지우면 잡는다 (rc=1)', () => {
  const { rc } = sandbox((edit) => edit(dropIndex));
  assert.equal(rc, 1);
});

test('반례 대조 ③ — 지운 뒤 SELECT 문자열만 더해도 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit((s) => {
    const gone = dropIndex(s);
    const withQuoted = `${gone}\n${QUOTED_DDL}\n`;
    // 줄 시작의 **실제** CREATE UNIQUE INDEX 문장이 0개임을 확인한다
    const real = withQuoted.split('\n').filter((l) => /^CREATE UNIQUE INDEX/i.test(l)).length;
    assert.equal(real, 0, '실제 인덱스 문장이 남아 있다 — 반례가 성립하지 않는다');
    return withQuoted;
  }));
  assert.equal(rc, 1,
    '문자열에 적어 둔 DDL이 계약을 대신했다 — 인덱스가 없는데 CI가 초록이다');
  assert.match(out, /기본 계좌가 둘이 되는 것을 DB가 막지 않습니다/);
});

// ── 구멍 ④: 달러 인용 문자열에 적어 둔 계약 ──
//
// 같은 검토의 **후속** 반례다. 홑따옴표는 `maskSqlStrings()` 가 가렸지만
// 달러 인용은 **일부러 코드로 남긴다** — plpgsql 본문에 진짜 DDL 이 들어
// 있어서(`081` 의 FK 가 `DO $$ … ALTER TABLE … $$` 모양이다) 일괄로 가리면
// 그 계약이 조용히 통과한다. 그래서 문자열 가리기로는 아래 한 줄을 막지
// 못한다. 막는 것은 **문장의 명령**이다 — `SELECT` 는 인덱스를 만들지 않는다.
const DOLLAR_DDL = 'SELECT $fixture$CREATE UNIQUE INDEX IF NOT EXISTS '
  + IDX + ' ON public.paper_accounts (user_id) WHERE is_default$fixture$;';

test('반례 대조 ④ — 지운 뒤 달러 인용 SELECT 를 더해도 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox((edit) => edit((s) => {
    const gone = dropIndex(s);
    const withDollar = `${gone}\n${DOLLAR_DDL}\n`;
    const real = withDollar.split('\n').filter((l) => /^CREATE UNIQUE INDEX/i.test(l)).length;
    assert.equal(real, 0, '실제 인덱스 문장이 남아 있다 — 반례가 성립하지 않는다');
    return withDollar;
  }));
  assert.equal(rc, 1,
    '달러 인용 문자열에 적어 둔 DDL이 계약을 대신했다 — 인덱스가 없는데 CI가 초록이다');
  assert.match(out, /기본 계좌가 둘이 되는 것을 DB가 막지 않습니다/);
});

test('대조 — 그 한 줄을 막는 것은 명령 관문뿐이다 (문자열 가리기로는 못 막는다)', () => {
  const re = new RegExp(`CREATE UNIQUE INDEX[\\s\\S]*?paper_accounts[\\s\\S]*?\\(user_id\\)[\\s\\S]*?WHERE is_default`, 'i');
  // 명령을 `SELECT` 로 허용하면 맞는다 → 가리기가 막은 것이 아니다
  assert.equal(someCommandStatement(DOLLAR_DDL, ['SELECT'], re), true,
    '달러 인용 본문이 가려졌다 — plpgsql 계약이 조용히 통과하게 된다');
  // 검사기가 쓰는 명령 집합에서는 맞지 않는다 → 이 관문이 유일한 관문이다
  assert.equal(someCommandStatement(DOLLAR_DDL, ['CREATE', 'DO'], re), false);
});

test('명령 키워드를 실제로 읽는다 — 못 읽으면 통과로 적지 않는다', () => {
  assert.equal(statementCommand('CREATE UNIQUE INDEX i ON t (c);'), 'CREATE');
  assert.equal(statementCommand('-- CREATE\nDO $$ BEGIN END $$;'), 'DO', '주석을 명령으로 읽었다');
  assert.equal(statementCommand('  \n  update t set c = 1;'), 'UPDATE');
  assert.equal(statementCommand('(SELECT 1);'), '', '머리를 못 읽으면 빈 문자열이어야 한다');
  // 빈 문자열은 어떤 명령 목록에도 들지 않는다 → 요구 계약은 빨개진다
  assert.equal(someCommandStatement('(SELECT 1);', ['SELECT'], /SELECT 1/), false);
});

// ── 가리는 것과 남기는 것 ──
test('문자열 내용만 가린다 — 길이와 개행은 보존한다', () => {
  const sql = "SELECT 'abc', x;";
  const m = maskSqlStrings(sql);
  assert.equal(m.length, sql.length, '길이가 바뀌면 오프셋으로 자리를 짚을 수 없다');
  assert.doesNotMatch(m, /abc/);
  assert.match(m, /SELECT '.*', x;/);
  assert.equal(maskSqlStrings("SELECT 'a\nb';").split('\n').length, 2, '개행이 사라졌다');
});

test('달러 인용 본문은 가리지 않는다 — plpgsql 은 코드다', () => {
  const sql = 'CREATE FUNCTION f() RETURNS void AS $$ BEGIN IF is_default THEN ELSE p_paper_account_id; END IF; END $$ LANGUAGE plpgsql;';
  assert.equal(someCommandStatement(sql, ['CREATE'], /is_default[\s\S]*?ELSE[\s\S]*?p_paper_account_id/i), true,
    '달러 인용 본문을 가려서 plpgsql 규칙이 조용히 통과하게 됐다');
});

test('인용 식별자는 가리지 않는다 — 표 이름은 구문이다', () => {
  assert.equal(someCommandStatement(
    'CREATE UNIQUE INDEX i ON public."paper_accounts" (user_id) WHERE is_default;',
    ['CREATE'], /paper_accounts/i), true);
});

test('someStatement 는 문자열 내용을 그대로 본다 — 둘을 섞지 않는다', () => {
  // `--` 가 주석인지 값인지 가리는 대조는 이쪽으로 잰다.
  assert.equal(someStatement("INSERT INTO t (c) VALUES ('a -- b');", /VALUES \('a -- b'\)/), true);
  assert.equal(someCommandStatement("INSERT INTO t (c) VALUES ('a -- b');", ['INSERT'], /VALUES \('a -- b'\)/), false,
    '구문 전용 판정이 문자열 내용을 봤다');
});

// ── 반대 방향: 진짜 계약은 그대로 통과한다 ──
test('문장을 여러 줄로 쪼개 적어도 통과한다 (거짓 빨강 없음)', () => {
  const { rc, out } = sandbox((edit) => edit((s) => s.replace(
    `CREATE UNIQUE INDEX IF NOT EXISTS ${IDX}\n  ON public.paper_accounts (user_id) WHERE is_default;`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${IDX}\n  ON public.paper_accounts\n  (user_id)\n  WHERE is_default;`)));
  assert.equal(rc, 0, `같은 계약을 줄만 바꿔 적었는데 거짓 빨강이 났다:\n${out.slice(0, 800)}`);
});

// ── 조각이 하나인 판정도 주석에 속지 않는다 ──
test('조각이 하나인 판정도 주석으로는 만족되지 않는다', () => {
  const { rc, out } = sandbox((edit) => edit((s) => {
    const anchor = 'ADD COLUMN IF NOT EXISTS id UUID';
    assert.ok(s.includes(anchor), '단일 앵커를 찾지 못했다');
    const gone = s.replace(anchor, 'ADD COLUMN IF NOT EXISTS id_renamed UUID');
    assert.ok(!gone.includes(anchor), '변이가 무효다');
    return `${gone}\n-- ${anchor}\n`;
  }));
  assert.equal(rc, 1, '주석이 단일 앵커를 대신했다');
  assert.match(out, /id 칸이 없습니다/);
});

// ── 판단 모듈을 쓰는가 ──
test('SQL 판정은 공용 모듈을 쓴다 — 원문 글자를 그대로 보지 않는다', () => {
  const code = readFileSync(join(REPO, CHECKER), 'utf8')
    .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.match(code, /from '\.\/lib\/sql-scope\.mjs'/, '공용 모듈을 쓰지 않는다');
  // 정규식 자체는 그대로 쓴다 — 바뀐 것은 **어디에 대고** 돌리는가다.
  // (처음에 정규식 리터럴이 사라졌는지 봤는데, 그것은 틀린 기대였다.)
  // 읽는 자리에서 `.sql` 주석을 벗긴다 — 조각이 하나인 판정도 주석으로
  // 만족시킬 수 있기 때문이다. (처음 고칠 때 조각이 여럿인 다섯 개만
  // 바꿨고, 이 시험이 그 빈틈을 잡았다.)
  assert.match(code, /endsWith\('\.sql'\)\s*\?\s*stripSqlComments/,
    '`.sql` 을 읽을 때 주석을 벗기지 않는다');
  // **구문 전용** 판정을 쓴다. `someStatement()`(문자열 내용을 보는 쪽)로
  // DDL 계약을 보면 문자열에 적어 둔 글이 계약을 대신한다 — 위 반례 대조 ③.
  const wrapped = (code.match(/someCommandStatement\(/g) || []).length;
  assert.ok(wrapped >= 5, `someCommandStatement 로 감싼 자리가 ${wrapped}곳뿐이다 (5곳 기대)`);
  // 약한 쪽을 남겨 두지 않았다 — `someCodeStatement` 는 삭제했고, 명령 목록은
  // 선택이 아니라 필수다. 빠뜨리면 `TypeError` 로 시끄럽게 죽는다.
  assert.doesNotMatch(code, /someCodeStatement\(/,
    '명령 관문이 없는 옛 판정이 남아 있다');
  assert.doesNotMatch(code, /[^e]someStatement\(s[,)]/,
    'DDL 계약을 문자열 내용까지 보는 someStatement 로 판정하는 자리가 남아 있다');
});
