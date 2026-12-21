// scripts/test-paper-risk-gate-canon.mjs
//
// **읽지 못한 오늘 손익을 「한도 안」으로 적지 않는다.**
//
// `canOpenNewPosition()` 의 세 번째 관문(하루 최대 손실)은 브라우저 저장소의
// `tg_day_pnl` 을 읽는다. 예전에는 `+(getItem(...) || '0')` 이었고, 단항 `+` 는
// **읽지 못한 것과 0 을 구분하지 않는다**:
//
//   +'abc'  → NaN  → `NaN < -한도` 는 false → 관문이 조용히 열린다
//   +'NaN'  → NaN  → 같다. 그리고 이 값은 **이 파일이 직접 쓴다** —
//                    `recordDailyPnL` 이 `String(dayPnL)` 로 적으므로 손익 한 번이
//                    NaN 이면 저장값이 `"NaN"` 이 되고, 그 뒤 `NaN += pnl` 도 NaN
//                    이라 **그날 이후로 영영 안 걸린다**
//   +'0x10' → 16   → 손실이 이익으로 읽혀 역시 안 걸린다
//   +''     → 0    → `|| '0'` 이 먼저 집어삼킨다
//
// 여기서 보는 것은 "한도를 몇 %로 할까"가 아니라 **모르는 것을 통과로 적는가**다.
// 날짜 칸이 오늘인데 손익을 읽지 못하면 막아야 한다 —
// 오늘 얼마를 잃었는지 모르는 채로 "한도 안이다"라고 쓸 수는 없다.
//
// 날짜 칸이 오늘이 아니면 오늘 기록이 없는 것이고, 그때 통과는 맞다. 그것까지
// 막으면 날짜가 바뀔 때마다 계좌가 멈춘다.
//
// 실제 라우트/모듈을 그대로 컴파일해서 돌린다 — 로직을 베껴 적지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const ts = require_('typescript');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

const cache = new Map();
function load(rel) {
  const abs = path.resolve(ROOT, rel);
  if (cache.has(abs)) return cache.get(abs).exports;
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: abs,
  }).outputText;
  const module = { exports: {} };
  cache.set(abs, module);
  const req = (spec) => {
    if (spec.startsWith('@/')) return load('src/' + spec.slice(2) + '.ts');
    if (spec.startsWith('.')) {
      const base = path.resolve(path.dirname(abs), spec);
      for (const ext of ['.ts', '.tsx', '/index.ts']) if (fs.existsSync(base + ext)) return load(path.relative(ROOT, base + ext));
      if (fs.existsSync(base)) return load(path.relative(ROOT, base));
    }
    return require_(spec);
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(req, module, module.exports, abs, path.dirname(abs));
  return module.exports;
}

// ── 브라우저 저장소 흉내 ─────────────────────────────
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = { localStorage: globalThis.localStorage };

const S = load('src/lib/autotrade/store.ts');

const SEED = 10_000_000;            // 기본 시드 (canOpenNewPosition 의 기본 인자)
const LIMIT_PCT = 5;                // DEFAULT_RISK_LIMITS.maxDailyLossPct
const LIMIT_KRW = SEED * LIMIT_PCT / 100;   // 500,000
const TODAY = () => new Date().toDateString();
const DATE_K = 'tg_day_pnl_date';
const PNL_K  = 'tg_day_pnl';

function reset({ dayKey = null, dayPnl = null } = {}) {
  store.clear();
  // 포지션 0 · 노출 0 → 관문 ①(동시 포지션)·②(총 노출)는 통과한다.
  // 이 시험이 보는 것은 관문 ③ 하나다.
  store.set('tg_paper_balance_v1', JSON.stringify({ krw: SEED, positions: {}, totalPnL: 0 }));
  if (dayKey !== null) store.set(DATE_K, dayKey);
  if (dayPnl !== null) store.set(PNL_K, dayPnl);
}

// ══ ① 기본값이 맞는지부터 ══
test('기본 한도는 5% 이고 기본 시드는 1000만원이다 (아래 수치의 근거)', () => {
  assert.equal(S.DEFAULT_RISK_LIMITS.maxDailyLossPct, LIMIT_PCT);
  reset();
  assert.equal(S.canOpenNewPosition(SEED).allowed, true, '기록이 없으면 통과여야 한다');
});

