// scripts/test-migration-catalog-scope.mjs
//
// **카탈로그 타입 검사의 판정 구간이 추측에 묶여 있지 않은지 본다.**
//
// `scripts/check-migration-catalog-types.mjs`가 막는 것은 실행되는 순간
// 항상 실패하는 SQL이다:
//
//     ERROR: operator does not exist: name[] = text[]   (SQLSTATE 42883)
//
// 빈 DB에 처음부터 재생하는 곳(Supabase Preview·새 개발 환경·복구용
// 재구축)이 그 문장에서 멈추고, 뒤 번호의 마이그레이션은 읽히지도 않는다.
// 그래서 이 검사가 **조용히 통과하면** 재생이 통째로 막히는 것을 아무도
// 모른다.
//
// 실제로 돌려 확인한 거짓 초록 둘 (고치기 전):
//
//   ① 문자열 안의 `)`를 괄호 세기가 셌다.
//        WHERE con.conname <> ')' ) = ARRAY['symbol','user_id']
//      서브쿼리의 짝이 엉뚱한 자리에서 닫혀 비교를 못 찾았다 → rc=0.
//   ② 감싼 괄호를 **한 겹만** 거슬러 올라갔다.
//        WHERE (( SELECT array_agg(att.attname …) FROM … )) = ARRAY[…]
//      한 겹 뒤에는 `)`가 먼저 와서 `^\s*=` 앵커가 막혔다 → rc=0.
//
// 그리고 거짓 빨강 둘. 둘 다 `name`을 벗어나는 **정당한** 해법인데 막혔다:
//
//   ③ CAST(att.attname AS text)   ← 표준 SQL 캐스트
//   ④ (att.attname)::text         ← 괄호가 끼면 못 봤다
//
// 이 시험은 **실제 검사기를 하위 프로세스로 돌리고** 종료 코드를 본다.
// 저장소 트리는 건드리지 않는다 — 검사기와 `supabase/migrations`의 SQL을
// 임시 디렉터리에 복사해 거기서만 fixture를 넣고 지운다.
//
// 검사기는 `node:fs`·`node:path`만 쓴다(외부 의존 0). 그래도 검증은
// `env -u NODE_PATH`로도 돌렸다 — 작성자 기계의 전역 모듈에 가려
// 로컬만 초록인 고장을 이미 한 번 겪었다.
//
// 이름이 `test-*.mjs`라서 `ci.yml`의 `node --test scripts/test-*.mjs`
// 글롭에 자동으로 걸린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, copyFileSync, readdirSync, readFileSync, writeFileSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const REPO = join(dirname(new URL(import.meta.url).pathname), '..');
const CHECKER = 'scripts/check-migration-catalog-types.mjs';
const MIGRATIONS = 'supabase/migrations';
const PROBE = 'zz_probe_catalog_types.sql';

