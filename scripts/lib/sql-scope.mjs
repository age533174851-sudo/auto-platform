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
 * **문자열 리터럴의 내용을 가린다** — 길이는 그대로 둔다.
 *
 * 왜 필요한가
 * ───────────
 * 주석을 벗기고 문장으로 쪼개도, 문장 안의 `'…'` 안에 계약을 적어 두면
 * 정규식이 그것을 맞춘다. 검토에서 들어온 반례를 그대로 재현했다
 * (`bf55cfdc`, 081의 인덱스 문장을 **실제로 지운 뒤**):
 *
 *     SELECT 'CREATE UNIQUE INDEX IF NOT EXISTS paper_accounts_one_default_per_user
 *             ON public.paper_accounts (user_id) WHERE is_default';
 *
 * 이 문장은 인덱스를 **만들지 않는다.** 그런데 `someStatement()`가 통과했다 —
 * 줄 시작의 실제 `CREATE UNIQUE INDEX` 문장은 0개였다.
 *
 * 무엇을 가리고 무엇을 남기는가
 * ─────────────────────────────
 *   · `'…'` 홑따옴표 문자열 — **가린다.** 값이지 구문이 아니다. `''`(이스케이프
 *     된 따옴표)도 문자열 안쪽으로 센다.
 *   · `$tag$ … $tag$` 달러 인용 — **남긴다.** plpgsql 본문은 **코드**이고, 이
 *     저장소의 다른 규칙들이 그 안을 본다(`is_default … ELSE … p_…`). 달러
 *     인용을 일괄로 지우면 그 규칙들이 조용히 통과한다.
 *   · `"…"` 인용 식별자 — **남긴다.** 표·칸 이름은 구문의 일부다.
 *
 * 길이를 보존하는 이유: 가린 뒤에도 오프셋으로 자리를 짚을 수 있어야 한다.
 */
export function maskSqlStrings(sql) {
  const s = String(sql ?? '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '$') {                        // 달러 인용 — 안쪽은 코드다
      const m = /^\$[A-Za-z_]\w*\$|^\$\$/.exec(s.slice(i));
      if (m) {
        const tag = m[0];
        const close = s.indexOf(tag, i + tag.length);
        const end = close < 0 ? s.length : close + tag.length;
        out += s.slice(i, end);
        i = end;
        continue;
      }
    }
    if (c === '"') {                        // 인용 식별자 — 구문이다
      out += c; i += 1;
      while (i < s.length && s[i] !== '"') { out += s[i]; i += 1; }
      if (i < s.length) { out += '"'; i += 1; }
      continue;
    }
    if (c === "'") {                        // 문자열 — 내용을 가린다
      out += c; i += 1;
      while (i < s.length) {
        if (s[i] === "'" && s[i + 1] === "'") { out += '  '; i += 2; continue; }
        if (s[i] === "'") { out += "'"; i += 1; break; }
        out += s[i] === '\n' ? '\n' : ' ';    // 개행은 남긴다 — 줄 번호가 밀리면 안 된다
        i += 1;
      }
      continue;
    }
    out += c; i += 1;
  }
  return out;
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

/**
 * 문장의 **명령 키워드** — `CREATE` · `ALTER` · `DO` · `UPDATE` …
 *
 * 그 문장이 **무엇을 하는 문장인지**를 정한다. 못 읽으면 `''`를 돌려준다.
 * 요구 계약에서 `''`는 "맞는 문장이 아니다"로 읽혀 빨개진다 — 모르는 것을
 * 통과로 적지 않는다. `WITH … UPDATE`처럼 머리가 CTE인 문장도 `''`가 아니라
 * `WITH`로 읽히므로, 그런 문장으로 계약을 만족시키려면 호출자가 `WITH`를
 * 명시해야 한다. 좁은 쪽이 안전한 방향이다.
 */
export function statementCommand(statement) {
  const m = /^[A-Za-z_]+/.exec(stripSqlComments(String(statement ?? '')).trim());
  return m ? m[0].toUpperCase() : '';
}

