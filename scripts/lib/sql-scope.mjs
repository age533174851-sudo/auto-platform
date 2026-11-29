// scripts/lib/sql-scope.mjs
//
// **SQL 계약을 "문장 하나" 안에서 본다.**
//
// 왜 필요한가
// ───────────
// 검사기가 마이그레이션을 원문 글자로 보면 두 가지가 조용히 통과한다.
// `ed00c1a4`에서 실제로 쟀다 (`scripts/test-sql-scope.mjs`가 같은 것을 잰다):
//
//   ① 주석이 계약을 대신한다
//      `CREATE UNIQUE INDEX … WHERE is_default` 문장을 **지우고** 같은 글을
//      `--` 주석으로 적어 두면 `check-paper-account-identity`가 통과했다.
//      기본 계좌가 둘이 되는 것을 막는 **DB 인덱스가 없는데** 초록이다.
//
//   ② 조각이 문장을 넘나든다
//      `/CREATE UNIQUE INDEX[\s\S]*?paper_accounts[\s\S]*?\(user_id\)[\s\S]*?WHERE is_default/`
//      는 네 조각을 **서로 무관한 네 문장**에서 하나씩 집어 와도 맞는다.
//      어느 문장도 그 인덱스를 만들지 않는데 초록이다.
//
// 그래서 ⓐ 주석을 먼저 벗기고 ⓑ 문장으로 쪼갠 뒤 ⓒ **한 문장 안에서** 맞는지
// 본다. 판단을 검사기마다 복사해 두면 언젠가 한쪽만 고쳐진다.
//
// `scripts/lib/strip-comments.mjs`에 넣지 않은 이유: 그 파일은 다른 PR들이
// 잡고 있다. 같은 자리를 두 PR이 고치면 한쪽이 덮인다. SQL 쪽은 여기 둔다.

/**
 * SQL 주석을 벗긴다 — `--`는 줄 끝까지, `/* *\/`는 블록.
 *
 * **문자열과 달러 인용 안의 글자는 건드리지 않는다.** `'--'`는 값이고,
 * plpgsql 본문(`$$ … $$`) 안의 `--`는 그 본문의 주석이지만 본문 자체를
 * 문장으로 쪼개지 않으므로 여기서도 지워 둔다(판정이 본문 안을 본다).
 */