/** fixture 하나를 넣고 검사기를 돌린다. `sql`이 null이면 원문 그대로. */
function sandbox(sql) {
  const dir = mkdtempSync(join(tmpdir(), 'mct-scope-'));
  try {
    mkdirSync(join(dir, dirname(CHECKER)), { recursive: true });
    copyFileSync(join(REPO, CHECKER), join(dir, CHECKER));
    mkdirSync(join(dir, MIGRATIONS), { recursive: true });
    const names = readdirSync(join(REPO, MIGRATIONS)).filter((n) => n.endsWith('.sql'));
    assert.ok(names.length > 0, '복사할 마이그레이션이 없다 — 대조가 무의미하다');
    for (const n of names) copyFileSync(join(REPO, MIGRATIONS, n), join(dir, MIGRATIONS, n));
    if (sql != null) writeFileSync(join(dir, MIGRATIONS, PROBE), `${sql}\n`);
    const r = spawnSync(process.execPath, [CHECKER], { cwd: dir, encoding: 'utf8' });
    return { rc: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 050이 실제로 적었던 모양. `extra`는 서브쿼리 안에 덧붙이는 절. */
const shape = ({ agg = 'att.attname', wrap = 1, extra = '' } = {}) => {
  const open = '('.repeat(wrap);
  const close = ')'.repeat(wrap);
  return `DO $$
BEGIN
  IF EXISTS ( SELECT 1 FROM pg_constraint con
     WHERE ${open} SELECT array_agg(${agg} ORDER BY att.attname)
             FROM unnest(con.conkey) k JOIN pg_attribute att ON att.attnum = k
             ${extra}${close} = ARRAY['symbol', 'user_id']
  ) THEN RAISE NOTICE 'x'; END IF;
END $$;`;
};

// ── 대조군 ──
test('대조군 ① — 손대지 않은 원본은 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(null);
  assert.equal(rc, 0, `원본이 통과하지 않는다 — 이 시험의 모든 판정이 무의미해진다:\n${out.slice(0, 900)}`);
  assert.match(out, /전부 타입을 맞춰서 비교합니다/);
});

test('대조군 ② — 050이 겪은 모양을 넣으면 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox(shape());
  assert.equal(rc, 1, '캐스트 없는 array_agg 비교를 통과시켰다');
  assert.match(out, /타입을 맞추지 않고 ARRAY\[…\] 리터럴과 비교합니다/);
  assert.match(out, /name\[\] = text\[\]/);
});

// ── 거짓 초록 ①: 문자열 안의 괄호가 구간을 어긋나게 한다 ──
test("서브쿼리 안 문자열의 ')' 가 비교를 숨기지 못한다 (rc=1)", () => {
  const { rc, out } = sandbox(shape({ extra: "WHERE con.conname <> ')' " }));
  assert.equal(rc, 1, "문자열 안의 ')' 를 괄호로 세어 비교를 못 찾았다 — 재생이 막히는데 CI가 초록이다");
  assert.match(out, /타입을 맞추지 않고/);
});

test("문자열 안의 '(' 도 같은 자리를 뚫지 못한다 (rc=1)", () => {
  const { rc } = sandbox(shape({ extra: "WHERE con.conname <> '(' " }));
  assert.equal(rc, 1);
});

test('문자열 안에 적어 둔 위반은 그 자체로 위반이 아니다 — 구간 판정만 본다', () => {
  // 문자열 **값**은 이 검사의 대상이 아니다. 가린 뒤에도 원문이 통과해야 한다.
  const { rc } = sandbox(`SELECT 'array_agg(att.attname) = ARRAY[''a'']' AS note;`);
  assert.equal(rc, 0, '문자열에 적어 둔 글을 코드로 읽어 거짓 빨강이 났다');
});

// ── 거짓 초록 ②: 감싼 괄호의 겹 수를 추측한다 ──
test('감싼 괄호가 두 겹이어도 잡는다 (rc=1)', () => {
  const { rc, out } = sandbox(shape({ wrap: 2 }));
  assert.equal(rc, 1, '괄호 한 겹만 거슬러 올라가 비교를 못 찾았다');
  assert.match(out, /타입을 맞추지 않고/);
});

test('세 겹이어도 잡는다 — 겹 수를 추측하지 않는다 (rc=1)', () => {
  const { rc } = sandbox(shape({ wrap: 3 }));
  assert.equal(rc, 1);
});

// ── 거짓 빨강: 정당한 해법을 막지 않는다 ──
test('CAST(attname AS text) 는 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(shape({ agg: 'CAST(att.attname AS text)' }));
  assert.equal(rc, 0, `표준 SQL 캐스트를 거짓 빨강으로 막았다:\n${out.slice(0, 700)}`);
});

test('(attname)::text 는 통과한다 (rc=0)', () => {
  const { rc, out } = sandbox(shape({ agg: '(att.attname)::text' }));
  assert.equal(rc, 0, `괄호가 낀 캐스트를 거짓 빨강으로 막았다:\n${out.slice(0, 700)}`);
});

