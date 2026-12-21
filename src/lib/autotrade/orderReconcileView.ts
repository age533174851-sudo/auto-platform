// src/lib/autotrade/orderReconcileView.ts
//
// **주문 대조(`/api/orders/reconcile`) 응답을 화면 문장과 단계 상태로 읽는다.**
//
// 자동매매 화면에는 대조 버튼이 둘이다 — [미확정 주문 확정]과
// [모두 자동 대조]. 둘이 같은 응답을 각자 읽고 있었고, 둘 다 두 가지를
// 놓쳤다:
//
//   ① `needsAttention`을 읽지 않았다. 대조기는 거래소 상태와 체결 수량이
//      모순인 주문을 「열린 주문」으로 두되 사람이 보라고 표시하고 센다.
//      화면은 그 건을 「거래소에 아직 열려 있음」으로만 적었고,
//      [모두 자동 대조]는 미확정 대조 단계를 OK로 적고 포지션 비교로
//      넘어갔다.
//   ② 건수를 `Number(x) || 0`으로 읽었다. 칸이 비거나 깨지면 「남은
//      미확정 0건」이 되어 확정 단계가 OK였다. **못 읽은 것은 0이 아니다.**
//
// 판정은 여기 한 곳이다. 두 버튼이 같은 함수를 쓴다.
import { numOrNull } from '@/lib/ui/display';

export type ReconcileStepState = 'OK' | 'FAILED' | 'UNKNOWN';

export interface OrderReconcileCounts {
  resolved: number | null;
  stillOpen: number | null;
  stillUnknown: number | null;
  needsAttention: number | null;
}

export interface OrderReconcileView {
  /** 요청 자체가 성공했는가 (HTTP와 본문 둘 다) */
  requestOk: boolean;
  /** 읽은 건수. 못 읽은 칸은 null이다 */
  counts: OrderReconcileCounts;
  /** 미확정 주문 대조 단계 */
  matchState: ReconcileStepState;
  /** 앱에만 있는 주문 확정 단계 */
  settleState: ReconcileStepState;
  /** 사람이 봐야 하거나 확인하지 못한 것이 있어 뒤 단계로 넘어가면 안 된다 */
  blocked: boolean;
  /** 결과 문장. 요청이 실패했으면 빈 문자열이다 — 오류 문장은 호출자가 고른다 */
  text: string;
}

/** 건수 하나. 0 이상의 정수만 읽는다 */
function countOf(v: unknown): number | null {
  const n = numOrNull(v);
  return n != null && Number.isInteger(n) && n >= 0 ? n : null;
}

export function orderReconcileView(httpOk: boolean, body: unknown): OrderReconcileView {
  const j: any = body && typeof body === 'object' ? body : null;
  const requestOk = httpOk === true && j?.ok === true;
  const counts: OrderReconcileCounts = {
    resolved: countOf(j?.resolved),
    stillOpen: countOf(j?.stillOpen),
    stillUnknown: countOf(j?.stillUnknown),
    needsAttention: countOf(j?.needsAttention),
  };

  if (!requestOk) {
    return { requestOk, counts, matchState: 'FAILED', settleState: 'FAILED', blocked: true, text: '' };
  }

  const { resolved, stillOpen, stillUnknown, needsAttention } = counts;
  if (resolved == null || stillOpen == null || stillUnknown == null || needsAttention == null) {
    const missing = (Object.keys(counts) as Array<keyof OrderReconcileCounts>)
      .filter(k => counts[k] == null);
    return {
      requestOk, counts, matchState: 'UNKNOWN', settleState: 'UNKNOWN', blocked: true,
      text: `대조 결과 건수를 읽지 못했습니다 (${missing.join(', ')})`
        + ' — 남은 미확정 주문이 없다는 뜻이 아닙니다',
    };
  }

  const matchState: ReconcileStepState = needsAttention > 0 ? 'FAILED' : 'OK';
  const settleState: ReconcileStepState = stillUnknown > 0 ? 'FAILED' : 'OK';
  const text = `대조 완료 — ${resolved}건 확정`
    + (stillOpen ? ` · ${stillOpen}건은 거래소에 아직 열려 있음` : '')
    + (stillUnknown ? ` · ${stillUnknown}건은 거래소에도 없어 아직 모름` : '')
    + (stillUnknown ? ' (거래소에 없다고 성공으로 확정하지 않았습니다)' : '')
    + (needsAttention ? ` · ⚠ ${needsAttention}건은 사람 확인 필요` : '');
  return {
    requestOk, counts, matchState, settleState,
    blocked: matchState !== 'OK' || settleState !== 'OK',
    text,
  };
}