export function stripSqlComments(sql) {
  const s = String(sql ?? '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const d = s[i + 1];
    // 달러 인용: $tag$ … $tag$ — 안쪽은 그대로 둔다
    if (c === '$') {
      const m = /^\$[A-Za-z_]\w*\$|^\$\$/.exec(s.slice(i));
      if (m) {
        const tag = m[0];
        const close = s.indexOf(tag, i + tag.length);
        const end = close < 0 ? s.length : close + tag.length;
        // 본문 안의 주석도 벗긴다 — 판정이 본문 안을 보기 때문이다.
        out += tag + stripSqlComments(s.slice(i + tag.length, close < 0 ? s.length : close)) + (close < 0 ? '' : tag);
        i = end;
        continue;
      }
    }
    if (c === "'") {                       // 문자열 — 안쪽은 값이다
      out += c; i += 1;
      while (i < s.length) {
        if (s[i] === "'" && s[i + 1] === "'") { out += "''"; i += 2; continue; }
        if (s[i] === "'") { out += "'"; i += 1; break; }
        out += s[i]; i += 1;
      }
      continue;
    }
    if (c === '"') {                       // 인용 식별자
      out += c; i += 1;
      while (i < s.length && s[i] !== '"') { out += s[i]; i += 1; }
      if (i < s.length) { out += '"'; i += 1; }
      continue;
    }
    if (c === '-' && d === '-') {           // 줄 주석 — 줄바꿈은 남긴다
      while (i < s.length && s[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && d === '*') {           // 블록 주석
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) { if (s[i] === '\n') out += '\n'; i += 1; }
      i += 2;
      continue;
    }
    out += c; i += 1;
  }
  return out;
}

/**
 * 주석을 벗기고 **문장으로 쪼갠다.** 세미콜론으로 나누되 문자열·인용
 * 식별자·달러 인용 안의 세미콜론은 경계가 아니다 — plpgsql 본문에는
 * 세미콜론이 가득하고, 그것을 경계로 쓰면 함수 하나가 열 조각이 된다.
 */
export function sqlStatements(sql) {
  const s = stripSqlComments(sql);
  const out = [];
  let cur = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '$') {
      const m = /^\$[A-Za-z_]\w*\$|^\$\$/.exec(s.slice(i));
      if (m) {
        const tag = m[0];
        const close = s.indexOf(tag, i + tag.length);
        const end = close < 0 ? s.length : close + tag.length;
        cur += s.slice(i, end);
        i = end;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      const q = c;
      cur += c; i += 1;
      while (i < s.length) {
        if (q === "'" && s[i] === "'" && s[i + 1] === "'") { cur += "''"; i += 2; continue; }
        cur += s[i];
        if (s[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (c === ';') { out.push(cur); cur = ''; i += 1; continue; }
    cur += c; i += 1;
  }
  if (cur.trim()) out.push(cur);
  return out.map((t) => t.trim()).filter(Boolean);
}

/**
 * **한 문장 안에서** 맞는 것이 하나라도 있는가.
 *
 * 조각을 여러 문장에서 집어 오는 것을 막는 유일한 방법이다.
 */
export function someStatement(sql, re) {
  return sqlStatements(sql).some((st) => {
    re.lastIndex = 0;
    return re.test(st);
  });
}

/** 이 판단 자체가 도는지 확인한다 */
export function selfTest() {
  const cases = [
    // [설명, SQL, 정규식, 기대]
    ['한 문장 안에 다 있으면 맞다',
      'CREATE UNIQUE INDEX i ON public.paper_accounts (user_id) WHERE is_default;',
      /CREATE UNIQUE INDEX[\s\S]*?paper_accounts[\s\S]*?\(user_id\)[\s\S]*?WHERE is_default/i, true],
    ['조각이 네 문장에 흩어져 있으면 아니다',
      'CREATE UNIQUE INDEX a ON t (c);\nCREATE TABLE paper_accounts_notes (n TEXT);\n'
      + 'CREATE INDEX b ON public.paper_accounts (user_id);\nUPDATE t SET x = 1 WHERE is_default;',
      /CREATE UNIQUE INDEX[\s\S]*?paper_accounts[\s\S]*?\(user_id\)[\s\S]*?WHERE is_default/i, false],
    ['줄 주석은 계약이 아니다',
      '-- CREATE UNIQUE INDEX i ON public.paper_accounts (user_id) WHERE is_default;\nSELECT 1;',
      /CREATE UNIQUE INDEX[\s\S]*?paper_accounts[\s\S]*?\(user_id\)[\s\S]*?WHERE is_default/i, false],
    ['블록 주석도 계약이 아니다',
      '/* CREATE UNIQUE INDEX i ON public.paper_accounts (user_id) WHERE is_default; */\nSELECT 1;',
      /CREATE UNIQUE INDEX[\s\S]*?paper_accounts[\s\S]*?WHERE is_default/i, false],
    ['문자열 안의 `--`는 주석이 아니다',
      "INSERT INTO t (c) VALUES ('a -- b') RETURNING c;",
      /VALUES \('a -- b'\)/, true],
    ['달러 인용 안의 세미콜론은 문장 경계가 아니다',
      'CREATE FUNCTION f() RETURNS void AS $$ BEGIN a; b; END $$ LANGUAGE plpgsql;',
      /RETURNS void[\s\S]*?LANGUAGE plpgsql/i, true],
    ['달러 인용 본문 안의 주석도 벗긴다',
      'CREATE FUNCTION f() RETURNS void AS $$ BEGIN -- is_default ELSE p_x\n END $$ LANGUAGE plpgsql;',
      /is_default[\s\S]*?ELSE[\s\S]*?p_x/i, false],
    ['작은따옴표 두 번은 문자열 안의 따옴표다',
      "SELECT 'it''s; here' AS a; SELECT 2;",
      /'it''s; here' AS a/, true],
  ];
  let pass = 0;
  const bad = [];
  for (const [label, sql, re, want] of cases) {
    const got = someStatement(sql, re);
    if (got === want) pass += 1;
    else bad.push(`${label}: ${got} (기대 ${want})`);
  }
  // 문장 쪼개기 자체도 센다
  const n = sqlStatements('SELECT 1; SELECT 2; CREATE FUNCTION f() AS $$ a; b; $$ LANGUAGE sql;').length;
  if (n === 3) pass += 1; else bad.push(`문장 수 ${n} (기대 3)`);
  return { pass, total: cases.length + 1, bad };
}