test('attname::text 는 그대로 통과한다 (rc=0)', () => {
  const { rc } = sandbox(shape({ agg: 'att.attname::text' }));
  assert.equal(rc, 0);
});

test('우변을 ::name[] 로 올려 맞춘 것도 통과한다 (rc=0)', () => {
  const sql = `DO $$
BEGIN
  IF EXISTS ( SELECT 1 FROM pg_constraint con
     WHERE ( SELECT array_agg(att.attname ORDER BY att.attname)
             FROM unnest(con.conkey) k JOIN pg_attribute att ON att.attnum = k )
           = ARRAY['symbol', 'user_id']::name[]
  ) THEN RAISE NOTICE 'x'; END IF;
END $$;`;
  const { rc } = sandbox(sql);
  assert.equal(rc, 0, '우변 캐스트도 정당한 해법인데 막았다');
});

// ── 기대값은 **실제 PostgreSQL 이 정한다** ──
//
// 처음에는 "그 칸에 캐스트가 붙었는가"로 판정했다. 검토에서 반례가 왔고,
// 실제 PostgreSQL 16.15 에 읽기 전용 SELECT 로 물어 확인했다. 아래 기대값은
// 전부 `pg_typeof(array_agg(...))` 로 **측정한 결과 타입**에서 나왔다.
//
//   name[]  (막아야 한다)
//     att.attname                             · ((att.attname)) · DISTINCT att.attname
//     att.attname ORDER BY att.attname::text  ← 정렬은 결과 타입과 무관
//     att.attname::name · CAST(att.attname AS name)
//     COALESCE(att.attname,'z'::name) · NULLIF(…) · GREATEST(…) · CASE … END
//
//   text[]  (통과해야 한다)
//     att.attname::text · (att.attname)::text · CAST(att.attname AS text)
//     att.attname || CAST(con.conname AS text)  ← 검토 반례. 다른 칸의 캐스트라도
//     att.attname || con.conname                  `||` 가 결과를 text 로 만든다
//     lower/upper/btrim/replace/substring/concat/concat_ws/format/quote_ident(att.attname)
//
// 그래서 "그 칸에 캐스트" 모델을 버리고 **결과가 text 임을 보일 수 있을 때만**
// 통과시킨다. 기본값은 막는 쪽이다 — 거짓 빨강은 캐스트 한 번으로 고쳐지지만,
// 거짓 초록은 빈 DB 재생을 조용히 막는다.
test('ORDER BY 쪽만 캐스트한 것은 통과하지 않는다 (rc=1)', () => {
  const { rc } = sandbox(`DO $$
BEGIN
  IF EXISTS ( SELECT 1 FROM pg_constraint con
     WHERE ( SELECT array_agg(att.attname ORDER BY att.attname::text)
             FROM unnest(con.conkey) k JOIN pg_attribute att ON att.attnum = k ) = ARRAY['symbol', 'user_id']
  ) THEN RAISE NOTICE 'x'; END IF;
END $$;`);
  assert.equal(rc, 1, '정렬 쪽 캐스트를 보고 통과시켰다 — 옛 구멍이 되살아났다');
});

test('검토 반례 — 다른 칸의 캐스트라도 || 가 결과를 text 로 만든다 (rc=0)', () => {
  // 실측: pg_typeof(array_agg(att.attname || CAST(con.conname AS text))) = text[]
  //       그리고 ARRAY['symbolx'] 와의 비교가 t 로 성립한다.
  // 고치기 전에는 rc=1 이었다 — 정상 SQL 을 막는 거짓 빨강이었다.
  const { rc, out } = sandbox(shape({ agg: 'att.attname || CAST(con.conname AS text)' }));
  assert.equal(rc, 0, `|| 로 text 가 되는 식을 거짓 빨강으로 막았다:\n${out.slice(0, 700)}`);
});

test('캐스트가 하나도 없는 || 도 text 다 (rc=0)', () => {
  // 실측: pg_typeof(array_agg(att.attname || con.conname)) = text[]
  const { rc } = sandbox(shape({ agg: 'att.attname || con.conname' }));
  assert.equal(rc, 0);
});

