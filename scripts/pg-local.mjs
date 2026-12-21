#!/usr/bin/env node
// scripts/pg-local.mjs
//
// **격리 PostgreSQL 을 한 명령으로 띄우고, 아무도 안 돌리던 시험을 돌린다.**
//
// ★ 왜 이 파일이 생겼나 — 83건이 어디서도 돌지 않았다
// ──────────────────────────────────────────────────
// `scripts/ten-slot-pg.test.mjs`(76건)와 `ten-slot-lifecycle-pg.test.mjs`(7건)는
// `TEN_SLOT_PG_URL` 이 없으면 **건너뛴다고 말하고** 통과로 적지 않는다. 그
// 환경변수는 CI 에도 없고(`verify` 가 두 묶음을 상시 SKIP 한다) 개발 기계에도
// 보통 없다. 그래서 10슬롯 원자성의 **실제 DB 증거가 한 번도 측정되지
// 않았다.** 그리고 그중 2건(재시작 내구성)은 `TEN_SLOT_PG_RESTART` 까지
// 필요해서, 환경변수를 손으로 맞춰도 여전히 건너뛰었다.
//
// 자동화보다 실패 지점 제거가 먼저다 (`CLAUDE.md`)
// ────────────────────────────────────────────────
// "환경변수 셋을 맞춰 주세요"를 자동화하는 대신, **맞출 것이 없게 만든다.**
// `node scripts/pg-local.mjs test` 하나로 클러스터를 만들고(없으면) 띄우고
// 세 변수를 스스로 넣고 두 묶음을 돌린다.
//
// 못 하는 것은 못 한다고 말한다
// ────────────────────────────
// PostgreSQL 바이너리가 없으면 **무엇이 없는지 적고 종료 코드 2로** 끝낸다.
// 0으로 끝내면 "돌렸는데 통과"와 "못 돌렸다"가 구분되지 않는다 — 이
// 저장소가 반복해서 내는 바로 그 결함이다.
//
// 운영 DB 에는 닿지 않는다
// ───────────────────────
// 주소는 항상 `127.0.0.1` 이다. `ten-slot-pg.mjs` 가 localhost 계열이 아닌
// 호스트를 거절하므로(그 도구는 임시 DB 를 만들고 지운다) 여기서도 로컬만
// 만든다. 기존 `TEN_SLOT_PG_URL` 이 이미 있으면 **그것을 쓰고 아무것도
// 만들지 않는다** — CI 의 서비스 컨테이너를 덮어쓰지 않기 위해서다.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';

const PORT = process.env.PG_LOCAL_PORT || '55432';
const DATA = process.env.PG_LOCAL_DATA || '/var/lib/pg531/data';
const LOG = process.env.PG_LOCAL_LOG || '/var/lib/pg531/pg.log';
const OWNER = process.env.PG_LOCAL_OWNER || 'postgres';
const URL_FOR = p => `postgres://postgres@127.0.0.1:${p}/postgres`;

const say = (...a) => console.log(...a);
const die = (code, msg) => { console.error(msg); process.exit(code); };

/** 설치된 PostgreSQL 중 가장 높은 버전의 bin. 없으면 null */
function pgBin() {
  if (process.env.PG_LOCAL_BIN) return process.env.PG_LOCAL_BIN;
  const root = '/usr/lib/postgresql';
  if (!existsSync(root)) return null;
  const vers = readdirSync(root)
    .map(v => ({ v, n: Number(v) }))
    .filter(x => Number.isFinite(x.n))
    .sort((a, b) => b.n - a.n);
  for (const { v } of vers) {
    const bin = `${root}/${v}/bin`;
    if (existsSync(`${bin}/pg_ctl`)) return bin;
  }
  return null;
}

