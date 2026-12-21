// src/lib/engine/stopMove.ts
//
// **손절을 옮기는 순서. 여기서 틀리면 손절 없는 포지션이 남는다.**
//
// 지켜야 하는 순서
// ────────────────
//   ① 새 손절을 건다
//   ② 새 주문 번호를 장부에 적는다
//   ③ **적히고 나서** 기존 손절을 취소한다
//
// ②를 건너뛰고 ③을 하면 어떻게 되는가
// ────────────────────────────────────
// 새 손절은 거래소에 걸려 있는데 그 번호가 장부에 없다. 그러면:
//
//   · 고아 정리(orphanSweep)가 "내 번호가 아니다"라며 그것을 남긴다
//     — 그건 그나마 낫다
//   · 다음 주기의 소유권 판정이 그 손절을 남의 것으로 본다
//   · 그리고 **기존 손절은 이미 취소됐다.** 앱이 아는 손절이 하나도
//     없는 상태로 포지션이 남는다
//
// 그래서 **장부 기록이 실패하면 기존 손절을 건드리지 않는다.**
// 잠깐 손절이 둘이 되는 쪽을 고른다 — 둘 다 전량 종료라 먼저 닿는
// 쪽이 닫고 나머지는 무효가 된다. **겹치는 편이 비는 것보다 안전하다.**

import { hasStopOrderId } from './stopLedger';

export type StopMoveCode =
  /** 새 손절을 걸고 · 적고 · 옛 것을 치웠다 */
  | 'MOVED'
  /** 새 손절을 못 걸었다. 기존 손절은 그대로 살아 있다 */
  | 'PLACE_FAILED'
  /** 걸었는데 장부에 못 적었다. **기존 손절을 남긴다** */
  | 'RECORD_FAILED'
  /** 걸고 적었는데 옛 것을 못 치웠다. 손절이 둘이다 — 비는 것보다 낫다 */
  | 'OLD_STOP_REMAINS';

export interface StopMoveResult {
  code: StopMoveCode;
  ok: boolean;
  newOrderId: string | null;
  cancelledOld: number;
  /** 기존 손절이 아직 살아 있는가 */
  oldStopKept: boolean;
  reason: string;
}

/**
 * 손절 이동을 순서대로 실행한다.
 *
 * 거래소도 DB도 여기서 직접 부르지 않는다 — 전부 인자로 받는다.
 * 그래야 "기록이 실패하면 취소를 부르지 않는다"를 **호출 횟수로**
 * 확인할 수 있다.
 */