test('text 를 돌려주는 함수가 식 전체를 감싸면 통과한다 (rc=0)', () => {
  // 실측: lower/upper/concat/quote_ident 전부 text[]
  for (const agg of [
    'lower(att.attname)', 'upper(att.attname)',
    'concat(att.attname, con.conname)', 'quote_ident(att.attname)',
  ]) {
    const { rc, out } = sandbox(shape({ agg }));
    assert.equal(rc, 0, `${agg} 는 text[] 인데 막았다:\n${out.slice(0, 400)}`);
  }
});

// ── 그런데 **맨 칸이 아니어도 name[] 인 것들**은 계속 막아야 한다 ──
//
// "맨 칸만 잡자"로 좁히면 아래 넷을 잃는다. 넷 다 실측 name[] 이다.
test('name 으로 되돌리는 캐스트는 통과하지 않는다 (rc=1)', () => {
  for (const agg of ['att.attname::name', 'CAST(att.attname AS name)']) {
    const { rc } = sandbox(shape({ agg }));
    assert.equal(rc, 1, `${agg} 는 name[] 인데 통과시켰다`);
  }
});

test('타입을 보존하는 구문은 통과하지 않는다 (rc=1)', () => {
  // 실측: COALESCE·NULLIF·GREATEST·CASE 는 name 인자에 name[] 을 돌려준다
  for (const agg of [
    "COALESCE(att.attname, 'z'::name)",
    "NULLIF(att.attname, 'z'::name)",
    'GREATEST(att.attname, con.conname)',
    'CASE WHEN true THEN att.attname ELSE con.conname END',
  ]) {
    const { rc } = sandbox(shape({ agg }));
    assert.equal(rc, 1, `${agg} 는 name[] 인데 통과시켰다`);
  }
});

test('겉괄호와 DISTINCT 는 맨 칸을 숨기지 못한다 (rc=1)', () => {
  for (const agg of ['((att.attname))', 'DISTINCT att.attname']) {
    const { rc } = sandbox(shape({ agg }));
    assert.equal(rc, 1, `${agg} 는 name[] 인데 통과시켰다`);
  }
});

// ── 검사기가 대상을 잃으면 통과로 적지 않는다 ──
test('주사한 자리 수를 실제로 센다 — 0곳을 통과로 적지 않는다', () => {
  const { rc, out } = sandbox(null);
  assert.equal(rc, 0);
  const m = /비교하는 (\d+)곳/.exec(out);
  assert.ok(m, `주사한 자리 수를 적지 않는다: ${out.slice(0, 300)}`);
  assert.ok(Number(m[1]) > 0, '주사한 자리가 0곳인데 통과로 적었다');
});

// ── 판정이 추측으로 돌아가지 않았는가 ──
test('구간 판정이 겹 수 추측으로 돌아가지 않았다', () => {
  // 주석을 벗긴 **코드**만 본다 — 이 파일 머리말이 옛 코드를 인용하므로
  // 원문 글자로 단정하면 머리말이 단정을 만족시킨다(같은 결함을 이미 겪었다).
  const raw = readFileSync(join(REPO, CHECKER), 'utf8');
  const code = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  assert.match(code, /function enclosingTails\(/, '감싼 괄호를 전부 올라가는 함수가 없다');
  assert.doesNotMatch(code, /function afterEnclosing\(/, '한 겹만 올라가던 옛 함수가 남아 있다');
  assert.match(code, /function resultIsText\(/, '결과 타입 판정이 한 곳에 모여 있지 않다');
  assert.doesNotMatch(code, /function castedAway\(/,
    '"그 칸에 캐스트가 붙었는가" 모델이 남아 있다 — 실측으로 틀린 모델이다');
  assert.match(code, /function aggExprOf\(/, 'ORDER BY·DISTINCT·겉괄호를 벗기는 자리가 없다');
});