/**
 * **그 일을 할 수 있는 문장 안에서** 구문에 맞는 것이 있는가.
 *
 * 세 관문을 동시에 통과해야 계약이 성립한다:
 *
 *   ① 한 **문장** 안에 있어야 한다 — 조각을 여러 문장에서 집어 오지 못한다.
 *   ② `'…'` 문자열 **밖**이어야 한다 — 적어 둔 글은 구문이 아니다.
 *   ③ 문장의 **명령**이 `commands` 안에 있어야 한다 — `SELECT`는 인덱스를
 *      만들지 않는다.
 *
 * ③이 왜 따로 필요한가 (검토에서 들어온 반례, 재현해서 쟀다):
 *
 *     SELECT $fixture$CREATE UNIQUE INDEX … WHERE is_default$fixture$;
 *
 * 달러 인용 본문은 **코드로 남긴다** — plpgsql 본문에 진짜 DDL이 들어 있고
 * (`081`의 `DO $$ … ALTER TABLE … FOREIGN KEY … $$`), 일괄로 가리면 그 계약이
 * 조용히 통과한다. 그래서 ②만으로는 위 한 줄을 막지 못한다. 막는 것은
 * **문장의 명령**이다. 실제 인덱스 문장을 1개 제거하고 위 한 줄만 넣었을 때
 * 고치기 전 검사기는 `rc=0`이었다.
 *
 * `commands`는 선택이 아니라 **필수**다. 빠뜨리면 `TypeError`로 시끄럽게
 * 죽는다 — DDL 계약을 쓰면서 "무엇이 이것을 만족시킬 수 있는가"를 적지
 * 않고 넘어갈 수 없게 한다. 동적 DDL 때문에 `DO`를 함께 넣는 자리가 많다.
 *
 * 남는 한계 (닫혔다고 적지 않는다):
 *   · `EXECUTE 'CREATE …'`처럼 홑따옴표 안의 동적 DDL은 ②에 가려 **맞지
 *     않는다** → 요구 계약에서는 빨강, 즉 안전한 방향이다. 이 저장소에
 *     그 형태가 실제로 있다(`081:103` `EXECUTE format('ALTER TABLE …')`),
 *     다만 5개 계약 중 어느 것도 그 문장을 겨냥하지 않아 지금 노출은 0이다.
 *   · `DO $$ … RAISE NOTICE $x$CREATE UNIQUE INDEX …$x$ … $$;`처럼 **DO 본문
 *     안에 중첩 달러 인용**으로 적어 둔 글은 ③을 통과한다. 본문을 가리지
 *     않기로 한 대가다. 측정하지 않은 것을 막았다고 적지 않는다.
 *
 * `someStatement()`는 남겨 둔다 — 문자열 **내용**을 봐야 하는 판정(값이
 * 무엇인지 보는 것)에는 그쪽이 맞고, `--`가 주석인지 값인지 가리는 대조도
 * 그쪽으로 잰다.
 *
 * @param {string} sql
 * @param {string[]} commands  이 계약을 만족시킬 수 있는 명령들 (`['CREATE','DO']`)
 * @param {RegExp} re
 */
