// src/lib/ui/display.test.ts
//
// 화면에 실제로 떴던 네 가지를 못 박는다:
//   `0.00000000 USDT` · 반복되는 '확인 불가' · `내 원본 v1 (v1)` · 긴 빨간 박스
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, eq, assert } from '../../test/harness';
import {
  shownValue, moneyText, pnlText, qtyText, pctText, digitsFor,
  strategyLabel, noticeOf, splitNotice, topNotice, numOrNull,
  liquidationShown,
  UNKNOWN_TEXT, UNKNOWN_LABEL, HEADLINE_MAX,
} from './display';

export function runDisplayTests() {
  console.log('\n🧪 표시 계층 — 숫자·상태·이름을 한 곳에서 정한다');

  // ══ ① 0은 0이다 ══
  test('잔고 0은 0 USDT다 — 0.00000000이 아니다', () => {
    eq(moneyText(0).text, '0 USDT');
  });

  test('0에 소수 자릿수를 붙이지 않는다', () => {
    eq(digitsFor(0, 'money'), 0);
    eq(digitsFor(0, 'qty'), 0);
  });

  test('보통 금액은 두 자리다', () => {
    eq(moneyText(10000).text, '10,000.00 USDT');
    eq(moneyText(1234.5678).text, '1,234.57 USDT');
  });

  test('아주 작은 값에만 자릿수를 늘린다 — 크기가 자릿수를 정한다', () => {
    assert(moneyText(0.00001234).text.startsWith('0.0000123'), moneyText(0.00001234).text);
    eq(moneyText(0.5).text, '0.50 USDT');
  });

  // ══ ② 모르는 것은 0이 아니다 ══
  test('null·빈 문자열·NaN은 값이 아니다', () => {
    for (const bad of [null, undefined, '', NaN, Infinity, 'abc']) {
      eq(numOrNull(bad), null, `${String(bad)}`);
      eq(shownValue(bad, 'money').known, false);
    }
  });

  test('모르는 값은 0으로 적히지 않는다', () => {
    const s = moneyText(null);
    eq(s.text, UNKNOWN_TEXT);
    eq(s.known, false);
    assert(!s.text.includes('0'), `0이 새어 나왔다 — ${s.text}`);
  });

  test('문장 자리에서는 확인 불가라고 쓴다', () => {
    eq(shownValue(null, 'money', { unknownText: UNKNOWN_LABEL }).text, '확인 불가');
  });

  test('true/false를 숫자로 읽지 않는다', () => {
    eq(numOrNull(true), null);
    eq(numOrNull(false), null);
  });

  // ══ ③ 손익은 부호와 색이 값에서 나온다 ══
  test('이익은 +와 good, 손실은 −와 bad다', () => {
    const up = pnlText(12.5); const down = pnlText(-12.5);
    eq(up.text, '+12.50 USDT'); eq(up.tone, 'good');
    eq(down.text, '−12.50 USDT'); eq(down.tone, 'bad');
  });

  test('손익 0은 부호도 색도 없다 — 이겼다고도 졌다고도 하지 않는다', () => {
    const z = pnlText(0);
    eq(z.text, '0 USDT');
    eq(z.tone, 'muted');
  });

  test('음수 부호는 하이픈이 아니다 — 빈칸 표시와 헷갈리지 않게', () => {
    assert(!pnlText(-1).text.includes('-'), pnlText(-1).text);
    eq(UNKNOWN_TEXT, '—');
  });

  // ══ ④ 수량 ══
  test('수량 0은 0이다', () => { eq(qtyText(0).text, '0'); });
  test('작은 수량은 유효한 자리까지 보여 준다', () => {
    assert(qtyText(0.00012345).text.length > 4, qtyText(0.00012345).text);
    eq(qtyText(1.5).text, '1.5000');
  });

  // ══ ⑤ 퍼센트·건수 ══
  test('퍼센트와 건수는 단위가 붙는다', () => {
    eq(pctText(12.345).text, '12.35%');
    eq(pctText(5, true).text, '+5.00%');
    eq(shownValue(3, 'count').text, '3건');
  });

  // ══ ⑥ 내 원본 v1 (v1) ══
  test('이름이 이미 버전을 말하면 다시 붙이지 않는다', () => {
    eq(strategyLabel({ name: '내 원본 v1', version: 1 }), '내 원본 v1');
    eq(strategyLabel({ name: '내 원본 v1', version: 'v1' }), '내 원본 v1');
  });

  test('이름에 버전이 없으면 붙인다', () => {
    eq(strategyLabel({ name: '스캘핑', version: 2 }), '스캘핑 (v2)');
  });

  test('다른 버전이면 붙인다 — 겹칠 때만 생략한다', () => {
    eq(strategyLabel({ name: '내 원본 v1', version: 2 }), '내 원본 v1 (v2)');
  });

  test('버전이 없으면 이름만 쓴다', () => {
    eq(strategyLabel({ name: '스캘핑' }), '스캘핑');
    eq(strategyLabel({ name: '스캘핑', version: '' }), '스캘핑');
  });

  test('이름이 없으면 지어내지 않는다', () => {
    eq(strategyLabel({ name: '', version: 1 }), UNKNOWN_LABEL);
    eq(strategyLabel(null), UNKNOWN_LABEL);
  });

  test('이름 안의 다른 숫자를 버전으로 착각하지 않는다', () => {
    // 'BTC 15분'의 15는 버전이 아니다
    eq(strategyLabel({ name: 'BTC 15분', version: 3 }), 'BTC 15분 (v3)');
  });

  // ══ ⑦ 경고는 짧고, 급한 것만 빨갛다 ══
  test('막힌 것만 빨갛다', () => {
    eq(noticeOf('blocking', 'x').tone, 'bad');
    eq(noticeOf('warn', 'x').tone, 'warn');
    eq(noticeOf('info', 'x').tone, 'muted');
  });

  test('긴 문장은 첫 줄과 상세로 나뉜다', () => {
    const long = 'DB 오류가 났습니다 — column paper_accounts.started_at does not exist 라고 서버가 답했습니다';
    const n = splitNotice('blocking', long);
    assert(n.headline.length <= HEADLINE_MAX, `첫 줄이 길다(${n.headline.length}) — ${n.headline}`);
    assert(!!n.detail, '상세가 있어야 한다');
    assert(!n.headline.includes('does not exist'), `DB 오류가 첫 줄에 샜다 — ${n.headline}`);
  });

  test('짧은 문장은 나누지 않는다', () => {
    const n = splitNotice('warn', '시세를 받지 못했습니다');
    eq(n.headline, '시세를 받지 못했습니다');
    eq(n.detail, undefined);
  });

  test('빈 문장을 빈 경고로 만들지 않는다', () => {
    eq(splitNotice('warn', '').headline, UNKNOWN_LABEL);
    eq(splitNotice('warn', null).headline, UNKNOWN_LABEL);
  });

  test('맨 위에는 막힌 것 하나만 — 다 보여 주면 아무것도 안 보인다', () => {
    const list = [noticeOf('info', 'i'), noticeOf('warn', 'w'), noticeOf('blocking', 'b')];
    eq(topNotice(list)?.headline, 'b');
    eq(topNotice([noticeOf('info', 'i'), noticeOf('warn', 'w')])?.headline, 'w');
    eq(topNotice([]), null);
    eq(topNotice(null), null);
  });

  console.log('\n🧪 청산가 — 0 은 가격이 아니라 "못 구했다"다');

  // 실측(2026-12-06, 기준 c7173a6a): `buildManualPlan` 을 실제로 돌려
  // `LeftRail` 이 그리던 식에 넣으면 이렇게 나왔다.
  //   청산가 미전송 · null · '' · 'N/A' → 청산가 "0.00" · 청산거리 "0.00%"
  //   liquidationPrice: true           → 청산가 "1.00"
  //   liquidationPrice: 90000 (읽힌 값) → 청산거리 "0.00%"  ← 항상 0 이다
  test('★ 못 구한 청산가를 0.00 으로 적지 않는다', () => {
    for (const bad of [0, -1, null, undefined, '', '   ', 'N/A', true, false, [90000], {}, NaN]) {
      const liq = liquidationShown(bad as any, 5);
      eq(liq.price.known, false, `${JSON.stringify(bad)} 를 청산가로 읽었다: ${liq.price.text}`);
      eq(liq.price.text, UNKNOWN_LABEL);
    }
  });

  test('★ 재지 않은 청산거리를 0.00% 라고 적지 않는다', () => {
    // buildManualPlan 은 이 값을 **항상** 0 으로 둔다.
    const liq = liquidationShown(90_000, 0);
    eq(liq.distance.known, false, `0 을 측정값으로 적었다: ${liq.distance.text}`);
    eq(liq.distance.text, UNKNOWN_LABEL);
    // 가격은 읽혔으므로 가격만 적는다 — 둘을 같이 버리지 않는다.
    eq(liq.price.known, true);
    eq(liq.price.text, '90000.00');
  });

  test('★ 모르면 경고를 켠다 — 못 잰 청산거리는 안전의 증거가 아니다', () => {
    eq(liquidationShown(null, null).warn, true);
    eq(liquidationShown(90_000, 0).warn, true);
    eq(liquidationShown(0, 0).warn, true);
  });

  test('대조군: 읽힌 값은 그대로 적고 생김새도 그대로다', () => {
    const liq = liquidationShown(90_000, 10);
    eq(liq.price.text, '90000.00', '예전 화면과 같은 .toFixed(2) 를 유지한다');
    eq(liq.distance.text, '10.00%');
    eq(liq.price.known, true);
    eq(liq.distance.known, true);
    eq(liq.warn, false, '10% 는 경고가 아니다');
  });

  test('대조군: NUMERIC 문자열도 읽는다', () => {
    const liq = liquidationShown('90000.5', '0.8');
    eq(liq.price.text, '90000.50');
    eq(liq.distance.text, '0.80%');
    eq(liq.warn, true, '1% 미만은 실제로 위험하다');
  });

  test('★ 배선 — LeftRail 이 제 나름의 청산가 판정으로 되돌아가지 않는다', () => {
    const code = readFileSync(
      join(__dirname, '..', '..', 'components', 'terminal', 'LeftRail.tsx'), 'utf8');
    assert(/\bliquidationShown\s*\(/.test(code), 'liquidationShown 을 부르지 않는다');
    assert(!/Number\(\s*d\.plan\.liquidationPrice\s*\)\s*\.toFixed/.test(code),
      '못 구한 청산가를 0.00 으로 적던 옛 한 줄이 남아 있다');
    assert(!/Number\(\s*d\.plan\.liquidationDistancePct\s*\)\s*\.toFixed/.test(code),
      '재지 않은 청산거리를 0.00% 로 적던 옛 한 줄이 남아 있다');
  });
}
