// src/lib/engine/stopMove.test.ts
//
// **순서가 곧 안전이다: 걸고 → 적고 → 치운다.**
//
// ②(적기)를 건너뛰고 ③(치우기)을 하면, 새 손절은 거래소에 있는데
// 그 번호가 장부에 없고 **기존 손절은 이미 취소돼 있다.** 앱이 아는
// 손절이 하나도 없는 상태로 포지션이 남는다.
//
// 그래서 아래 테스트는 **취소가 몇 번 불렸는지**를 센다.
import { test, assert, eq } from '../../test/harness';
import { moveStopSafely } from './stopMove';

function harness(o: any = {}) {
  const calls = { place: 0, record: 0, cancel: 0 };
  const run = () => moveStopSafely({
    symbol: 'BTCUSDT', side: 'LONG', newStop: 110,
    place: async () => { calls.place += 1; return o.place ?? { ok: true, orderId: 'sl-new' }; },
    record: async () => { calls.record += 1; return o.record ?? { ok: true }; },
    cancelOthers: async () => { calls.cancel += 1; return o.cancel ?? { cancelled: 1 }; },
  });
  return { calls, run };
}

export function runStopMoveTests() {
  console.log('\n🪜 손절 이동 순서 (걸고 → 적고 → 치운다)');

  test('정상: 걸고 적고 치운다', async () => {
    const h = harness();
    const r = await h.run();
    eq(r.code, 'MOVED', '옮겼다');
    assert(r.ok, '성공');
    eq(r.newOrderId, 'sl-new', '새 번호');
    eq(r.cancelledOld, 1, '옛 것 하나 치움');
    assert(!r.oldStopKept, '옛 손절은 없다');
    eq(h.calls.place, 1, '한 번 건다');
    eq(h.calls.record, 1, '한 번 적는다');
    eq(h.calls.cancel, 1, '한 번 치운다');
  });

  // ══ 이 파일이 존재하는 이유 ══
  test('장부 기록이 실패하면 기존 손절을 치우지 않는다', async () => {
    const h = harness({ record: { ok: false, message: 'DB 오류' } });
    const r = await h.run();
    eq(r.code, 'RECORD_FAILED', '적지 못했다');
    assert(!r.ok, '성공이 아니다');
    eq(h.calls.cancel, 0, '**취소를 부르지 않는다**');
    assert(r.oldStopKept, '기존 손절이 살아 있다');
    assert(r.reason.includes('둘인 편이'), '왜 남기는지 적는다');
  });

  test('장부 기록이 던져도 치우지 않는다', async () => {
    const calls = { cancel: 0 };
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 110,
      place: async () => ({ ok: true, orderId: 'sl-new' }),
      record: async () => { throw new Error('network'); },
      cancelOthers: async () => { calls.cancel += 1; return { cancelled: 1 }; },
    });
    eq(r.code, 'RECORD_FAILED', '적지 못했다');
    eq(calls.cancel, 0, '**취소를 부르지 않는다**');
    assert(r.oldStopKept, '기존 손절 유지');
  });

  test('새 손절을 못 걸면 적지도 치우지도 않는다', async () => {
    const h = harness({ place: { ok: false, orderId: null, message: '거절됨' } });
    const r = await h.run();
    eq(r.code, 'PLACE_FAILED', '못 걸었다');
    eq(h.calls.record, 0, '적을 것이 없다');
    eq(h.calls.cancel, 0, '**기존 손절을 지우지 않는다**');
    assert(r.oldStopKept, '기존 손절이 유일한 방어선이다');
    assert(r.reason.includes('기존 손절은 그대로'), '사실을 적는다');
  });

  test('새 손절 걸기가 던져도 기존 것을 건드리지 않는다', async () => {
    const calls = { record: 0, cancel: 0 };
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 110,
      place: async () => { throw new Error('timeout'); },
      record: async () => { calls.record += 1; return { ok: true }; },
      cancelOthers: async () => { calls.cancel += 1; return { cancelled: 1 }; },
    });
    eq(r.code, 'PLACE_FAILED', '못 걸었다');
    eq(calls.record, 0, '적지 않는다');
    eq(calls.cancel, 0, '치우지 않는다');
  });

  test('옛 손절을 못 치우면 성공이지만 그 사실을 적는다', async () => {
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 110,
      place: async () => ({ ok: true, orderId: 'sl-new' }),
      record: async () => ({ ok: true }),
      cancelOthers: async () => { throw new Error('cancel failed'); },
    });
    eq(r.code, 'OLD_STOP_REMAINS', '손절이 둘이다');
    assert(r.ok, '새 손절은 걸리고 적혔다 — 위험이 아니라 잡음이다');
    assert(r.oldStopKept, '옛 것이 남아 있다');
    assert(r.reason.includes('다음 주기'), '다시 시도한다고 적는다');
  });

  test('취소 개수를 못 읽어도 0으로 두고 성공은 유지한다', async () => {
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 110,
      place: async () => ({ ok: true, orderId: 'sl-new' }),
      record: async () => ({ ok: true }),
      cancelOthers: async () => ({ cancelled: NaN as any }),
    });
    eq(r.code, 'MOVED', '옮겼다');
    eq(r.cancelledOld, 0, '못 읽은 개수를 지어내지 않는다');
  });

  test('주문 번호를 못 받으면 기존 장부 번호를 덮어쓰지 않는다', async () => {
    const seen: any[] = [];
    let storedId: string | null = 'sl-owned-old';
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 110,
      place: async () => ({ ok: true, orderId: null }),
      record: async (id) => { seen.push(id); storedId = id; return { ok: true }; },
      cancelOthers: async () => ({ cancelled: 0 }),
    });
    eq(seen.length, 0, '모르는 번호로 기존 소유 증거를 덮어쓰지 않는다');
    eq(storedId, 'sl-owned-old', '옛 손절의 장부 번호를 보존한다');
    eq(r.code, 'OLD_STOP_REMAINS');
  });

  // ══ 남길 번호를 모르면 옛 손절은 남는다 — 그것을 MOVED로 적지 않는다 ══
  //
  // `venuePositionOps.cancelOtherStops`는 keepId가 null이면 **아무것도
  // 취소하지 않는다**(무엇을 남길지 모르고 지우면 손절 없는 포지션이 된다).
  // 그런데 정본이 그 0건을 "지울 것이 없었다"로 읽어 MOVED · oldStopKept:false
  // 로 적으면, 옛 손절이 거래소에 그대로 있는데 장부 결과는 "치웠다"가 된다.
  test('★ 새 손절 번호를 모르면 옛 것을 치우지 않고 OLD_STOP_REMAINS로 적는다', async () => {
    const calls = { cancel: 0 };
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 110,
      place: async () => ({ ok: true, orderId: null }),
      record: async () => ({ ok: true }),
      cancelOthers: async () => { calls.cancel += 1; return { cancelled: 0 }; },
    });
    eq(calls.cancel, 0, '★ 남길 번호 없이 "나머지 취소"를 부르지 않는다');
    eq(r.code, 'OLD_STOP_REMAINS', '★ 옛 손절이 남았는데 MOVED로 적었습니다');
    eq(r.oldStopKept, true, '★ 옛 손절이 남은 사실이 사라졌습니다');
    eq(r.ok, true, '새 손절은 걸렸으므로 실패는 아니다');
    eq(r.newOrderId, null, '번호를 지어내지 않는다');
    eq(r.cancelledOld, 0);
    assert(/번호/.test(r.reason), r.reason);
  });

  test('빈 문자열 번호도 "모름"이다', async () => {
    const calls = { cancel: 0 };
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'SHORT', newStop: 90,
      place: async () => ({ ok: true, orderId: '' }),
      record: async () => ({ ok: true }),
      cancelOthers: async () => { calls.cancel += 1; return { cancelled: 1 }; },
    });
    eq(calls.cancel, 0, '빈 번호로 나머지를 치우지 않는다');
    eq(r.code, 'OLD_STOP_REMAINS');
    eq(r.oldStopKept, true);
  });

  test('센티널·공백 번호는 장부에 넣지 않고 옛 손절 정리를 열지 않는다', async () => {
    for (const orderId of [null, '', 'undefined', 'null', '0', ' ', ' undefined ', ' null ', ' 0 ']) {
      const recorded: Array<string | null> = [];
      let storedId: string | null = 'sl-owned-old';
      let cancels = 0;
      const r = await moveStopSafely({
        symbol: 'BTCUSDT', side: 'LONG', newStop: 100,
        place: async () => ({ ok: true, orderId }),
        record: async id => { recorded.push(id); storedId = id; return { ok: true }; },
        cancelOthers: async () => { cancels++; return { cancelled: 0 }; },
      });
      eq(recorded.length, 0, `미확인 번호 ${orderId}가 장부 callback에 들어갔다`);
      eq(storedId, 'sl-owned-old', '옛 손절의 장부 번호를 보존한다');
      eq(cancels, 0, `미확인 번호 ${orderId}로 옛 손절 정리를 열었다`);
      eq(r.code, 'OLD_STOP_REMAINS'); eq(r.oldStopKept, true);
      eq(r.newOrderId, null); eq(r.cancelledOld, 0);
    }
  });

  test('정상 번호는 장부·정리·반환에서 같은 정규화 값을 쓴다', async () => {
    const calls: string[] = [];
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'SHORT', newStop: 90,
      place: async () => ({ ok: true, orderId: ' new-1 ' }),
      record: async id => { calls.push(`record:${id}`); return { ok: true }; },
      cancelOthers: async id => { calls.push(`cancel:${id}`); return { cancelled: 1 }; },
    });
    eq(calls.join(','), 'record:new-1,cancel:new-1');
    eq(r.newOrderId, 'new-1'); eq(r.code, 'MOVED'); eq(r.cancelledOld, 1);
  });

  // ══ 건너뛴 정리를 완전 성공으로 숨기지 않는다 ══
  //
  // 임차를 잃으면 옛 손절 취소를 건너뛴다. 새 손절은 걸려 있으니 실패는
  // 아니지만, **옛 것도 남아 있다.** 그 사실이 결과에 없으면 다음 주인이
  // 다음 회차에 정리할 근거가 사라진다.

  test('★ 취소를 건너뛰면 MOVED가 아니라 OLD_STOP_REMAINS다', async () => {
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 100,
      place: async () => ({ ok: true, orderId: 'new-1' }),
      record: async () => ({ ok: true }),
      cancelOthers: async () => ({ cancelled: 0, note: '임차 상실', skipped: true }),
    });
    eq(r.code, 'OLD_STOP_REMAINS', '★ 건너뛴 것을 옮겼다고 적었습니다');
    eq(r.oldStopKept, true, '★ 옛 손절이 남은 사실이 사라졌습니다');
    eq(r.ok, true, '새 손절은 걸렸으므로 실패는 아니다');
    eq(r.newOrderId, 'new-1');
    assert(/건너뛰었습니다/.test(r.reason), r.reason);
    assert(/임차 상실/.test(r.reason), '왜 건너뛰었는지 남아야 한다');
  });

  test('0건 취소와 건너뜀은 다르다', () => {
    // 0건은 "지울 것이 없었다", 건너뜀은 "지울 것이 있는데 손대지 않았다".
    return Promise.all([
      moveStopSafely({
        symbol: 'BTCUSDT', side: 'LONG', newStop: 100,
        place: async () => ({ ok: true, orderId: 'n' }),
        record: async () => ({ ok: true }),
        cancelOthers: async () => ({ cancelled: 0 }),
      }).then(r => { eq(r.code, 'MOVED'); eq(r.oldStopKept, false); }),
      moveStopSafely({
        symbol: 'BTCUSDT', side: 'LONG', newStop: 100,
        place: async () => ({ ok: true, orderId: 'n' }),
        record: async () => ({ ok: true }),
        cancelOthers: async () => ({ cancelled: 0, skipped: true }),
      }).then(r => { eq(r.code, 'OLD_STOP_REMAINS'); eq(r.oldStopKept, true); }),
    ]).then(() => undefined);
  });

  // ══ 정리를 **끝냈다고 확인하지 못한 것**을 MOVED로 적지 않는다 ══
  //
  // `venuePositionOps.cancelOtherStops`는 주문 목록을 못 읽으면
  // `{ cancelled: 0 }`을, 일부 취소가 실패하면 `{ cancelled: 성공 수 }`를
  // 돌려줬다. 둘 다 사유는 note 글자에만 있었고, 정본은 그것을
  // "지울 것이 없었다/다 지웠다"로 읽어 MOVED · oldStopKept:false로 적었다.
  // 옛 손절이 거래소에 남아 있는데 결과는 "치웠다"가 된다 — 다음 회차가
  // 정리할 근거가 사라진다.

  test('★ 주문 목록을 못 읽어 정리하지 못했으면 OLD_STOP_REMAINS다', async () => {
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 100,
      place: async () => ({ ok: true, orderId: 'new-1' }),
      record: async () => ({ ok: true }),
      cancelOthers: async () => ({ cancelled: 0, incomplete: true,
        note: '주문 목록을 읽지 못해 옛 손절을 취소하지 못했습니다' }),
    });
    eq(r.code, 'OLD_STOP_REMAINS', '★ 못 읽은 것을 "지울 것이 없었다"로 적었습니다');
    eq(r.oldStopKept, true, '★ 옛 손절이 남았을 수 있다는 사실이 사라졌습니다');
    eq(r.ok, true, '새 손절은 걸렸으므로 실패는 아니다');
    eq(r.newOrderId, 'new-1');
    eq(r.cancelledOld, 0);
    assert(/읽지 못해/.test(r.reason), '왜 정리하지 못했는지 남아야 한다 — ' + r.reason);
  });

  test('★ 일부 취소가 실패했으면 성공한 수는 세되 OLD_STOP_REMAINS다', async () => {
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'SHORT', newStop: 90,
      place: async () => ({ ok: true, orderId: 'new-2' }),
      record: async () => ({ ok: true }),
      cancelOthers: async () => ({ cancelled: 1, incomplete: true,
        note: '옛 손절 1건을 취소하지 못했습니다' }),
    });
    eq(r.code, 'OLD_STOP_REMAINS', '★ 취소 실패가 남았는데 MOVED로 적었습니다');
    eq(r.oldStopKept, true);
    eq(r.cancelledOld, 1, '실제로 치운 수는 그대로 센다');
  });

  test('★ 정본 cancelOtherStops의 "목록 못 읽음" 결과를 그대로 넣어도 MOVED가 아니다', async () => {
    // 거래소에 나가지 않는 경로: 계약 이름을 만들 수 없는 심볼이면
    // `readProtectiveOrders`가 네트워크 없이 null을 돌려준다.
    const { cancelOtherStops } = await import('./venuePositionOps');
    const creds = { exchange: 'gate', apiKey: 'k', apiSecret: 's', testnet: true } as any;
    const real = await cancelOtherStops(creds, '', 'LONG', 'keep-1');
    eq(real.cancelled, 0);
    const r = await moveStopSafely({
      symbol: 'BTCUSDT', side: 'LONG', newStop: 100,
      place: async () => ({ ok: true, orderId: 'keep-1' }),
      record: async () => ({ ok: true }),
      cancelOthers: async () => real,
    });
    eq(r.code, 'OLD_STOP_REMAINS', '★ 두 파일 사이에서 "못 읽음"이 "지울 것 없음"이 됐습니다');
    eq(r.oldStopKept, true);
  });
}