export function someCommandStatement(sql, commands, re) {
  const allow = new Set(commands.map((c) => String(c).toUpperCase()));
  return sqlStatements(sql).some((st) => {
    if (!allow.has(statementCommand(st))) return false;
    re.lastIndex = 0;
    return re.test(maskSqlStrings(st));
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
  // ── 구문 + 명령 판정: 적어 둔 글도, 그 일을 못 하는 문장도 계약이 아니다 ──
  //
  // 검토에서 들어온 반례를 전부 여기 박아 둔다. [설명, SQL, 명령, 정규식, 기대]
  const IDX = /CREATE UNIQUE INDEX[\s\S]*?paper_accounts[\s\S]*?\(user_id\)[\s\S]*?WHERE is_default/i;
  const DOLLAR_SELECT =
    'SELECT $fixture$CREATE UNIQUE INDEX IF NOT EXISTS paper_accounts_one_default_per_user'
    + ' ON public.paper_accounts (user_id) WHERE is_default$fixture$;';
  const commandCases = [
    ['실제 문장이면 맞다',
      'CREATE UNIQUE INDEX i ON public.paper_accounts (user_id) WHERE is_default;',
      ['CREATE'], IDX, true],
    ['홑따옴표 문자열 안에 적어 둔 것은 아니다 (같은 명령을 허용해도)',
      "SELECT 'CREATE UNIQUE INDEX i ON public.paper_accounts (user_id) WHERE is_default';",
      ['SELECT'], IDX, false],
    ['달러 인용 본문은 코드다 — 가리지 않는다',
      'CREATE FUNCTION f() RETURNS void AS $$ BEGIN IF is_default THEN ELSE p_x; END IF; END $$ LANGUAGE plpgsql;',
      ['CREATE'], /is_default[\s\S]*?ELSE[\s\S]*?p_x/i, true],
    ['인용 식별자는 구문이다 — 가리지 않는다',
      'CREATE UNIQUE INDEX i ON public."paper_accounts" (user_id) WHERE is_default;',
      ['CREATE'], /paper_accounts/i, true],
    // ↓ 검토 반례: 달러 인용 SELECT. 문자열 가리기로는 못 막는다.
    ['달러 인용 SELECT는 인덱스를 만들지 않는다',
      DOLLAR_SELECT, ['CREATE', 'DO'], IDX, false],
    ['대조 — 그 SELECT를 막는 것은 명령 관문뿐이다 (SELECT를 허용하면 맞는다)',
      DOLLAR_SELECT, ['SELECT'], IDX, true],
    // ↓ 진짜 DDL이 달러 인용 본문에 있는 형태 (081의 FK가 이 모양이다)
    ['DO 본문의 실제 DDL은 계약이다',
      'DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint) THEN'
      + ' ALTER TABLE public.paper_positions ADD CONSTRAINT c'
      + ' FOREIGN KEY (paper_account_id, user_id)'
      + ' REFERENCES public.paper_accounts (id, user_id); END IF; END $$;',
      ['DO'],
      /FOREIGN KEY \(paper_account_id, user_id\)[\s\S]*?REFERENCES[\s\S]*?paper_accounts \(id, user_id\)/i,
      true],
    ['명령이 다르면 아니다 — COMMENT는 인덱스를 만들지 않는다',
      "COMMENT ON TABLE public.paper_accounts IS 'CREATE UNIQUE INDEX … WHERE is_default';",
      ['CREATE', 'DO'], IDX, false],
    // ↓ 머리를 못 읽는 문장은 통과가 아니다 (좁은 쪽 = 안전한 방향)
    ['CTE로 시작하는 문장은 UPDATE 허용만으로는 맞지 않는다',
      'WITH x AS (SELECT 1) UPDATE public.paper_positions SET paper_account_id = NULL;',
      ['UPDATE'], /UPDATE public\.paper_positions[\s\S]*?SET paper_account_id/i, false],
  ];
  // 명령 키워드 자체도 센다
  const cmdReads = [
    ['CREATE UNIQUE INDEX i ON t (c);', 'CREATE'],
    ['-- CREATE\nDO $$ BEGIN END $$;', 'DO'],
    ['   \n  update t set c = 1;', 'UPDATE'],
    ['(SELECT 1);', ''],
  ];
  let pass = 0;
  const bad = [];
  for (const [label, sql, re, want] of cases) {
    const got = someStatement(sql, re);
    if (got === want) pass += 1;
    else bad.push(`${label}: ${got} (기대 ${want})`);
  }
  for (const [label, sql, commands, re, want] of commandCases) {
    const got = someCommandStatement(sql, commands, re);
    if (got === want) pass += 1;
    else bad.push(`[구문·명령] ${label}: ${got} (기대 ${want})`);
  }
  for (const [sql, want] of cmdReads) {
    const got = statementCommand(sql);
    if (got === want) pass += 1;
    else bad.push(`[명령] ${JSON.stringify(sql)}: ${JSON.stringify(got)} (기대 ${JSON.stringify(want)})`);
  }
  // 문장 쪼개기 자체도 센다
  const n = sqlStatements('SELECT 1; SELECT 2; CREATE FUNCTION f() AS $$ a; b; $$ LANGUAGE sql;').length;
  if (n === 3) pass += 1; else bad.push(`문장 수 ${n} (기대 3)`);
  return { pass, total: cases.length + commandCases.length + cmdReads.length + 1, bad };
}