// ══ ② 읽은 수로는 한도대로 판정한다 ══
for (const [label, raw, expectAllowed] of [
  ['한도 안 — -400,000',                 '-400000', true],
  ['한도 경계 바로 안 — -499,999',       '-499999', true],
  ['한도 정확히 — -500,000 (초과 아님)',  '-500000', true],
  ['한도 넘김 — -500,001',               '-500001', false],
  ['크게 넘김 — -9,000,000',             '-9000000', false],
  ['이익 — +300,000',                     '300000',  true],
  ['0 — 손익 없음',                        '0',       true],
]) {
  test(`읽은 수는 한도대로 판정한다: ${label}`, () => {
    reset({ dayKey: TODAY(), dayPnl: raw });
    const r = S.canOpenNewPosition(SEED);
    assert.equal(r.allowed, expectAllowed, `${label} → allowed=${r.allowed} (${r.reason ?? ''})`);
    if (!expectAllowed) assert.match(r.reason, /하루 최대 손실 한도 도달/);
  });
}

// ══ ③ 읽지 못한 값은 통과가 아니다 (이 시험의 핵심) ══
for (const [label, raw] of [
  ['수가 아닌 글자',                      'abc'],
  ['String(NaN) — 이 파일이 직접 쓰던 값', 'NaN'],
  ['16진수 글자',                          '0x10'],
  ['2진수 글자',                           '0b1010'],
  ['유한하지 않음',                        '-9e999'],
  ['빈 칸',                                ''],
  ['공백만',                               '   '],
  ['숫자 뒤 쓰레기',                       '-500001abc'],
]) {
  test(`읽지 못한 오늘 손익은 막는다: ${label}`, () => {
    reset({ dayKey: TODAY(), dayPnl: raw });
    const r = S.canOpenNewPosition(SEED);
    assert.equal(r.allowed, false, `${label} 이 통과했다 — 관문이 열렸다`);
    assert.match(r.reason, /오늘 실현손익을 읽지 못했습니다/);
    // 못 읽은 것을 "한도 도달"이라고 적지도 않는다 — 사유가 서로 달라야 한다
    assert.doesNotMatch(r.reason, /한도 도달/);
  });
}

// ══ ④ 날짜가 오늘이 아니면 오늘 기록이 없는 것이다 ══
test('어제 날짜 칸은 오늘 기록이 아니다 — 큰 손실이어도 통과한다', () => {
  reset({ dayKey: 'Tue Dec 15 2026', dayPnl: '-9000000' });
  assert.equal(S.canOpenNewPosition(SEED).allowed, true);
});
test('어제 날짜 칸이면 손익을 읽지 못해도 통과한다 — 날짜가 바뀔 때마다 멈추지 않는다', () => {
  reset({ dayKey: 'Tue Dec 15 2026', dayPnl: 'abc' });
  assert.equal(S.canOpenNewPosition(SEED).allowed, true);
});
test('날짜 칸이 아예 없으면 통과한다', () => {
  reset({ dayPnl: '-9000000' });
  assert.equal(S.canOpenNewPosition(SEED).allowed, true, '날짜 없이 손익만 있는 것은 오늘 기록이 아니다');
});

// ══ ⑤ 쓰기: 수가 아닌 손익으로 장부를 덮지 않는다 ══
test('날짜 조회 예외는 새 날짜가 아니다 — 손실 한도를 확인하지 못하면 막는다', () => {
  reset({ dayKey: TODAY(), dayPnl: '-9000000' });
  const getItem = localStorage.getItem;
  localStorage.getItem = (key) => {
    if (key === DATE_K) throw new Error('synthetic storage read failure');
    return getItem(key);
  };
  try {
    const result = S.canOpenNewPosition(SEED);
    assert.equal(result.allowed, false);
    assert.match(result.reason, /날짜를 읽지 못했습니다/);
    assert.equal(store.get(PNL_K), '-9000000');
  } finally { localStorage.getItem = getItem; }
});

