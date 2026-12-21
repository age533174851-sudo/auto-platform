// scripts/test-cooldown-minutes-canon.mjs
//
// `/api/safety` action=set-cooldown 이 **걸지 못한 쿨다운을 「걸었다」고
// 적지 않는지**를 라우트를 실제로 돌려서 지킨다.
//
// 왜 모형이 아니라 라우트를 돌리는가: 결함이 라우트 한 줄(`parseInt`)과
// `lib/safety` 의 읽기(`until ? ... : false`)가 만나는 자리에 있었다.
// 둘 중 한쪽만 모형으로 바꾸면 그 만남이 사라진다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// `.mjs` 에는 `require` 가 없다. 라우트가 `crypto` 를 가져오므로 필요하다.
const nodeRequire = createRequire(import.meta.url);
const cache = new Map();

function resolveSpec(spec, fromFile) {
  let p;
  if (spec.startsWith('@/')) p = path.join(ROOT, 'src', spec.slice(2));
  else if (spec.startsWith('.')) p = path.resolve(path.dirname(fromFile), spec);
  else return null;
  for (const c of [p, `${p}.ts`, `${p}.tsx`, path.join(p, 'index.ts'), path.join(p, 'index.tsx')]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

/** 실제 Git 소스를 그대로 transpile 해서 불러온다 — 로직을 복제하지 않는다. */
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
    },
    fileName: file,
  }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const localRequire = (spec) => {
    if (spec === 'next/server') {
      return { NextResponse: { json: (b, i) => ({ __json: b, status: i?.status ?? 200 }) } };
    }
    const r = resolveSpec(spec, file);
    return r ? load(r) : nodeRequire(spec);
  };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', js);
  fn(localRequire, mod, mod.exports, file, path.dirname(file));
  cache.set(file, mod.exports);
  return mod.exports;
}

const route  = load(path.join(ROOT, 'src/app/api/safety/route.ts'));
const safety = load(path.join(ROOT, 'src/lib/safety/index.ts'));

let seq = 0;
function post(minutes, { user } = {}) {
  const uid = user ?? `cooldown-probe-${++seq}`;
  const headers = new Map([['x-user-id', uid]]);
  const body = { action: 'set-cooldown' };
  if (minutes !== undefined) body.minutes = minutes;
  return route.POST({
    url: 'http://local/api/safety',
    headers: { get: (k) => headers.get(String(k).toLowerCase()) ?? null },
    json: async () => body,
  }).then((res) => ({
    status: res.status,
    body: res.__json,
    uid,
    inCooldown: safety.isInCooldown(uid),
    remaining: safety.getCooldownRemaining(uid),
  }));
}

// ── 수로 읽히는 값: 지금처럼 걸린다 ────────────────────────────
for (const [label, input, want] of [
  ['수 30',        30,     30],
  ['문자열 "30"',  '30',   30],
  ['문자열 "1"',   '1',     1],
  ['상한 "1440"',  '1440', 1440],
]) {
  test(`set-cooldown — ${label} 은 ${want}분으로 걸린다`, async () => {
    const r = await post(input);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.minutes, want);
    assert.equal(r.inCooldown, true, '쿨다운이 실제로 걸려야 한다');
    assert.equal(r.remaining, want);
  });
}

// ── 수로 읽히지 않는 값: 걸지 않고, 걸었다고도 적지 않는다 ──────
for (const [label, input] of [
  ['글자 "abc"',      'abc'],
  ['boolean true',    true],
  ['객체 {}',         {}],
  ['배열 [30]',       [30]],
  ['16진 "0x10"',     '0x10'],
  ['뒤꼬리 "30abc"',  '30abc'],
  ['공백 " "',        ' '],
]) {
  test(`set-cooldown — ${label} 은 400 이고 쿨다운을 걸지 않는다`, async () => {
    const r = await post(input);
    assert.equal(r.status, 400, '읽지 못한 값으로 쿨다운을 걸면 안 된다');
    assert.equal(r.body.ok, undefined, '「걸었다」고 적으면 안 된다');
    assert.equal(r.body.error, 'minutes_unreadable');
    assert.match(r.body.message, /쿨다운을 걸지 않았습니다/);
    assert.equal(r.inCooldown, false);
    // **NaN 을 남기지 않는다** — 화면이 「NaN분 남음」을 적던 자리다.
    assert.equal(r.remaining, 0);
    assert.ok(Number.isFinite(r.remaining));
  });
}

// ── 범위 밖: 음수·0 이하·소수 ──────────────────────────────────
for (const [label, input] of [['음수 -5', -5], ['음수 "-30"', '-30'], ['소수 "30.5"', '30.5']]) {
  test(`set-cooldown — ${label} 은 400 이고 쿨다운을 걸지 않는다`, async () => {
    const r = await post(input);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'minutes_out_of_range');
    assert.equal(r.inCooldown, false, '과거 시각을 넣어 「쿨다운 없음」으로 만들면 안 된다');
    assert.equal(r.remaining, 0);
  });
}

// ── falsy 는 기존대로 기본 60분 (지금 동작하는 입력을 막지 않는다) ──
for (const [label, input] of [['보내지 않음', undefined], ['0', 0], ['빈 문자열', '']]) {
  test(`set-cooldown — ${label} 은 기존대로 60분`, async () => {
    const r = await post(input);
    assert.equal(r.status, 200);
    assert.equal(r.body.minutes, 60);
    assert.equal(r.inCooldown, true);
    assert.equal(r.remaining, 60);
  });
}

// ── 지수 표기는 **깎지 않고** 그대로 읽는다 ────────────────────
test('set-cooldown — "1e3" 은 1분이 아니라 1000분이다', async () => {
  // `parseInt('1e3')` 은 'e' 앞에서 끊겨 **1** 이었다. 1000분을 요청한
  // 사용자에게 1분을 걸어 놓고 「1분」이라 답했다.
  const r = await post('1e3');
  assert.equal(r.status, 200);
  assert.equal(r.body.minutes, 1000);
  assert.equal(r.remaining, 1000);
});

// ── 상한을 넘기면 깎되, **깎은 값을 적는다** ───────────────────
test('set-cooldown — 1440 을 넘으면 1440 으로 깎고 그 값을 응답한다', async () => {
  // 예전에는 `setCooldown(1440)` 을 하고 응답·감사 로그에는 보낸 값
  // (5000) 을 그대로 적었다 — 적힌 것과 걸린 것이 달랐다.
  const r = await post('5000');
  assert.equal(r.status, 200);
  assert.equal(r.body.minutes, 1440, '응답은 실제로 건 값이어야 한다');
  assert.equal(r.remaining, 1440);
});

// ── 소스 앵커: 이 자리에 parseInt 가 돌아오지 않는다 ───────────
test('set-cooldown — 라우트가 정본으로 읽는다 (parseInt 복귀 방지)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/app/api/safety/route.ts'), 'utf8');
  const stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.equal(
    /parseInt\s*\(\s*body\.minutes/.test(stripped), false,
    'body.minutes 를 parseInt 로 읽는 줄이 돌아왔다',
  );
  assert.ok(
    /positionAmountOrNull\s*\(\s*body\.minutes\s*\)/.test(stripped),
    '정본(positionAmountOrNull)으로 읽어야 한다',
  );
});

// `pathToFileURL` 은 쓰지 않지만 import 를 남기면 린트가 잡는다 — 쓰지 않으므로 제거 확인용
void pathToFileURL;
