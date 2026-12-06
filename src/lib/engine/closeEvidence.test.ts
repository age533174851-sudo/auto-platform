// src/lib/engine/closeEvidence.test.ts
//
// **조회 실패를 "닫혔다"로 읽으면 열려 있는 포지션이 장부에서 사라진다.**
//
// 실제로 있던 코드다. `getFuturesPositions`가 실패하면 `positions` 칸이
// 없는 응답을 주는데, 그걸 빈 배열로 읽고 "포지션이 이미 없다 — 목표
// 달성"으로 처리한 뒤 장부에 CLOSED를 적었다. 아무것도 안 닫고서.

import { test, eq, assert } from '../../test/harness';
import { readPositions, closeVerdict, exitReasonLine } from './closeEvidence';

const okRead = (amount: number | null = 1) => ({ ok: true, found: true, amount });
const flatRead = () => ({ ok: true, found: false, amount: null });
const failRead = (e = '타임아웃') => ({ ok: false, found: false, amount: null, error: e });

export function runCloseEvidenceTests() {
  console.log('[청산 증거 — 조회 실패는 닫힘이 아니다]');

  test('바이낸스 실패 응답을 "포지션 없음"으로 읽지 않는다', () => {
    // { success: false, message } — positions 칸이 아예 없다.
    const r = readPositions({ success: false, message: '-2015 잘못된 API 키' }, 'BTCUSDT');
    eq(r.ok, false);
    assert(String(r.error).includes('2015'), r.error || '');
  });

  test('조회 실패면 장부를 건드리지 않는다', () => {
    const v = closeVerdict({ before: failRead('ETIMEDOUT') });
    eq(v.closed, false);
    eq(v.code, 'READ_FAILED');
    eq(v.needsReconcile, true);
    eq(v.retry, true);
    assert(v.reason.includes('조회 실패는'), v.reason);
  });

  test('빈 배열과 조회 실패는 다르다', () => {
    // 빈 배열 = 조회는 됐고 포지션이 없다 → 닫힘 확인
    eq(closeVerdict({ before: readPositions({ ok: true, positions: [] }, 'BTCUSDT') }).closed, true);
    // 실패 = 모른다 → 닫힘 아님
    eq(closeVerdict({ before: readPositions({ ok: false }, 'BTCUSDT') }).closed, false);
  });

  test('모르는 응답 모양은 성공으로 읽지 않는다', () => {
    for (const res of [null, undefined, {}, { positions: null }, 'oops', { data: [] }]) {
      eq(readPositions(res as any, 'BTCUSDT').ok, false, JSON.stringify(res));
    }
  });

  console.log('[청산 증거 — 심볼 표기]');

  test('Gate 계약 이름도 같은 심볼로 본다', () => {
    const res = { ok: true, positions: [{ symbol: 'BTC_USDT', amount: 0.5 }] };
    eq(readPositions(res, 'BTCUSDT').found, true);
    eq(readPositions(res, 'BTCUSDT').amount, 0.5);
  });

  test('다른 심볼의 포지션을 이 거래로 세지 않는다', () => {
    const res = { ok: true, positions: [{ symbol: 'ETHUSDT', amount: 2 }] };
    eq(readPositions(res, 'BTCUSDT').found, false);
  });

  test('수량을 못 읽어도 줄이 있으면 포지션이 있는 것이다', () => {
    // 수량 파싱 실패를 0으로 읽으면 "없다"가 되고, 그러면 닫힘으로 적힌다.
    const r = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', amount: null }] }, 'BTCUSDT');
    eq(r.found, true); eq(r.amount, null);
    eq(closeVerdict({ before: r }).closed, false);
  });

  console.log('[청산 증거 — 접수는 체결이 아니다]');

  test('청산 주문 접수만으로 닫혔다고 적지 않는다', () => {
    const v = closeVerdict({
      before: okRead(1), order: { attempted: true, ok: true }, after: null,
    });
    eq(v.closed, false);
    eq(v.code, 'RECONCILE_REQUIRED');
    eq(v.needsReconcile, true);
  });

  test('주문 뒤 조회에서 사라졌으면 닫힘이다', () => {
    const v = closeVerdict({
      before: okRead(1), order: { attempted: true, ok: true }, after: flatRead(),
    });
    eq(v.closed, true); eq(v.code, 'CLOSE_VERIFIED');
  });

  test('부분 체결은 닫힘이 아니다 — 남은 수량을 다시 닫는다', () => {
    const v = closeVerdict({
      before: okRead(1), order: { attempted: true, ok: true }, after: okRead(0.4),
    });
    eq(v.closed, false); eq(v.code, 'STILL_OPEN'); eq(v.retry, true);
    assert(v.reason.includes('부분 체결'), v.reason);
  });

  test('주문 뒤 조회가 실패하면 대조 필요다 — 닫힘이 아니다', () => {
    const v = closeVerdict({
      before: okRead(1), order: { attempted: true, ok: true }, after: failRead(),
    });
    eq(v.closed, false); eq(v.code, 'RECONCILE_REQUIRED');
  });

  test('청산 주문이 거절되면 장부는 OPEN 그대로다', () => {
    const v = closeVerdict({
      before: okRead(1), order: { attempted: true, ok: false, error: '-2022 ReduceOnly 거절' },
    });
    eq(v.closed, false); eq(v.code, 'ORDER_FAILED'); eq(v.retry, true);
    assert(v.reason.includes('2022'), v.reason);
  });

  test('주문을 안 보냈으면 열린 채로 둔다', () => {
    const v = closeVerdict({ before: okRead(1) });
    eq(v.closed, false); eq(v.code, 'STILL_OPEN');
  });

  console.log('[청산 증거 — 닫지 못한 이유가 장부에 남는다]');

  test('닫히면 사유는 원문 그대로다', () => {
    eq(exitReasonLine('시간 청산', closeVerdict({ before: flatRead() })), '시간 청산');
  });

  test('못 닫았으면 무엇이 막았는지 장부에 적힌다', () => {
    const line = exitReasonLine('시간 청산', closeVerdict({ before: failRead('ECONNRESET') }));
    assert(line.includes('RECONCILE_REQUIRED'), line);
    assert(line.includes('시간 청산'), line);
    assert(line.length <= 300, '칸 길이를 넘지 않아야 한다');
  });

  console.log('[청산 증거 — 어떤 입력으로도 모름을 닫힘으로 만들 수 없다]');

  test('조회가 실패한 상태에서는 무엇을 붙여도 닫히지 않는다', () => {
    for (const order of [null, { attempted: true, ok: true }, { attempted: false, ok: false }]) {
      for (const after of [null, flatRead(), okRead(1)]) {
        eq(closeVerdict({ before: failRead(), order: order as any, after }).closed, false,
          `${JSON.stringify(order)} / ${JSON.stringify(after)}`);
      }
    }
  });

  console.log('[청산 증거 — 종목을 못 읽은 줄은 「그 종목이 없다」가 아니다]');

  // 2026-12-05 실측 RED. 이 파일 맨 위가 적어 둔 고장이 **한 겹 위에**
  // 남아 있었다. 목록 모양은 막았는데, **목록 안의 한 줄**을 못 읽는
  // 경우는 `continue`로 건너뛰어져 "그 종목 없음"이 됐다.
  //
  // 실제로 돌려 받은 답 (전부 `retry: false` — 다음 주기에 다시 보지도
  // 않는다):
  //   { ok: true, positions: [{ amount: 0.5 }] }            → CLOSED_CONFIRMED
  //   { ok: true, positions: [{ symbol: '', amount: 0.5 }] } → CLOSED_CONFIRMED
  //   { ok: true, positions: [{ symbol: 12345, … }] }       → CLOSED_CONFIRMED
  //   { ok: true, positions: [null] }                       → CLOSED_CONFIRMED
  //   { ok: true, positions: ['BTCUSDT 0.5'] }              → CLOSED_CONFIRMED
  //
  // 못 읽은 그 줄이 **바로 그 포지션일 수 있다.** 그러면 열려 있는
  // 포지션에 장부가 CLOSED를 적고 아무도 다시 안 본다.

  const shapes: Array<[string, any]> = [
    ['symbol 칸이 없는 줄', { amount: 0.5 }],
    ['symbol 이 빈 문자열', { symbol: '', amount: 0.5 }],
    ['symbol 이 공백뿐', { symbol: '   ', amount: 0.5 }],
    ['symbol 이 숫자 (API 필드형 변경이 이 모양이다)', { symbol: 12345, amount: 0.5 }],
    ['symbol 이 객체', { symbol: { s: 'BTCUSDT' }, amount: 0.5 }],
    ['줄 자체가 null', null],
    ['줄이 객체가 아니다', 'BTCUSDT 0.5'],
  ];

  test('★ 종목을 못 읽은 줄을 「그 종목 없음」으로 읽지 않는다', () => {
    for (const [label, row] of shapes) {
      const r = readPositions({ ok: true, positions: [row] }, 'BTCUSDT');
      eq(r.ok, false, label);
      eq(r.unreadableRows, 1, label);
      const v = closeVerdict({ before: r });
      eq(v.closed, false, label);
      eq(v.code, 'READ_FAILED', label);
      eq(v.retry, true, label);          // 다음 주기에 다시 본다
      eq(v.needsReconcile, true, label);
      assert(!v.reason.includes('이미 닫혀'), `${label}: ${v.reason}`);
    }
  });

  test('★ 다른 종목이 읽혀도 미상 줄이 있으면 「없다」를 증명하지 못한다', () => {
    // 미상 줄이 BTCUSDT 일 수 있다. ETHUSDT 를 읽은 것이 BTCUSDT 의
    // 부재를 증명하지 않는다.
    const r = readPositions(
      { ok: true, positions: [{ symbol: 'ETHUSDT', amount: 2 }, { amount: 0.5 }] }, 'BTCUSDT');
    eq(r.ok, false);
    eq(r.unreadableRows, 1);
    eq(closeVerdict({ before: r }).closed, false);
  });

  test('★ 헤지 한쪽이 0 이어도 미상 줄이 있으면 닫힘이 아니다', () => {
    // 0 인 줄은 그 방향이 비었다는 뜻일 뿐이다. 미상 줄이 반대 방향일
    // 수 있다.
    const r = readPositions(
      { ok: true, positions: [{ symbol: 'BTCUSDT', amount: 0 }, { amount: 9 }] }, 'BTCUSDT');
    eq(r.ok, false);
    eq(closeVerdict({ before: r }).closed, false);
  });

  test('★ 미상 줄 수가 장부 한 줄에 남는다', () => {
    const v = closeVerdict({
      before: readPositions({ ok: true, positions: [null, { amount: 1 }] }, 'BTCUSDT') });
    const line = exitReasonLine('시간 청산', v);
    assert(line.includes('RECONCILE_REQUIRED'), line);
    assert(line.includes('2개'), line);          // 못 읽은 줄 수가 적힌다
    assert(line.includes('BTCUSDT'), line);      // 어느 종목을 물었는지
    assert(line.length <= 300, '칸 길이를 넘지 않아야 한다');
  });

  test('★ 목록을 아예 못 받았으면 미상 줄 수는 0 이 아니라 「세어 본 적 없음」이다', () => {
    const r = readPositions({ success: false, message: '-2015' }, 'BTCUSDT');
    eq(r.ok, false);
    eq(r.unreadableRows, undefined);   // 0 으로 적지 않는다
  });

  console.log('[청산 증거 — 어느 종목을 묻는지 모르면 닫혔다고 답하지 않는다]');

  test('★ 빈 종목으로 물으면 정상 목록이어도 닫힘이 아니다', () => {
    // 실측: '' · '   ' · null · undefined · 0 전부 CLOSED_CONFIRMED 였다.
    // `norm(0)` 이 '0' 이라 빈 값만 보던 첫 판은 숫자 0 을 통과시켰다 —
    // 줄에 건 규칙("비어 있지 않은 문자열만 종목")을 질문에도 걸어야
    // 같은 결함이 한 겹 위에 남지 않는다.
    for (const bad of ['', '   ', null, undefined, 0, 123, {}, []]) {
      const r = readPositions({ ok: true, positions: [{ symbol: 'ETHUSDT', amount: 2 }] }, bad as any);
      eq(r.ok, false, `종목 ${JSON.stringify(bad)}`);
      const v = closeVerdict({ before: r });
      eq(v.closed, false, `종목 ${JSON.stringify(bad)}`);
      eq(v.retry, true, `종목 ${JSON.stringify(bad)}`);
    }
  });

  console.log('[청산 증거 — 관문을 더한 것이 닫힘 판정을 없앤 것이 아니다]');

  test('★ 대조군 — 깨끗한 목록에서 그 종목이 없으면 그것이 닫힘의 증거다', () => {
    for (const positions of [[], [{ symbol: 'ETHUSDT', amount: 2 }],
      [{ symbol: 'ETHUSDT', amount: 2 }, { symbol: 'SOLUSDT', amount: 1 }]]) {
      const r = readPositions({ ok: true, positions }, 'BTCUSDT');
      eq(r.ok, true, JSON.stringify(positions));
      eq(r.unreadableRows, 0, JSON.stringify(positions));
      eq(closeVerdict({ before: r }).closed, true, JSON.stringify(positions));
    }
  });

  test('★ 대조군 — 수량이 0 인 줄만 있으면 여전히 닫힘이다', () => {
    const r = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', amount: 0 }] }, 'BTCUSDT');
    eq(r.ok, true);
    eq(r.found, false);
    eq(closeVerdict({ before: r }).closed, true);
  });

  test('★ 대조군 — `contract` 칸으로 오는 종목이 여전히 읽힌다', () => {
    // 어댑터마다 칸 이름이 다르다. 관문을 더하면서 이 길을 막지 않았다.
    const r = readPositions({ ok: true, positions: [{ contract: 'BTC_USDT', size: 0.3 }] }, 'BTCUSDT');
    eq(r.ok, true);
    eq(r.found, true);
    eq(r.amount, 0.3);
    eq(r.unreadableRows, 0);
  });

  test('★ 대조군 — 찾았으면 미상 줄이 있어도 (이미) 닫지 않는다', () => {
    // `found`가 참이면 관문을 거치지 않아도 STILL_OPEN 이다. 관문이
    // 그 길을 READ_FAILED 로 바꿔 버리지 않았는지 고정한다.
    const r = readPositions(
      { ok: true, positions: [{ symbol: 'BTCUSDT', amount: 0.5 }, { amount: 9 }] }, 'BTCUSDT');
    eq(r.ok, true);
    eq(r.found, true);
    eq(r.amount, 0.5);
    const v = closeVerdict({ before: r });
    eq(v.closed, false);
    eq(v.code, 'STILL_OPEN');
  });

  test('빈 값과 비숫자 수량을 0으로 변환해 닫힘으로 적지 않는다', () => {
    const bad = ['', '   ', false, true, [], [0], ['0'], {}, null,
      undefined, NaN, Infinity, -Infinity, '0x0', '0b0', '0o0', '0junk'];
    for (const field of ['amount', 'size']) {
      for (const value of bad) {
        const r = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', [field]: value }] }, 'BTCUSDT');
        eq(r.ok, true);
        eq(r.found, true, `${field}=${String(value)}`);
        eq(r.amount, null, `${field}=${String(value)}`);
        eq(closeVerdict({ before: r }).closed, false);
      }
    }
  });

  test('청산 ACK 뒤 수량이 깨져도 닫힘을 확정하거나 재시도를 멈추지 않는다', () => {
    const before = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', amount: 1 }] }, 'BTCUSDT');
    for (const value of ['', false, [], '0x0']) {
      const after = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', amount: value }] }, 'BTCUSDT');
      const v = closeVerdict({ before, order: { attempted: true, ok: true }, after });
      eq(v.closed, false);
      eq(v.code, 'STILL_OPEN');
      eq(v.retry, true);
    }
  });

  test('확인된 숫자 0과 십진 문자열 0은 계속 포지션 부재로 읽는다', () => {
    // 노출 0 관측 대조군이며 매도 체결 영수증을 뜻하지 않는다.
    for (const value of [0, -0, '0', '-0.00', ' 0.0 ', '0e-8']) {
      const r = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', amount: value }] }, 'BTCUSDT');
      eq(r.ok, true);
      eq(r.found, false);
      eq(closeVerdict({ before: r }).closed, true);
    }
  });

  test('부호 있는 정상 십진 수량은 절대값을 유지한다', () => {
    for (const [value, expected] of [[-0.5, 0.5], [' -0.5 ', 0.5], ['1e-3', 0.001], ['.25', 0.25]] as const) {
      const r = readPositions({ success: true, positions: [{ symbol: 'BTCUSDT', amount: value }] }, 'BTCUSDT');
      eq(r.found, true);
      eq(r.amount, expected);
      eq(closeVerdict({ before: r }).closed, false);
    }
  });

  test('contract/size 별칭도 깨진 수량을 닫힘으로 적지 않는다', () => {
    const r = readPositions({ ok: true, positions: [{ contract: 'BTC_USDT', size: false }] }, 'BTCUSDT');
    eq(r.found, true);
    eq(r.amount, null);
    eq(closeVerdict({ before: r }).closed, false);
  });

  test('0이 아닌 십진 문자열이 수치 변환에서 0으로 사라져도 닫힘이 아니다', () => {
    for (const amount of ['1e-999', '-1e-999', '.1e-999']) {
      const r = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', amount }] }, 'BTCUSDT');
      eq(r.found, true);
      eq(r.amount, null);
      eq(closeVerdict({ before: r }).closed, false);
    }
    const tiny = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', amount: Number.MIN_VALUE }] }, 'BTCUSDT');
    eq(tiny.found, true);
    eq(tiny.amount, Number.MIN_VALUE);
  });

  test('★ 대조군 — 수량만 못 읽은 줄은 전처럼 「있다·모른다」다', () => {
    const r = readPositions({ ok: true, positions: [{ symbol: 'BTCUSDT', amount: NaN }] }, 'BTCUSDT');
    eq(r.ok, true);
    eq(r.found, true);
    eq(r.amount, null);
    eq(closeVerdict({ before: r }).code, 'STILL_OPEN');
  });
}