test('NaN 손익은 적지 않는다 — "NaN" 이 저장되면 그 뒤가 전부 NaN 이 된다', () => {
  reset();
  S.recordDailyPnL('MOCK', -100000);
  assert.equal(store.get(PNL_K), '-100000');
  S.recordDailyPnL('MOCK', NaN);
  assert.equal(store.get(PNL_K), '-100000', 'NaN 이 누계를 덮었다');
});
test('기존 MOCK 청산은 오늘 손익을 기록하고 다음 신규 진입 관문에 반영된다', () => {
  reset();
  store.set('tg_paper_balance_v1', JSON.stringify({
    krw: SEED, positions: { btc: { qty: 100, avgPrice: 20000, side: 'LONG' } }, totalPnL: 0,
  }));
  const closed = S.closePaperPosition('MOCK', 'btc', 10000);
  assert.equal(closed.ok, true);
  assert.equal(closed.pnl, -1000000);
  assert.equal(store.get(PNL_K), '-1000000');
  assert.equal(store.get(DATE_K), TODAY());
  assert.equal(S.canOpenNewPosition(SEED).allowed, false);
});
test('Infinity 손익도 적지 않는다', () => {
  reset();
  S.recordDailyPnL('MOCK', -100000);
  S.recordDailyPnL('MOCK', Infinity);
  assert.equal(store.get(PNL_K), '-100000');
});
test('정상 손익은 그대로 쌓인다', () => {
  reset();
  S.recordDailyPnL('MOCK', -100000);
  S.recordDailyPnL('MOCK', -250000);
  assert.equal(store.get(PNL_K), '-350000');
  assert.equal(store.get(DATE_K), TODAY());
});
test('오늘 칸인데 저장값을 읽지 못하면 0으로 덮지 않는다 — 오늘 잃은 것이 사라진다', () => {
  reset({ dayKey: TODAY(), dayPnl: 'NaN' });
  S.recordDailyPnL('MOCK', -100000);
  assert.equal(store.get(PNL_K), 'NaN', '읽지 못한 누계를 -100000 으로 덮어썼다');
  // 그리고 관문은 그 상태를 통과로 적지 않는다
  reset({ dayKey: TODAY(), dayPnl: 'NaN' });
  assert.equal(S.canOpenNewPosition(SEED).allowed, false);
});
test('어제 칸이면 0에서 다시 시작한다', () => {
  reset({ dayKey: 'Tue Dec 15 2026', dayPnl: '-9000000' });
  S.recordDailyPnL('MOCK', -100000);
  assert.equal(store.get(PNL_K), '-100000');
  assert.equal(store.get(DATE_K), TODAY());
});
test('MOCK 이 아니면 실현손익도 쌓지 않는다 (기존 계약 유지)', () => {
  for (const env of ['TESTNET', 'LIVE', 'UNKNOWN']) {
    reset();
    S.recordDailyPnL(env, -100000);
    assert.equal(store.has(PNL_K), false, `${env} 가 연습 장부를 건드렸다`);
  }
});

// ══ ⑥ 정본을 쓴다 — 지역 사본으로 되돌아가지 않는다 ══
test('이 관문은 수 읽기 정본 하나를 쓴다', () => {
  const src = fs.readFileSync(path.resolve(ROOT, 'src/lib/autotrade/store.ts'), 'utf8');
  assert.match(src, /import \{ positionAmountOrNull \} from '@\/lib\/engine\/closeEvidence'/);
  // 읽기 1 + 쓰기 2(인자 · 직전 누계) = 3 자리
  const n = (src.match(/positionAmountOrNull\(/g) || []).length;
  assert.equal(n, 3, `정본 호출이 ${n} 자리다 — 3 이어야 한다. `
    + '늘어난 것은 관문이 늘어난 것이니 이 수를 올린다. '
    + '줄었으면 그 자리가 정본을 떠난 것이고, 그때는 이 수를 내리지 말고 떠난 자리를 되돌린다.');
  // 단항 + 로 저장값을 읽던 옛 모양이 **코드로** 돌아오지 않았는지.
  // 주석은 옛 모양을 일부러 인용하므로 주석 줄은 빼고 본다 — 그러지 않으면
  // "왜 고쳤는지 적어 둔 것" 때문에 시험이 실패한다(실제로 한 번 실패했다).
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.doesNotMatch(code, /\+\(localStorage\.getItem\('tg_day_pnl'\)/);
  assert.doesNotMatch(code, /\+\(window\.localStorage\.getItem\(DAY_PNL_KEY\)/);
});
