// scripts/test-strategy-prompt-parse.mjs
//
// **자연어로 적은 전략이 그 전략으로 저장되는가.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 왜 `scripts/` 인가
// ─────────────────
// `src/lib/**/*.test.ts` 는 `scripts/run-tests.mjs` 에 등록 줄이 필요하고
// 그 파일은 열린 PR 80개가 잡고 있다. 글롭으로 발견되는 이 자리는 등록
// 줄이 없어 충돌하지 않는다.
//
// 무엇이 RED 였나 (main 5c29f5d2 에서 라우트를 실제로 POST 해 측정)
// ────────────────────────────────────────────────────────────────
//   15분봉에서 RSI 30 이하면 매수   → timeframe '5m'   (`/5\s*분/` 이 '15분'을 먼저 집었다)
//   15분 봉 RSI 과매도 진입         → action 'sell'    ('과매도'의 '매도')
//   비트코인이 5% 하락하면 매수      → action 'sell'    ('하락'을 주문으로 읽었다)
//   익절 없이 손절 3%로 BTC 매수     → 익절 3%          (`[^0-9]*` 가 문장을 가로질러 손절 숫자를 집었다)
//   1,000만원으로 BTC 매수          → 10만원           (쉼표 때문에 '000만원' → 0 → 기본값)
//   0.5만원으로 BTC 매수            → 5만원            ('0.5'에서 '5'만 집었다)
//
// 여섯 건 **전부 경고 0건**이었다. 화면(`StrategyBuilderPage`)은
// `result.warnings` 를 그리므로, 경고가 비면 사용자는 바뀐 것을 알 수 없다.
//
// 그리고 모델 경로에는 검증이 한 줄도 없었다 — 돌려받은 JSON 을 그대로
// 펼쳐 `confidence: 0.85` 로 내보냈다. 이 엔진에 없는 지표가 와도,
// `conditions` 가 비어 있어도(= 영원히 발동하지 않는 전략) 통과했다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');

/** TS 를 그 자리에서 컴파일해 돌린다. 경계는 `next/server` 뿐이다. */
function loader() {
  const cache = new Map();
  return function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  };
}

const ROUTE = 'src/app/api/strategies/parse/route.ts';
const MODULE = 'src/lib/strategies/promptParse.ts';

/** 키 없이 라우트를 실제로 두드린다 — 결정적 경로가 돈다. */
async function ask(prompt) {
  const before = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const { POST } = loader()(resolve(ROOT, ROUTE));
    const r = await POST({ json: async () => ({ prompt }) });
    assert.equal(r.status, 200);
    return await r.json();
  } finally {
    if (before !== undefined) process.env.OPENAI_API_KEY = before;
  }
}

const mod = () => loader()(resolve(ROOT, MODULE));

// ─── 실측된 여섯 결함 ──────────────────────────────────────────

test('★ 15분봉이 5분봉으로 저장되지 않는다', async () => {
  for (const p of ['15분봉에서 RSI 30 이하면 매수', '15m 봉 BTC 매수', '15 분 봉 BTC 매수']) {
    const d = await ask(p);
    assert.equal(d.strategy.timeframe, '15m', p);
  }
});

test('봉 길이 일곱 가지가 전부 제 값으로 읽힌다', async () => {
  const cases = [['1분봉 BTC 매수','1m'],['5분봉 BTC 매수','5m'],['15분봉 BTC 매수','15m'],
    ['30분봉 BTC 매수','30m'],['1시간봉 BTC 매수','1h'],['4시간봉 BTC 매수','4h'],['일봉 BTC 매수','1d']];
  for (const [p, tf] of cases) assert.equal((await ask(p)).strategy.timeframe, tf, p);
});

test('★ 과매도는 매도 주문이 아니다', async () => {
  const d = await ask('15분 봉 RSI 과매도 진입');
  assert.equal(d.strategy.action, 'buy');
});

