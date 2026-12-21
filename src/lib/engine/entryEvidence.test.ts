// src/lib/engine/entryEvidence.test.ts
//
// **이 판정에 시험이 하나도 없었다.**
//
// `enteredVerdict`는 장부에 `ENTERED`를 적어도 되는지 정하는 한 곳이다.
// `CLAUDE.md`의 절대 규칙이 지키라는 바로 그 판정이다:
//
//     실제 거래소 증거 없이 ENTERED · CLOSED · PROTECTED · PASS를 적지 않는다
//
// 그런데 236줄에 분기가 열 개 넘는 이 모듈에 시험 파일이 없었다. 틀려도
// 아무것도 깨지지 않는다 — 장부에 숫자만 조용히 다르게 적힌다.
//
// 이 시험이 막는 것 세 가지
// ────────────────────────
//  1. **UNKNOWN을 FAILED로 접는 것.** FAILED로 적으면 재시도가 열리고,
//     그 재시도가 중복 진입이 된다(모듈 머리말의 2배 포지션이 그것이다).
//  2. **보호 없는 포지션을 '진입 실패'로 적는 것.** 그러면 아무도 안 닫는다.
//  3. **`Number()`가 모름을 0으로 바꾸는 것.** `filledQty: null`이 "체결 0"이
//     되면 열려 있는 포지션이 NOT_ENTERED로 적힌다.

import { test, eq, assert } from '../../test/harness';
import { enteredVerdict, outcomeOf, safeReason } from './entryEvidence';

const pos = (o: any = {}) => ({ ok: true, found: true, qty: 1, side: 'LONG', ...o });
const prot = (o: any = {}) => ({ readOk: true, found: true, orderId: 'x',
  triggerPrice: 100, closes: 'LONG', reason: '', ...o });

/** 증거가 전부 갖춰진 입력. 각 시험은 여기서 하나만 깬다 */
const full = (o: any = {}) => ({
  expectedSide: 'LONG' as const, settled: true, filledQty: 1, avgPrice: 100,
  position: pos(), leverageConfirmed: true, positionModeConfirmed: true,
  stop: prot(), ...o,
});

