// 터미널 「포지션」 탭(모의)이 갱신 실패를 숨기던 것을 고정한다.
//
// `usePaperAccount`는 10초마다 `/api/paper/account`를 다시 읽는다. 실패하면
// `err`를 채우고 **방금까지 보던 포지션 목록은 남겨 둔다**(지우면 "포지션
// 없음"과 구별되지 않는다 — `refreshState.ts`와 같은 이유). 그런데 화면은
// `err`를 **목록이 비었을 때만** 그렸다. 그래서 한 번이라도 포지션을 읽은
// 뒤 조회가 실패하면, 낡은 목록이 아무 표시 없이 「지금의 포지션」으로
// 남았다 — 이미 닫힌 포지션이 열린 것처럼 보인다.
import { test, assert, eq } from '../../test/harness';
import { paperPositionsView, PAPER_POSITIONS_EMPTY_TEXT } from './paperPositionsView';

const POS = [{ id: 'p1', symbol: 'BTCUSDT' }];

export function runPaperPositionsViewTests() {
  test('★★ 갱신이 실패했는데 낡은 목록이 있으면 — 목록과 함께 실패를 적는다', () => {
    const v = paperPositionsView(POS, '모의 계좌를 읽지 못했습니다 (503)');
    eq(v.kind, 'LIST');
    if (v.kind !== 'LIST') return;
    eq(v.positions.length, 1);
    assert(v.staleNotice != null, '실패를 숨기고 낡은 목록을 지금의 목록처럼 보여 줍니다');
    assert(v.staleNotice!.includes('모의 계좌를 읽지 못했습니다 (503)'), `실패 사유가 빠졌습니다: ${v.staleNotice}`);
    assert(/마지막으로 읽은/.test(v.staleNotice!), `낡은 목록이라는 말이 없습니다: ${v.staleNotice}`);
  });

  test('정상 갱신 — 목록만, 경고 없음', () => {
    const v = paperPositionsView(POS, '');
    eq(v.kind, 'LIST');
    if (v.kind !== 'LIST') return;
    eq(v.staleNotice, null);
  });

  test('목록이 비고 실패 — 「포지션 없음」이 아니라 실패를 적는다', () => {
    const v = paperPositionsView([], '조회 실패 (503)');
    eq(v.kind, 'EMPTY');
    if (v.kind !== 'EMPTY') return;
    eq(v.text, '조회 실패 (503)');
    assert(v.text !== PAPER_POSITIONS_EMPTY_TEXT, '못 읽은 것을 「포지션 없음」으로 적었습니다');
  });

  test('목록이 비고 정상 — 「열린 모의 포지션이 없습니다」', () => {
    const v = paperPositionsView([], '');
    eq(v.kind, 'EMPTY');
    if (v.kind !== 'EMPTY') return;
    eq(v.text, PAPER_POSITIONS_EMPTY_TEXT);
  });
}