test('★ "하락하면 매수"는 매수다', async () => {
  for (const p of ['비트코인이 5% 하락하면 매수', '이더리움 하락장에서 분할 매수', 'BTC 떨어지면 매수']) {
    assert.equal((await ask(p)).strategy.action, 'buy', p);
  }
});

test('매도라고 적으면 매도다 — 수정이 매도를 못 읽게 만들지 않았다', async () => {
  for (const p of ['BTC RSI 70 이상이면 매도', 'BTC 숏 진입', 'ETH sell at rsi 70 이상']) {
    assert.equal((await ask(p)).strategy.action, 'sell', p);
  }
});

test('매수와 매도가 함께 적히면 뒤에 적힌 것을 쓰고 알린다', async () => {
  const d = await ask('BTC 매수 뒤 RSI 70 이상에서 매도');
  assert.equal(d.strategy.action, 'sell');
  assert.ok(d.warnings.some(w => w.includes('같이 적혀')), JSON.stringify(d.warnings));
});

test('★ 적지 않은 익절을 손절 숫자에서 만들지 않는다', async () => {
  const d = await ask('익절 없이 손절 3%로 BTC 매수');
  assert.equal(d.strategy.risk.stopLossPct, 3);
  assert.notEqual(d.strategy.risk.takeProfitPct, 3);
  assert.ok(d.warnings.some(w => w.includes('익절') && w.includes('기본')), JSON.stringify(d.warnings));
});

test('붙어 있는 익절·손절은 읽는다', async () => {
  const d = await ask('BTC 매수, 익절 7% 손절 2.5%');
  assert.equal(d.strategy.risk.takeProfitPct, 7);
  assert.equal(d.strategy.risk.stopLossPct, 2.5);
});

test('★ 쉼표와 소수점이 주문 금액을 100배·10배 틀리게 만들지 않는다', async () => {
  assert.equal((await ask('1,000만원으로 BTC 매수')).strategy.order.amount, 10_000_000);
  assert.equal((await ask('0.5만원으로 BTC 매수')).strategy.order.amount, 5_000);
  assert.equal((await ask('30만원으로 BTC 매수')).strategy.order.amount, 300_000);
  assert.equal((await ask('50000원으로 BTC 매수')).strategy.order.amount, 50_000);
  assert.equal((await ask('1억원으로 BTC 매수')).strategy.order.amount, 100_000_000);
});

test('★ 메운 값은 전부 경고로 나간다 — 조용히 바뀌지 않는다', async () => {
  const d = await ask('그냥 적당히 돌려줘');
  for (const must of ['종목', '봉', '조건', '금액', '익절', '손절']) {
    assert.ok(d.warnings.some(w => w.includes(must)), `${must} 경고 없음: ${JSON.stringify(d.warnings)}`);
  }
  assert.ok(d.confidence < 0.5, String(d.confidence));
});

test('전부 적어 주면 경고가 줄고 신뢰도가 올라간다', async () => {
  const d = await ask('15분봉 비트코인 RSI 30 이하면 30만원 매수, 익절 5% 손절 2%');
  assert.equal(d.strategy.timeframe, '15m');
  assert.equal(d.strategy.asset, 'BTC');
  assert.equal(d.strategy.order.amount, 300_000);
  assert.deepEqual(d.strategy.conditions, [{ indicator: 'RSI', operator: '<=', value: 30 }]);
  assert.equal(d.warnings.length, 0, JSON.stringify(d.warnings));
  assert.equal(d.confidence, 0.75);
});

test('호가 통화가 붙은 심볼도 종목으로 읽는다', async () => {
  for (const [p, a] of [['ADAUSDT 매수','ADA'],['BTCUSDT 15분봉 매수','BTC'],['ETH/KRW 매수','ETH']]) {
    const d = await ask(p);
    assert.equal(d.strategy.asset, a, p);
    assert.ok(!d.warnings.some(w => w.includes('종목을 못 찾아')), `${p}: ${JSON.stringify(d.warnings)}`);
  }
});

