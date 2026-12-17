// 미확정 주문 대조(`/api/orders/reconcile`) 응답을 화면 문장으로 옮기는 자리.
//
// 고정하는 고장 두 가지:
//   ① 서버가 돌려주는 `needsAttention`(자동 판단 불가 건수)을 화면이
//      한 번도 적지 않았다 — 상태·수량이 모순인 주문이 "아직 열려 있음"
//      한 줄에 묻혔다
//   ② 건수를 `Number(x) || 0`으로 읽어, 못 읽은 "아직 모름"이 0건이 되고
//      '모두 자동 대조'가 다음 단계로 넘어갔다
import { test, assert, eq } from '../../test/harness';
import { reconcileResultView } from './reconcileResult';

export function runReconcileResultTests() {
  test('★ needsAttention을 적는다 — 열린 주문 줄에 묻지 않는다', () => {
    const v = reconcileResultView({ ok: true, resolved: 1, stillOpen: 2, stillUnknown: 0, needsAttention: 1 });
    eq(v.readable, true);
    eq(v.settled, true);
    eq(v.counts.needsAttention, 1);
    assert(/1건은 자동으로 판단하지 못해/.test(v.text), `자동 판단 불가가 문장에 없습니다: ${v.text}`);
    assert(/2건은 거래소에 아직 열려 있음/.test(v.text), v.text);
    assert(/^1건 확정/.test(v.text), v.text);
  });

  test('★★ stillUnknown이 없으면 0건이 아니라 "읽지 못함"이다 — 다음 단계로 넘기지 않는다', () => {
    const v = reconcileResultView({ ok: true, resolved: 3, stillOpen: 0 });
    eq(v.readable, false);
    eq(v.settled, false, '못 읽은 미확정 건수를 0으로 세어 통과시켰습니다');
    eq(v.counts.stillUnknown, null);
    assert(/읽지 못했습니다/.test(v.text), v.text);
    assert(!/0건은/.test(v.text), `모르는 것을 0건으로 적었습니다: ${v.text}`);
  });

  test('숫자가 아닌 건수(문자열·음수·소수·NaN)는 읽지 못한 것이다', () => {
    for (const bad of ['2', -1, 1.5, NaN, null, undefined, {}]) {
      const v = reconcileResultView({ ok: true, resolved: 0, stillOpen: 0, stillUnknown: bad, needsAttention: 0 });
      eq(v.counts.stillUnknown, null, `stillUnknown=${String(bad)}을 숫자로 읽었습니다`);
      eq(v.settled, false);
    }
  });

  test('미확정이 남았으면 settled가 아니다 — 거래소에 없다고 성공으로 확정하지 않는다', () => {
    const v = reconcileResultView({ ok: true, resolved: 0, stillOpen: 0, stillUnknown: 2, needsAttention: 0 });
    eq(v.readable, true);
    eq(v.settled, false);
    assert(/2건은 거래소에도 없어 아직 모름/.test(v.text), v.text);
  });

  test('전부 0이면 깨끗하다', () => {
    const v = reconcileResultView({ ok: true, resolved: 0, stillOpen: 0, stillUnknown: 0, needsAttention: 0 });
    eq(v.readable, true);
    eq(v.settled, true);
    eq(v.text, '0건 확정');
  });

  test('응답 자체가 없어도 던지지 않는다', () => {
    const v = reconcileResultView(null);
    eq(v.readable, false);
    eq(v.settled, false);
  });
}
