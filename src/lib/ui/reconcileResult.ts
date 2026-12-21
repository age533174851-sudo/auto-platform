// src/lib/ui/reconcileResult.ts
//
// **미확정 주문 대조 응답을 화면 문장으로 옮긴다 — 한 곳에서.**
//
// 무엇이 틀렸나
// ─────────────
// `AutotradeControl`의 두 버튼('미확정 주문 확정' · '모두 자동 대조')이
// 같은 응답을 각자 읽었고, 둘 다 같은 두 가지를 틀렸다:
//
//   ① 서버(`reconcilePendingOrders`)가 돌려주는 `needsAttention` —
//      상태와 수량이 모순이라 **자동으로 판단하지 못한** 건수 — 를
//      한 번도 적지 않았다. 그 주문은 "거래소에 아직 열려 있음" 한 줄에
//      묻혔고, 장부에는 확인 필요 표시가 붙었는데 화면에는 없었다.
//   ② 건수를 `Number(x) || 0`으로 읽었다. 응답에 `stillUnknown`이 없거나
//      숫자가 아니면 "아직 모름 0건"이 되고, '모두 자동 대조'는 그것을
//      통과로 보고 포지션 비교로 넘어갔다. **못 읽은 것은 0이 아니다.**
//
// 이 파일은 판정을 하지 않는다. 서버가 센 숫자를 읽을 수 있는지 가리고,
// 읽은 그대로 적는다.

export interface ReconcileCounts {
  resolved: number | null;
  stillOpen: number | null;
  stillUnknown: number | null;
  needsAttention: number | null;
}

export interface ReconcileResultView {
  counts: ReconcileCounts;
  /** 네 건수를 모두 읽었는가 */
  readable: boolean;
  /**
   * 남은 미확정이 **0건이라고 확인됐는가.** 못 읽었으면 false다 —
   * 다음 단계(포지션 비교)는 이것이 true일 때만 뜻이 있다.
   */
  settled: boolean;
  /** 화면에 그대로 붙일 한 줄 (앞머리 '대조 완료 — ' 등은 부르는 쪽이 붙인다) */
  text: string;
}

/** JSON 숫자로 온 0 이상의 정수만 건수로 읽는다. 그 밖은 모른다(null). */
function countOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export function reconcileResultView(j: unknown): ReconcileResultView {
  const o: any = j && typeof j === 'object' ? j : {};
  const counts: ReconcileCounts = {
    resolved: countOf(o.resolved),
    stillOpen: countOf(o.stillOpen),
    stillUnknown: countOf(o.stillUnknown),
    needsAttention: countOf(o.needsAttention),
  };
  const readable = counts.resolved != null && counts.stillOpen != null
    && counts.stillUnknown != null && counts.needsAttention != null;

  if (!readable) {
    return {
      counts, readable, settled: false,
      text: '대조 응답의 건수를 읽지 못했습니다 — 남은 미확정 주문이 없다는 뜻이 아닙니다',
    };
  }
  const { resolved, stillOpen, stillUnknown, needsAttention } = counts as Required<{ [K in keyof ReconcileCounts]: number }>;
  const text = `${resolved}건 확정`
    + (stillOpen ? ` · ${stillOpen}건은 거래소에 아직 열려 있음` : '')
    + (stillUnknown ? ` · ${stillUnknown}건은 거래소에도 없어 아직 모름` : '')
    + (needsAttention ? ` · ${needsAttention}건은 자동으로 판단하지 못해 '확인 필요'로 표시함` : '');
  return { counts, readable, settled: stillUnknown === 0, text };
}