test('서버만 정하는 필드는 모델이 무엇을 보내도 서버 값이다', async () => {
  const d = await ask('BTC 매수');
  assert.equal(d.strategy.enabled, false);
  assert.equal(d.strategy.mode, 'paper');
  assert.equal(d.strategy.source, 'ai');
  assert.equal(d.strategy.prompt, 'BTC 매수');
});

// ─── 모델 경로 — 검증이 생겼다 ─────────────────────────────────

test('★ 모델이 준 모르는 지표는 버리고 알린다', () => {
  const { reconcileParsed } = mod();
  const r = reconcileParsed({
    asset: 'BTC', market: 'crypto', timeframe: '1h', action: 'buy',
    conditions: [{ indicator: 'SuperTrend', operator: '<=', value: 1 }],
    order: { type: 'market', amount: 100000, currency: 'KRW' },
    risk: { takeProfitPct: 5, stopLossPct: 2 },
  }, '1시간봉 BTC 매수');
  assert.ok(r.warnings.some(w => w.includes('SuperTrend')), JSON.stringify(r.warnings));
  assert.ok(r.strategy.conditions.every(c => c.indicator !== 'SuperTrend'));
  assert.ok(r.confidence < 0.85);
});

test('★ 조건이 빈 전략을 통과시키지 않는다 — 발동하지 않는 전략이다', () => {
  const { reconcileParsed } = mod();
  const r = reconcileParsed({
    asset: 'BTC', market: 'crypto', timeframe: '1h', action: 'buy', conditions: [],
    order: { type: 'market', amount: 100000, currency: 'KRW' },
    risk: { takeProfitPct: 5, stopLossPct: 2 },
  }, '1시간봉 BTC 매수');
  assert.ok(r.strategy.conditions.length > 0);
  assert.ok(r.warnings.some(w => w.includes('발동하지 않')), JSON.stringify(r.warnings));
});

test('★ 모델이 준 없는 봉·시장·방향은 쓰지 않는다', () => {
  const { reconcileParsed } = mod();
  const r = reconcileParsed({
    asset: 'BTC', market: 'metals', timeframe: '2h', action: 'hodl',
    conditions: [{ indicator: 'RSI', operator: '<=', value: 30 }],
    order: { type: 'market', amount: 100000, currency: 'KRW' },
    risk: { takeProfitPct: 5, stopLossPct: 2 },
  }, '15분봉 BTC 매수');
  assert.equal(r.strategy.timeframe, '15m');
  assert.equal(r.strategy.market, 'crypto');
  assert.equal(r.strategy.action, 'buy');
  for (const bad of ['2h', 'metals', 'hodl']) {
    assert.ok(r.warnings.some(w => w.includes(bad)), `${bad}: ${JSON.stringify(r.warnings)}`);
  }
});

test('★ 모델이 준 못 읽을 금액·익절을 그대로 쓰지 않는다', () => {
  const { reconcileParsed } = mod();
  const r = reconcileParsed({
    asset: 'BTC', market: 'crypto', timeframe: '1h', action: 'buy',
    conditions: [{ indicator: 'RSI', operator: '<=', value: 30 }],
    order: { type: 'market', amount: 'NaN', currency: 'KRW' },
    risk: { takeProfitPct: null, stopLossPct: -3 },
  }, '30만원으로 BTC 매수, 익절 6% 손절 1%');
  assert.equal(r.strategy.order.amount, 300_000);
  assert.equal(r.strategy.risk.takeProfitPct, 6);
  assert.equal(r.strategy.risk.stopLossPct, 1);
  assert.equal(r.warnings.length, 3, JSON.stringify(r.warnings));
});

test('★ 문장에서도 못 찾았으면 "기본값"이라고 적는다 — 읽은 값이라고 적지 않는다', () => {
  const { reconcileParsed } = mod();
  const r = reconcileParsed({ asset: 'BTC', conditions: [{ indicator: 'RSI', operator: '<=', value: 30 }] }, 'BTC');
  assert.ok(r.warnings.some(w => w.includes('문장에서도 못 찾아')), JSON.stringify(r.warnings));
  assert.ok(r.confidence <= 0.45, String(r.confidence));
});