/** `su <owner> -c` 로 돌린다. PostgreSQL 은 root 로 못 뜬다 */
function asOwner(cmd, { quiet = false } = {}) {
  const r = spawnSync('su', [OWNER, '-c', cmd], { encoding: 'utf8' });
  if (!quiet && r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0 && !quiet) process.stderr.write(String(r.stderr || ''));
  return { code: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
}

function ctl(bin, args, opts) {
  return asOwner(`${bin}/pg_ctl -D ${DATA} -l ${LOG} -o '-p ${PORT} -h 127.0.0.1' ${args}`, opts);
}

const running = bin => ctl(bin, 'status', { quiet: true }).code === 0;

function up(bin) {
  if (!existsSync(DATA)) {
    say(`[pg-local] 클러스터가 없다 — ${DATA} 에 만든다`);
    const mk = asOwner(`mkdir -p ${DATA} && ${bin}/initdb -D ${DATA} -A trust`, { quiet: true });
    if (mk.code !== 0) die(2, `[pg-local] initdb 실패: ${mk.err.trim().slice(0, 300)}`);
  }
  if (running(bin)) { say(`[pg-local] 이미 떠 있다 (포트 ${PORT})`); return; }
  const r = ctl(bin, '-w start', { quiet: true });
  if (r.code !== 0) die(2, `[pg-local] 시작 실패: ${(r.err || r.out).trim().slice(0, 300)}`);
  say(`[pg-local] 시작했다 (포트 ${PORT})`);
}

/** 두 PG 묶음. 환경변수는 여기서 넣는다 — 사람이 맞출 것이 없다 */
const PG_BUNDLES = ['scripts/ten-slot-pg.test.mjs', 'scripts/ten-slot-lifecycle-pg.test.mjs'];

function runTests(bin, { restart }) {
  const env = { ...process.env, TEN_SLOT_PG_URL: process.env.TEN_SLOT_PG_URL || URL_FOR(PORT) };
  if (!process.env.TEN_SLOT_PSQL && bin) env.TEN_SLOT_PSQL = `${bin}/psql`;
  // 재시작 내구성 2건은 이 명령이 없으면 건너뛴다. **스스로 넣는다.**
  if (restart && !process.env.TEN_SLOT_PG_RESTART && bin) {
    env.TEN_SLOT_PG_RESTART =
      `su ${OWNER} -c "${bin}/pg_ctl -D ${DATA} -l ${LOG} -o '-p ${PORT} -h 127.0.0.1' -w -m fast restart"`;
  }
  say(`[pg-local] ${PG_BUNDLES.length}개 묶음을 돌린다 · 재시작 시험 ${restart ? '포함' : '제외'}`);
  try {
    execFileSync(process.execPath, ['--test', ...PG_BUNDLES], { stdio: 'inherit', env });
  } catch {
    die(1, '[pg-local] PG 시험이 실패했다 — 위 출력을 본다');
  }
  say('[pg-local] PG 시험 통과');
}

const cmd = (process.argv[2] || 'test').toLowerCase();
const bin = pgBin();

if (cmd === 'url') { say(process.env.TEN_SLOT_PG_URL || URL_FOR(PORT)); process.exit(0); }

if (!bin && !process.env.TEN_SLOT_PG_URL) {
  die(2, '[pg-local] PostgreSQL 바이너리를 찾지 못했다 (/usr/lib/postgresql/*/bin/pg_ctl).\n'
       + '           설치하거나 TEN_SLOT_PG_URL 로 이미 떠 있는 로컬 서버를 가리켜라.\n'
       + '           **돌리지 못한 것을 통과로 적지 않는다.**');
}

switch (cmd) {
  case 'up': up(bin); say(`[pg-local] TEN_SLOT_PG_URL=${URL_FOR(PORT)}`); break;
  case 'down': {
    if (!bin) die(2, '[pg-local] 바이너리가 없어 멈출 수 없다');
    const r = ctl(bin, '-w -m fast stop', { quiet: true });
    say(r.code === 0 ? '[pg-local] 멈췄다' : '[pg-local] 떠 있지 않았다');
    break;
  }
  case 'restart': {
    if (!bin) die(2, '[pg-local] 바이너리가 없어 재시작할 수 없다');
    const r = ctl(bin, '-w -m fast restart', { quiet: true });
    if (r.code !== 0) die(2, `[pg-local] 재시작 실패: ${(r.err || r.out).trim().slice(0, 300)}`);
    say('[pg-local] 재시작했다');
    break;
  }
  case 'test':
    // 외부에서 준 URL 이 있으면 그것을 쓴다 — CI 서비스 컨테이너를 덮지 않는다.
    if (!process.env.TEN_SLOT_PG_URL) up(bin);
    runTests(bin, { restart: true });
    break;
  case 'test-no-restart':
    if (!process.env.TEN_SLOT_PG_URL) up(bin);
    runTests(bin, { restart: false });
    break;
  default:
    die(2, `[pg-local] 모르는 명령: ${cmd}\n           up · down · restart · test · test-no-restart · url`);
}
