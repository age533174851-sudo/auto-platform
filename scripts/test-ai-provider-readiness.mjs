// scripts/test-ai-provider-readiness.mjs
//
// **화면이 "사용 가능"이라고 적은 것을 실제로 부르면 거부당하고 있었다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 2026-12-02 운영 실측 (키 값은 읽지도 적지도 않았다 — HTTP 상태만 봤다):
//
//   GET  /api/ai/providers/status
//     openai: configured true · via "direct" · "OPENAI_API_KEY로 직접 연결"
//     message: "OpenAI · Claude · Gemini · Grok · Perplexity 사용 가능"
//
//   POST /api/strategies/parse   (같은 키)
//     "OpenAI 호출 실패 — fallback 사용 (openai_status_401)"
//
// `src/lib/ai/routing.ts` 맨 위의 주석이 이것을 경고하고 있었다:
// *"갈라지면 화면에는 'Grok 사용 가능'이라고 뜨는데 부르면 실패한다."*
// 그리고 이 라우트의 머리 주석은 *"키가 없어서 안 되는 것과 키는 있는데
// 모델이 실패하는 것 … 여기서 그 둘을 갈라 준다"* 고 약속했는데,
// `configured` 는 키가 있는지만 보고 `message` 에는 "사용 가능"을 적었다.
//
// 이 시험은 **가짜 키 하나**로 라우트를 실제로 호출한다. 제공자를 부르지
// 않으므로 돈이 들지 않고, 그래서 이 라우트가 할 수 있는 정직한 말은
// "키가 있다"까지다.
//
// `routing.test.ts` 가 순수 판정을 덮는다. 여기서 보는 것은 **배선**이다 —
// 라우트가 그 판정을 실제로 쓰는지. 이 저장소에서 가장 자주 난 고장이
// "만들어 놓고 배선을 안 함"이다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/ai/providers/status/route.ts';

const AI_ENV = [
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_API_KEY', 'GEMINI_API_KEY',
  'GOOGLE_API_KEY', 'GOOGLE_AI_API_KEY', 'GROK_API_KEY', 'XAI_API_KEY',
  'PERPLEXITY_API_KEY', 'OPENROUTER_API_KEY', 'AI_DEFAULT_PROVIDER',
  'AI_FALLBACK_PROVIDERS',
];

/**
 * 라우트를 그 자리에서 컴파일해 돌린다.
 *
 * `providers.ts` 는 Anthropic 공식 SDK 를 import 하므로 여기서는 그 모듈을
 * `routing.ts` 의 같은 이름들로 세운다 — `providers.ts` 가 하는 재수출과
 * 같은 묶음이다. 판정 자체는 실제 `routing.ts` 가 돈다.
 */
function loadRoute() {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name === '@/lib/ai/providers') return load(resolve(ROOT, 'src/lib/ai/routing.ts'));
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

/** 가짜 키만 넣고 라우트를 실제로 호출한다. 외부로 나가는 요청은 없다. */
async function status(env) {
  const saved = {};
  for (const k of AI_ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  try {
    const { GET } = loadRoute();
    const r = await GET({});
    return await r.json();
  } finally {
    for (const k of AI_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/** 운영과 같은 모양: 자기 키 하나(OpenAI) + OpenRouter 중계 */
const LIKE_PRODUCTION = {
  OPENAI_API_KEY: 'fixture-not-a-real-key',
  OPENROUTER_API_KEY: 'fixture-not-a-real-key',
};

test('★ 가짜 키 하나로도 "사용 가능"이라고 적던 것', async () => {
  const d = await status(LIKE_PRODUCTION);
  assert.ok(!d.message.includes('사용 가능'), d.message);
  assert.ok(d.message.includes('키 있음'), d.message);
  assert.ok(d.message.includes('UNKNOWN'), d.message);
});

test('★ 부른 적이 없으므로 "되는 것이 있는가"는 null 이다 — false 가 아니다', async () => {
  const d = await status(LIKE_PRODUCTION);
  assert.equal(d.anyVerified, null);
  assert.ok(typeof d.verifiedNote === 'string' && d.verifiedNote.includes('UNKNOWN'), d.verifiedNote);
});

test('제공자마다 키 있음과 준비 상태를 따로 적는다', async () => {
  const d = await status(LIKE_PRODUCTION);
  assert.equal(d.providers.length, 5);
  for (const p of d.providers) {
    assert.equal(p.keyPresent, true, p.id);
    assert.equal(p.readiness, 'KEY_PRESENT_UNVERIFIED', p.id);
    assert.ok(p.readinessLabel.includes('확인되지 않'), `${p.id}: ${p.readinessLabel}`);
  }
});

test('★ 죽은 자기 키가 중계를 막는다는 것을 그 제공자에만 적는다', async () => {
  const d = await status(LIKE_PRODUCTION);
  const by = Object.fromEntries(d.providers.map(p => [p.id, p]));
  assert.equal(by.openai.via, 'direct');
  assert.equal(by.openai.directBlocksRelay, true);
  assert.ok(by.openai.note.includes('401'), by.openai.note);
  for (const id of ['anthropic', 'gemini', 'grok', 'perplexity']) {
    assert.equal(by[id].via, 'openrouter', id);
    assert.equal(by[id].directBlocksRelay, false, id);
    assert.equal(by[id].note, '', id);
  }
});

test('키가 하나도 없으면 그 사실을 맨 앞에 두고 문구도 그대로다', async () => {
  const d = await status({});
  assert.equal(d.anyConfigured, false);
  assert.equal(d.message, 'AI 공급자 키가 하나도 없습니다. 뉴스 분석은 동작하지 않습니다.');
  for (const p of d.providers) {
    assert.equal(p.keyPresent, false, p.id);
    assert.equal(p.readiness, 'NO_KEY', p.id);
    assert.equal(p.directBlocksRelay, false, p.id);
  }
});

test('키 값은 응답 어디에도 담기지 않는다', async () => {
  const body = JSON.stringify(await status(LIKE_PRODUCTION));
  assert.ok(!body.includes('fixture-not-a-real-key'), '키 값이 응답에 담겼다');
  // 환경변수 *이름*은 무엇을 넣어야 하는지 알려 주므로 담겨도 된다.
  assert.ok(body.includes('OPENAI_API_KEY'), '어느 변수가 필요한지는 적어야 한다');
});

test('기존 필드를 깨지 않았다 — 화면이 읽던 이름은 그대로 있다', async () => {
  const d = await status(LIKE_PRODUCTION);
  for (const k of ['ok', 'anyConfigured', 'providers', 'openrouter', 'defaultProvider', 'defaultUsable', 'fallbacks', 'message']) {
    assert.ok(k in d, k);
  }
  for (const p of d.providers) {
    for (const k of ['id', 'label', 'configured', 'via', 'model', 'envVar', 'reason', 'isDefault']) {
      assert.ok(k in p, `${p.id}.${k}`);
    }
  }
});

test('라우트가 그 판정을 실제로 쓴다 — 배선 확인', () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  assert.match(src, /providerAvailability/);
  assert.match(src, /availabilityMessage\(/);
  // 문구가 라우트로 되돌아오면 경로가 둘이 된다.
  assert.ok(!/사용 가능`/.test(src), '라우트에 "사용 가능" 문구가 다시 생겼다');
});