test('모델이 제대로 주면 아무것도 버리지 않고 신뢰도가 0.85다', () => {
  const { reconcileParsed } = mod();
  const r = reconcileParsed({
    name: '내 전략', asset: 'ETH', market: 'crypto', timeframe: '4h', action: 'sell',
    conditions: [{ indicator: 'MACD', operator: 'dead_cross' }, { indicator: 'RSI', operator: '>=', value: 70, period: 14 }],
    order: { type: 'market', amount: 250000, currency: 'KRW' },
    risk: { takeProfitPct: 4, stopLossPct: 1.5, maxDailyLossPct: 8 },
  }, '4시간봉 이더리움 MACD 데드크로스에 25만원 매도, 익절 4% 손절 1.5%');
  assert.deepEqual(r.warnings, []);
  assert.equal(r.confidence, 0.85);
  assert.equal(r.strategy.name, '내 전략');
  assert.equal(r.strategy.conditions.length, 2);
  assert.equal(r.strategy.risk.maxDailyLossPct, 8);
});

test('어휘 목록은 types.ts 의 라벨 표에서 온다 — 손으로 베낀 사본이 아니다', () => {
  const m = mod();
  const t = loader()(resolve(ROOT, 'src/lib/strategies/types.ts'));
  assert.deepEqual(m.INDICATORS, Object.keys(t.INDICATOR_LABEL));
  assert.deepEqual(m.OPERATORS, Object.keys(t.OPERATOR_LABEL));
  assert.deepEqual(m.TIMEFRAMES, Object.keys(t.TIMEFRAME_LABEL));
  assert.deepEqual(m.MARKETS, Object.keys(t.MARKET_LABEL));
});