export function runEntryEvidenceTests() {
  console.log('[진입 증거 판정 — 거래소가 다른 말을 할 때 장부가 성공이라 적지 않는다]');

  test('증거가 전부 있으면 ENTERED다', () => {
    const v = enteredVerdict(full());
    eq(v.code, 'ENTERED');
    eq(v.entered, true);
    eq(v.missing.length, 0, v.missing.join(' · '));
    eq(v.retryable, false, 'ENTERED인데 재시도를 열었다');
    eq(outcomeOf(v), 'ENTERED');
  });

  test('거절 + 재조회에서 포지션 없음이면 NOT_ENTERED이고 재시도해도 된다', () => {
    const v = enteredVerdict(full({ rejected: true, position: pos({ found: false, qty: null, side: null }),
      rejectedReason: 'MIN_NOTIONAL 미달' }));
    eq(v.code, 'NOT_ENTERED');
    eq(v.entered, false);
    eq(v.retryable, true, '안 들어간 것이 확인됐는데 재시도를 막았다');
    assert(v.reason.includes('MIN_NOTIONAL'), v.reason);
    eq(outcomeOf(v), 'FAILED');
  });

  test('★ 거절 사유를 못 받으면 빈칸이 아니라 "미확인"이라고 적는다', () => {
    // 빈칸으로 두면 사유가 **없는 것처럼** 보인다.
    const v = enteredVerdict(full({ rejected: true, position: pos({ found: false, qty: null, side: null }) }));
    eq(v.code, 'NOT_ENTERED');
    assert(v.have.some(h => h.includes('미확인')), v.have.join(' · '));
    assert(v.reason.includes('사유를 주지 않았습니다'), v.reason);
  });

  test('★ 거절됐지만 재조회를 못 했으면 NOT_ENTERED가 아니다', () => {
    // 거절 응답만으로 "없다"고 적으면, 실제로는 체결됐는데 응답만 놓친
    // 경우에 보호 없는 포지션이 방치된다.
    const v = enteredVerdict(full({ rejected: true, position: { ok: false, found: false, qty: null, side: null } }));
    assert(v.code !== 'NOT_ENTERED', `재조회 실패인데 ${v.code}로 적었다`);
    eq(v.code, 'UNKNOWN');
    eq(v.retryable, false, '모르는데 재시도를 열었다 — 중복 진입이 된다');
    eq(outcomeOf(v), 'RECONCILE_REQUIRED');
  });

  test('★ 거절됐는데 거래소에 포지션이 보이면 NOT_ENTERED가 아니다', () => {
    const v = enteredVerdict(full({ rejected: true }));
    assert(v.code !== 'NOT_ENTERED', `포지션이 보이는데 ${v.code}로 적었다`);
  });

  test('체결 확정 + 수량 0 + 포지션 없음이면 NOT_ENTERED다', () => {
    const v = enteredVerdict(full({ filledQty: 0, position: pos({ found: false, qty: null, side: null }) }));
    eq(v.code, 'NOT_ENTERED');
    eq(v.retryable, true);
  });

  test('★ filledQty가 null이면 "체결 0"이 아니다 — Number(null)은 0이다', () => {
    // 0으로 읽으면 위 분기에 걸려서, 열려 있을 수도 있는 포지션이
    // NOT_ENTERED로 적히고 재시도가 열린다.
    const v = enteredVerdict(full({ filledQty: null, position: pos({ found: false, qty: null, side: null }) }));
    assert(v.code !== 'NOT_ENTERED', `수량을 모르는데 ${v.code}로 적었다`);
    eq(v.retryable, false);
  });

  test('★ 수량 칸의 강제 변환 함정', () => {
    const base = { position: pos({ found: false, qty: null, side: null }) };
    // 빈 문자열·불린은 수량이 아니다
    for (const q of ['', true, false, 'abc', NaN, Infinity]) {
      const v = enteredVerdict(full({ ...base, filledQty: q }));
      assert(v.code !== 'NOT_ENTERED', `filledQty=${String(q)}를 0으로 읽었다`);
    }
    // DB가 주는 수치 문자열은 수량이다
    eq(enteredVerdict(full({ filledQty: '0.5' })).code, 'ENTERED', '수치 문자열을 못 읽었다');
    eq(enteredVerdict(full({ ...base, filledQty: '0' })).code, 'NOT_ENTERED', '문자열 0을 못 읽었다');
  });

  test('★ 포지션은 확실한데 손절이 없으면 ENTERED_UNPROTECTED다', () => {
    // '진입 실패'로 적으면 아무도 이 포지션을 닫지 않는다.
    const v = enteredVerdict(full({ stop: prot({ found: false }) }));
    eq(v.code, 'ENTERED_UNPROTECTED');
    eq(v.entered, false, '보호가 없는데 장부에 ENTERED로 적었다');
    eq(v.retryable, false, '포지션이 열려 있는데 재시도를 열었다');
    eq(outcomeOf(v), 'UNPROTECTED');
    assert(v.reason.includes('재진입하지 말고'), v.reason);
  });

  test('손절 조회 실패와 손절 없음을 구분해서 적는다', () => {
    const fail = enteredVerdict(full({ stop: { readOk: false, found: false, orderId: null,
      triggerPrice: null, closes: null, reason: '' } }));
    assert(fail.missing.some(m => m.includes('되읽기 실패')), fail.missing.join(' · '));
    const none = enteredVerdict(full({ stop: prot({ found: false }) }));
    assert(none.missing.some(m => m.includes('손절이 없음')), none.missing.join(' · '));
  });

  test('익절이 필수인 전략은 익절 없이 ENTERED가 아니다', () => {
    eq(enteredVerdict(full({ takeProfitRequired: true })).code, 'ENTERED_UNPROTECTED');
    eq(enteredVerdict(full({ takeProfitRequired: true, takeProfit: prot() })).code, 'ENTERED');
  });

  test('익절이 필수가 아니면 있어도 없어도 ENTERED다', () => {
    eq(enteredVerdict(full()).code, 'ENTERED');
    const withTp = enteredVerdict(full({ takeProfit: prot({ triggerPrice: 120 }) }));
    eq(withTp.code, 'ENTERED');
    assert(withTp.have.some(h => h.includes('익절 되읽기 확인')), withTp.have.join(' · '));
  });

  test('★ 방향이 다르면 ENTERED가 아니고 무엇이 달랐는지 적는다', () => {
    const v = enteredVerdict(full({ position: pos({ side: 'SHORT' }) }));
    assert(v.code !== 'ENTERED', '방향이 다른데 진입으로 적었다');
    assert(v.missing.some(m => m.includes('방향 불일치')), v.missing.join(' · '));
  });

  test('★ 포지션은 보이는데 수량을 못 읽으면 확정하지 않는다', () => {
    const v = enteredVerdict(full({ position: pos({ qty: null }) }));
    assert(v.code !== 'ENTERED', '수량을 모르는데 진입으로 적었다');
    assert(v.missing.some(m => m.includes('재조회 수량')), v.missing.join(' · '));
  });

  test('배율·포지션 모드를 모르면 ENTERED가 아니다', () => {
    for (const k of ['leverageConfirmed', 'positionModeConfirmed']) {
      for (const val of [null, undefined, false]) {
        const v = enteredVerdict(full({ [k]: val }));
        assert(v.code !== 'ENTERED', `${k}=${String(val)}인데 진입으로 적었다`);
      }
    }
  });

  test('settled가 아니면 ENTERED가 아니다', () => {
    for (const s of [null, undefined, false]) {
      const v = enteredVerdict(full({ settled: s }));
      assert(v.code !== 'ENTERED', `settled=${String(s)}인데 진입으로 적었다`);
    }
  });

  test('평균 체결가가 없으면 ENTERED가 아니다', () => {
    const v = enteredVerdict(full({ avgPrice: null }));
    assert(v.code !== 'ENTERED');
    assert(v.missing.some(m => m.includes('평균 체결가')), v.missing.join(' · '));
  });

  test('★ UNKNOWN은 절대 재시도를 열지 않는다', () => {
    // 모듈 머리말의 2배 포지션이 정확히 이 자리에서 났다.
    const cases = [
      full({ settled: null }), full({ avgPrice: null }),
      full({ position: null }), full({ position: { ok: false, found: false, qty: null, side: null } }),
      full({ position: pos({ side: 'SHORT' }) }), full({ leverageConfirmed: null }),
    ];
    for (const c of cases) {
      const v = enteredVerdict(c);
      if (v.code !== 'UNKNOWN') continue;
      eq(v.retryable, false, `UNKNOWN인데 재시도를 열었다: ${v.reason}`);
      eq(v.entered, false);
      eq(outcomeOf(v), 'RECONCILE_REQUIRED');
    }
  });

  test('입력이 아예 비어도 던지지 않고 UNKNOWN이다', () => {
    const v = enteredVerdict({ expectedSide: 'LONG', position: null, stop: null } as any);
    eq(v.code, 'UNKNOWN');
    eq(v.retryable, false);
    assert(v.missing.length > 0);
  });

  test('★ safeReason은 토큰처럼 보이는 것을 지운다 — 사유를 보여 주려다 키를 남기지 않는다', () => {
    const token = 'A'.repeat(40);
    const out = safeReason(`거절: ${token} 끝`);
    assert(!out.includes(token), out);
    assert(out.includes('[가림]'), out);
    eq(safeReason('a'.repeat(31)), 'a'.repeat(31), '31자는 토큰이 아니다');
    assert(safeReason('b'.repeat(32)).includes('[가림]'), '32자는 가린다');
  });

  test('safeReason은 길이를 자르고 공백을 접는다', () => {
    eq(safeReason('  여러   줄\n사유  '), '여러 줄 사유');
    const long = safeReason('가'.repeat(300));
    eq(long.length, 160);
    assert(long.endsWith('…'), long);
    eq(safeReason(null), '');
    eq(safeReason(undefined), '');
    eq(safeReason(''), '');
  });

  test('거절 사유가 토큰을 담고 있어도 판정 문구에 남지 않는다', () => {
    const token = 'sk-' + 'x'.repeat(40);
    const v = enteredVerdict(full({ rejected: true, position: pos({ found: false, qty: null, side: null }),
      rejectedReason: `거부 ${token}` }));
    assert(!v.reason.includes(token), v.reason);
    assert(!v.have.join(' ').includes(token), v.have.join(' '));
  });

  test('outcomeOf는 네 코드를 각각 다르게 적는다', () => {
    eq(outcomeOf({ code: 'ENTERED' } as any), 'ENTERED');
    eq(outcomeOf({ code: 'NOT_ENTERED' } as any), 'FAILED');
    eq(outcomeOf({ code: 'ENTERED_UNPROTECTED' } as any), 'UNPROTECTED');
    eq(outcomeOf({ code: 'UNKNOWN' } as any), 'RECONCILE_REQUIRED');
  });
}
