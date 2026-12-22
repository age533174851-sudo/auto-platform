// scripts/test-geoip-header-decode.mjs
//
// **서버가 만들지 않은 헤더 한 글자가 로그인 세션 기록을 500 으로 만들었다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// main c4c1ae1e 에서 `geoFromHeaders` 를 그대로 돌려 확인한 것:
//
//   cf-ipcity: '%'          → URIError: URI malformed   (던진다)
//   cf-ipcity: 'Seoul%'     → URIError: URI malformed
//   cf-ipcity: '%E0%A4%A'   → URIError: URI malformed
//
// 유일한 호출부 `/api/auth/session-log` 의 POST 는 `resolveGeoIP` 를
// try 밖에서 부른다(그 함수 안의 try 는 `req.json()` 하나뿐이다). 그래서
// 던진 URIError 가 라우트를 뚫고 나가 **그 회차의 세션이 기록되지 않는다.**
//
// `x-vercel-ip-city` 는 Vercel 이 인코딩해서 넣지만 `cf-ipcity` 는
// Cloudflare 뒤가 아니면 **클라이언트가 그대로 정한다.** 그래서 이것은
// 신뢰 경계에서의 파싱이고, 못 읽은 것을 지어내는 대신 **받은 글자 그대로**
// 쓰는 것이 맞다 — 도시는 판정이 아니라 꼬리표다.
//
// 이 시험은 ①깨진 escape 가 던지지 않는지 ②제대로 인코딩된 값이 **계속**
// 디코딩되는지(거짓 회귀) ③안 온 헤더를 지어내지 않는지를 본다.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const cache = new Map();
const pick = (b) => existsSync(b + '.ts') ? b + '.ts' : b + '/index.ts';
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(readFileSync(file, 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const r = (s) => s.startsWith('@/') ? load(pick(resolve(ROOT, 'src', s.slice(2))))
    : s.startsWith('.') ? load(pick(resolve(dirname(file), s))) : require(s);
  new Function('require', 'module', 'exports', '__dirname', js)(r, mod, mod.exports, dirname(file));
  cache.set(file, mod.exports);
  return mod.exports;
}

const { geoFromHeaders } = load(resolve(ROOT, 'src/lib/auth/geoip.ts'));

/** 깨진 퍼센트 escape — 예전에는 전부 URIError 를 던졌다 */
const MALFORMED = ['%', 'Seoul%', '%E0%A4%A', '%zz', 'Seoul%2', '100%'];

test('깨진 퍼센트 escape 가 던지지 않는다 — 받은 글자 그대로 쓴다', () => {
  for (const v of MALFORMED) {
    for (const h of ['x-vercel-ip-city', 'cf-ipcity']) {
      const got = geoFromHeaders(new Headers({ [h]: v }));
      assert.equal(got.city, v, `${h}: ${v} — 글자가 바뀌었다`);
    }
  }
});

test('제대로 인코딩된 값은 계속 디코딩된다 — 거짓 회귀가 아니다', () => {
  const pairs = [
    ['Seongnam-si%2C', 'Seongnam-si,'],
    ['%EC%84%9C%EC%9A%B8', '서울'],
    ['New%20York', 'New York'],
    ['Seoul', 'Seoul'],
  ];
  for (const [raw, want] of pairs) {
    assert.equal(geoFromHeaders(new Headers({ 'x-vercel-ip-city': raw })).city, want, raw);
  }
});

test('안 온 헤더를 지어내지 않는다', () => {
  const none = geoFromHeaders(new Headers({}));
  assert.equal(none.country, null);
  assert.equal(none.city, null);
  // 빈 문자열도 도시가 아니다
  assert.equal(geoFromHeaders(new Headers({ 'cf-ipcity': '' })).city, null);
});

test('나라는 두 공급원 중 있는 쪽을 쓴다 (디코딩 대상이 아니다)', () => {
  assert.equal(geoFromHeaders(new Headers({ 'cf-ipcountry': 'KR' })).country, 'KR');
  assert.equal(geoFromHeaders(new Headers({ 'x-vercel-ip-country': 'US', 'cf-ipcountry': 'KR' })).country, 'US');
});