test('라우트가 그 모듈을 실제로 쓴다 — 배선 확인', () => {
  const src = readFileSync(resolve(ROOT, ROUTE), 'utf8');
  assert.match(src, /from '@\/lib\/strategies\/promptParse'/);
  assert.match(src, /reconcileParsed\(/);
  assert.match(src, /parseStrategyPrompt\(/);
  // 판단이 라우트로 되돌아오지 않았는지 — 봉 정규식이 라우트에 다시 생기면 경로가 둘이 된다.
  assert.ok(!/15\s*\\s\*분/.test(src), '라우트에 봉 정규식이 다시 생겼다');
});

// ─── 기준값을 수로 읽는다 (main b1032e91 에서 평가기를 실제로 돌려 측정) ───
//
//   `{ indicator:'RSI', operator:'>=', value:'70' }` · RSI 35
//     → 저장된 값 `"70"` (글자) · 경고 0건
//     → 평가기: `expected ">= 30"` · **PASS** — 진입이 열렸다
//   같은 조건의 값을 수 `70` 으로 주면
//     → `expected ">= 70"` · FAIL — 이것이 사용자가 적은 조건이다
//
// 모델은 JSON 숫자를 글자로 돌려주는 일이 흔하다. 평가기는
// `typeof value === 'number'` 만 쓰므로, 글자로 온 수는 **지표별 기본
// 임계값으로 조용히 갈아치워졌다.**

const engine = () => loader()(resolve(ROOT, 'src/lib/autotrade/engine.ts'));

/** 모델이 준 조건 하나를 실제 평가기에 먹인다 — 저장까지가 아니라 판정까지 본다. */
function judge(value, snap) {
  const { reconcileParsed } = mod();
  const r = reconcileParsed({
    asset: 'BTC', market: 'crypto', timeframe: '1h', action: 'buy',
    conditions: [{ indicator: 'RSI', operator: '>=', value }],
    order: { type: 'market', amount: 100000, currency: 'KRW' },
    risk: { takeProfitPct: 5, stopLossPct: 2 },
  }, 'RSI 70 이상이면 비트코인 매수, 1시간봉, 10만원, 익절 5% 손절 2%');
  const cond = r.strategy.conditions[0];
  return { cond, warnings: r.warnings, ev: engine().evaluateCondition(cond, snap) };
}

test('★ 글자로 온 기준값이 조건을 느슨하게 만들지 않는다 — 평가기까지 확인', () => {
  const snap = { rsi: 35, currentPrice: 100 };
  const got = judge('70', snap);
  assert.equal(got.cond.value, 70);
  assert.equal(typeof got.cond.value, 'number');
  assert.equal(got.ev.expected, '>= 70', JSON.stringify(got.ev));
  assert.equal(got.ev.pass, false, 'RSI 35 는 70 이상이 아니다');

  // 수로 준 것과 글자로 준 것의 판정이 같아야 한다 — 같은 조건이다.
  const asNumber = judge(70, snap);
  assert.deepEqual(got.cond, asNumber.cond);
  assert.equal(got.ev.pass, asNumber.ev.pass);
  assert.equal(got.ev.expected, asNumber.ev.expected);
});

test('사람이 적는 꼴을 읽는다 — 앞뒤 공백 · 자릿쉼표 · 퍼센트 기호 · 음수 · 0', () => {
  const cases = [[' 70 ', 70], ['70.5', 70.5], ['1,000', 1000], ['70%', 70], ['70％', 70],
    ['-3', -3], ['0', 0], ['+5', 5], ['.5', 0.5]];
  for (const [given, want] of cases) {
    const { cond, warnings } = judge(given, { rsi: 35, currentPrice: 100 });
    assert.equal(cond.value, want, `${given} → ${want}`);
    assert.ok(!warnings.some(w => w.includes('기준값')), `${given}: ${JSON.stringify(warnings)}`);
  }
});

test('★ 수로 못 읽은 기준값은 비우고 경고에 적는다 — 통과로 적지 않는다', () => {
  for (const bad of ['abc', '', '   ', '0x1f', '1e3', 'NaN', true, {}, [], Infinity, NaN]) {
    const { cond, warnings } = judge(bad, { rsi: 35, currentPrice: 100 });
    assert.equal(cond.value, undefined, `${JSON.stringify(bad)} 를 값으로 남겼다`);
    assert.ok(warnings.some(w => w.includes('기준값')),
      `${JSON.stringify(bad)}: 경고가 없다 — ${JSON.stringify(warnings)}`);
  }
  // `null` · 없음은 "모델이 값을 안 준 것" 이라 기준값 경고를 붙이지 않는다.
  for (const none of [null, undefined]) {
    const { warnings } = judge(none, { rsi: 35, currentPrice: 100 });
    assert.ok(!warnings.some(w => w.includes('기준값')), JSON.stringify(warnings));
  }
});

test('기준값을 수로 읽는 자리는 하나다 — 베낀 사본이 아니라 그 파일을 쓴다', () => {
  const { conditionThreshold } = loader()(resolve(ROOT, 'src/lib/strategies/conditionValue.ts'));
  assert.equal(conditionThreshold('70'), 70);
  assert.equal(conditionThreshold('1,000'), 1000);
  assert.equal(conditionThreshold(0), 0);
  assert.equal(conditionThreshold(-3.5), -3.5);
  assert.equal(conditionThreshold('abc'), null);
  assert.equal(conditionThreshold(NaN), null);
  assert.equal(conditionThreshold(undefined), null);
  const src = readFileSync(resolve(ROOT, MODULE), 'utf8');
  assert.match(src, /from '\.\/conditionValue'/);
  assert.match(src, /conditionThreshold\(/);
  // 판정이 이 모듈로 되돌아오지 않았는지 — 문자열 통과 분기가 다시 생기면 경로가 둘이 된다.
  assert.ok(!/typeof cc\.value === 'string'/.test(src), '문자열 통과 분기가 다시 생겼다');
});