export async function moveStopSafely(i: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  newStop: number;
  /** 새 손절을 건다 */
  place: (stopPrice: number) => Promise<{ ok: boolean; orderId: string | null; message?: string }>;
  /** 새 주문 번호를 장부에 적는다. **실패하면 취소하지 않는다** */
  record: (orderId: string | null) => Promise<{ ok: boolean; message?: string }>;
  /**
   * 방금 건 것 외의 손절을 취소한다.
   *
   * `skipped: true`는 **부르지 않았다**는 뜻이다(실행 권한 상실 등).
   * 0건 취소와 구분해야 한다 — 0건은 "지울 것이 없었다"이고, 건너뜀은
   * "지울 것이 있는데 손대지 않았다"다. 뒤를 성공으로 적으면 옛 손절이
   * 남은 사실이 사라진다.
   *
   * `incomplete: true`는 **불렀지만 정리를 끝냈다고 확인하지 못했다**는
   * 뜻이다 — 주문 목록을 못 읽었거나 일부 취소가 실패했다. `cancelled`는
   * 실제로 치운 수이고, 남은 것이 있을 수 있다.
   */
  cancelOthers: (keepOrderId: string | null)
    => Promise<{ cancelled: number; note?: string; skipped?: boolean; incomplete?: boolean }>;
}): Promise<StopMoveResult> {
  // ── ① 새 손절 ──
  let placed: { ok: boolean; orderId: string | null; message?: string };
  try {
    placed = await i.place(i.newStop);
  } catch (e: any) {
    return { code: 'PLACE_FAILED', ok: false, newOrderId: null, cancelledOld: 0, oldStopKept: true,
      reason: `새 손절을 걸지 못했습니다 (${String(e?.message || e).slice(0, 120)}) — 기존 손절은 그대로입니다` };
  }
  if (!placed?.ok) {
    return { code: 'PLACE_FAILED', ok: false, newOrderId: null, cancelledOld: 0, oldStopKept: true,
      reason: `새 손절을 걸지 못했습니다 (${placed?.message || '사유 없음'}) — 기존 손절은 그대로입니다` };
  }

  // 장부와 취소가 같은 번호를 쓴다. String()이 만든 센티널은 번호가 아니다.
  const keepId = hasStopOrderId(placed.orderId) ? String(placed.orderId).trim() : null;
  // record는 실제로 기존 sl_order_id를 갱신한다. 모르는 번호로 덮으면
  // 살아 있는 옛 손절의 소유 증거까지 잃으므로 기록도 취소도 건너뛴다.
  if (keepId == null) {
    return { code: 'OLD_STOP_REMAINS', ok: true, newOrderId: null,
      cancelledOld: 0, oldStopKept: true,
      reason: '새 손절 접수 뒤 유효한 주문 번호를 확인하지 못해 '
        + '장부 번호를 바꾸거나 옛 손절을 취소하지 않았습니다 — 새 손절 확인이 필요합니다' };
  }

  // ── ② 장부 기록 ──
  let rec: { ok: boolean; message?: string };
  try {
    rec = await i.record(keepId);
  } catch (e: any) {
    rec = { ok: false, message: String(e?.message || e).slice(0, 120) };
  }
  if (!rec?.ok) {
    // **여기서 멈춘다.** 취소를 부르지 않는다.
    return { code: 'RECORD_FAILED', ok: false, newOrderId: keepId,
      cancelledOld: 0, oldStopKept: true,
      reason: `새 손절은 걸었지만 장부에 적지 못했습니다 (${rec?.message || '사유 없음'}) — `
        + '기존 손절을 남깁니다. 손절이 둘인 편이 하나도 없는 것보다 안전합니다' };
  }

  // ── ③ 옛 손절 정리 ──
  //
  // ★ **남길 번호를 모르면 "나머지 취소"를 부르지 않는다.**
  //
  //   거래소가 접수는 했는데 번호를 돌려주지 않으면, 무엇이 방금 건
  //   손절인지 모른다. 그 상태로 "이것 말고 전부 취소"를 부르면 새 손절까지
  //   지울 수 있다(실제 `cancelOtherStops`는 그래서 null이면 0건으로 돌아온다).
  //   그 0건을 "지울 것이 없었다"로 읽어 MOVED · oldStopKept:false로 적으면
  //   **옛 손절이 거래소에 남아 있는데 결과는 "치웠다"가 된다.**
  try {
    const c = await i.cancelOthers(keepId);
    // ★ **건너뛴 것을 "옮겼다"로 적지 않는다.**
    //
    //   새 손절은 걸려 있으므로 실패는 아니다. 하지만 옛 손절도 남아
    //   있으므로 `MOVED`(완전 성공)도 아니다. 그 사실이 결과에 남아야
    //   다음 주인이 다음 회차에 정리할 수 있다.
    if (c?.skipped === true) {
      return { code: 'OLD_STOP_REMAINS', ok: true, newOrderId: keepId,
        cancelledOld: 0, oldStopKept: true,
        reason: `새 손절은 걸고 적었지만 옛 손절 정리를 건너뛰었습니다`
          + `${c?.note ? ` (${c.note})` : ''} — 다음 회차에 정리합니다` };
    }
    const n = Number(c?.cancelled ?? 0);
    // ★ **정리를 끝냈다고 확인하지 못한 것을 "옮겼다"로 적지 않는다.**
    //
    //   주문 목록을 못 읽었으면 0건, 일부 취소가 실패했으면 성공한 수만
    //   돌아온다. 그 숫자만 보고 MOVED · oldStopKept:false로 적으면 옛
    //   손절이 거래소에 남아 있는데 결과는 "치웠다"가 된다.
    if (c?.incomplete === true) {
      return { code: 'OLD_STOP_REMAINS', ok: true, newOrderId: keepId,
        cancelledOld: Number.isFinite(n) ? n : 0, oldStopKept: true,
        reason: `새 손절은 걸고 적었지만 옛 손절 정리를 끝냈다고 확인하지 못했습니다`
          + `${c?.note ? ` (${c.note})` : ''} — 다음 회차에 정리합니다` };
    }
    return { code: 'MOVED', ok: true, newOrderId: keepId,
      cancelledOld: Number.isFinite(n) ? n : 0, oldStopKept: false,
      reason: `손절을 옮겼습니다${c?.note ? ` (${c.note})` : ''}` };
  } catch (e: any) {
    // 새 손절은 걸려 있고 적혀 있다. 옛 것이 남은 것은 위험이 아니라 잡음이다.
    return { code: 'OLD_STOP_REMAINS', ok: true, newOrderId: keepId,
      cancelledOld: 0, oldStopKept: true,
      reason: `새 손절은 걸고 적었지만 옛 손절을 치우지 못했습니다 `
        + `(${String(e?.message || e).slice(0, 120)}) — 다음 주기에 다시 시도합니다` };
  }
}
