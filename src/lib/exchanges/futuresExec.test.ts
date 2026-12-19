// src/lib/exchanges/futuresExec.test.ts
//
// **Gate 잡이 Gate로 나가는가.** 그리고 모르는 거래소가 바이낸스로
// 떨어지지 않는가.
//
// 이 파일이 못 박는 것은 화면에서 안 보이는 것들이다. 거래소를 잘못
// 고르면 대개 서명이 실패해서 "키가 틀렸다"로 보이고, 실패하지 않는
// 조합이 하나라도 있으면 **남의 계좌에 주문이 나간다.**
//
// 마지막 묶음은 네트워크를 가로채서 **실제로 어느 호스트로 나가는지**
// 확인한다. 판정 함수만 맞고 배선이 틀린 경우가 이 저장소에서 반복됐다 —
// 만들어 놓고 배선을 안 함.

import { test, eq, assert } from '../../test/harness';
import { netTest, withFetch } from '../../test/netStub';
import {
  resolveExecExchange, jobExchangeCheck, leverageVerdict, unknownResultVerdict, futuresCountOpen,
  reconcileDecision, futuresPlaceOrder, futuresFindOrderByClientId,
  positionModeVerdict, closeModeVerdict, __clearPositionModeCache, futuresSetTpsl,
  UNSUPPORTED_EXCHANGE, EXCHANGE_MISMATCH, type ExecTarget,
} from './futuresExec';
import { __clearGateSpecCache } from './gateFutures';
import { planTrail } from '../engine/trailPlan';
import { roundTrigger, exitFromFill, fillBasis } from '../engine/fillBasedExit';

const GATE_TESTNET = 'api-testnet.gateapi.io';
const GATE_LIVE = 'api.gateio.ws';
const BINANCE_TESTNET = 'demo-fapi.binance.com';

export function runFuturesExecTests() {
  console.log('[실행기 — 거래소 판정]');

  test('binance와 gate만 실행한다', () => {
    eq(resolveExecExchange('binance').exchange, 'binance');
    eq(resolveExecExchange('gate').exchange, 'gate');
    eq(resolveExecExchange('gateio').exchange, 'gate');
    eq(resolveExecExchange('gate.io').exchange, 'gate');
  });

  test('모르는 거래소는 binance로 떨어지지 않는다', () => {
    for (const raw of ['bybit', 'okx', 'upbit', 'kis', 'bithumb', 'coinbase']) {
      const r = resolveExecExchange(raw);
      eq(r.exchange, null, `${raw}가 실행 가능으로 판정됐다`);
      eq(r.code, UNSUPPORTED_EXCHANGE);
      assert(r.message.includes(raw), '어느 거래소였는지 메시지에 남아야 한다');
    }
  });

  test('빈 값·null도 막는다 — 기본값이 없다', () => {
    for (const raw of [null, undefined, '', '   ']) {
      eq(resolveExecExchange(raw as any).exchange, null, `${JSON.stringify(raw)}가 통과했다`);
    }
  });

  console.log('[실행기 — 잡과 연결의 거래소가 같은가]');

  test('같으면 통과', () => {
    eq(jobExchangeCheck('binance', 'binance').ok, true);
    eq(jobExchangeCheck('gate', 'gateio').ok, true);   // 이름만 다르고 같은 거래소
  });

  test('다르면 실행하지 않는다 — 어느 쪽이 맞는지 고를 수 없다', () => {
    const r = jobExchangeCheck('binance', 'gate');
    eq(r.ok, false);
    eq(r.code, EXCHANGE_MISMATCH);
  });

  test('잡에 거래소가 없으면 연결을 따른다 (옛 행)', () => {
    const r = jobExchangeCheck(null, 'gate');
    eq(r.ok, true);
    eq(r.code, 'JOB_EXCHANGE_MISSING');
  });

  test('연결이 지원 밖이면 잡이 뭐라 적었든 막는다', () => {
    eq(jobExchangeCheck('binance', 'bybit').ok, false);
    eq(jobExchangeCheck('binance', 'bybit').code, UNSUPPORTED_EXCHANGE);
  });

  console.log('[실행기 — 배율 되읽기]');

  test('요청과 실제가 같으면 통과', () => {
    const r = leverageVerdict(100, 100, 100);
    eq(r.ok, true); eq(r.code, 'MATCH'); eq(r.observed, 100);
  });

  test('실제가 더 높으면 막는다 — 청산가가 계산보다 가깝다', () => {
    const r = leverageVerdict(50, 50, 100);
    eq(r.ok, false); eq(r.code, 'HIGHER_THAN_REQUESTED'); eq(r.observed, 100);
  });

  test('거래소가 낮게 잡아도 막는다 — 100배 전략이 75배로 도는 것은 다른 전략이다', () => {
    const r = leverageVerdict(100, 75, 75);
    eq(r.ok, false, '75배로 통과시켰다');
    eq(r.code, 'VENUE_CAPPED'); eq(r.observed, 75);
    assert(r.message.includes('100'), '요청한 100배가 메시지에 남아야 한다');
    assert(r.message.includes('75'), '실제 75배가 메시지에 남아야 한다');
    assert(r.message.includes('그대로'), '전략 설정을 건드리지 않았다고 적어야 한다');
  });

  test('1배라도 다르면 막는다 — 안전한 방향이라는 이유로 통과시키지 않는다', () => {
    eq(leverageVerdict(100, 99, 99).ok, false);
    eq(leverageVerdict(10, 9, 9).ok, false);
    eq(leverageVerdict(3, 2, 2).ok, false);
  });

  test('되읽기가 실패하면 설정 응답으로 판정하지 않는다 — 그건 "받았다"이지 "됐다"가 아니다', () => {
    const r = leverageVerdict(75, 75, null);
    eq(r.ok, false, '설정 응답만 보고 통과시켰다');
    eq(r.code, 'UNVERIFIED'); eq(r.observed, null);
    assert(r.message.includes('75배'), '설정 응답 값은 참고로 남아야 한다');
  });

  test('설정 응답이 무엇이든 판정은 되읽은 값만 쓴다', () => {
    // 설정 응답 100 · 되읽음 50 → 되읽은 50이 요청과 다르므로 막힌다
    eq(leverageVerdict(100, 100, 50).code, 'VENUE_CAPPED');
    // 설정 응답 50 · 되읽음 100 → 되읽은 100이 요청보다 높으므로 막힌다
    eq(leverageVerdict(50, 50, 100).code, 'HIGHER_THAN_REQUESTED');
    // 설정 응답이 요청과 같아도, 되읽지 못했으면 통과가 아니다
    eq(leverageVerdict(100, 100, null).code, 'UNVERIFIED');
  });

  test('둘 다 못 읽으면 주문하지 않는다 — 확인하지 못한 것은 통과가 아니다', () => {
    const r = leverageVerdict(100, null, null);
    eq(r.ok, false); eq(r.code, 'UNVERIFIED'); eq(r.observed, null);
  });

  test('0과 null은 배율이 아니다 — 되읽은 0을 100배로 읽지 않는다', () => {
    // Gate는 leverage 0이 교차 마진이다. 0을 배율로 쓰면 안 된다.
    const r = leverageVerdict(100, 0, 0);
    eq(r.ok, false); eq(r.code, 'UNVERIFIED');
  });

  test('요청과 실제가 같을 때만 통과한다 — 통과 경로는 이것 하나다', () => {
    eq(leverageVerdict(100, 100, 100).ok, true);
    eq(leverageVerdict(100, 100, 100).code, 'MATCH');
  });

  test('배율을 지정하지 않았으면 검사하지 않는다', () => {
    eq(leverageVerdict(null, null, null).code, 'NOT_REQUESTED');
    eq(leverageVerdict(0, null, null).code, 'NOT_REQUESTED');
  });

  console.log('[실행기 — 포지션 모드]');

  test('헤지 모드는 막는다 — 단방향 주문은 거래소가 거부한다', () => {
    const r = positionModeVerdict('HEDGE');
    eq(r.ok, false); eq(r.code, 'HEDGE_BLOCKED');
    assert(r.message.includes('단방향'), '무엇으로 바꿔야 하는지 적혀야 한다');
    assert(r.message.includes('키·수량·잔고 문제가 아닙니다'),
      '엉뚱한 곳을 뒤지지 않게 하는 문장이 있어야 한다');
  });

  test('단방향이면 통과', () => {
    const r = positionModeVerdict('ONE_WAY');
    eq(r.ok, true); eq(r.code, 'ONE_WAY');
  });

  test('못 읽으면 신규 진입을 막는다 — 헤지였다면 반대 포지션이 열릴 수 있다', () => {
    const r = positionModeVerdict(null, '타임아웃');
    eq(r.ok, false, '못 읽었는데 진입을 허용했다');
    eq(r.code, 'UNKNOWN'); eq(r.mode, null);
    assert(r.message.includes('타임아웃'), '왜 못 읽었는지 남아야 한다');
  });

  test('★ "청산은 언제나 된다"고 적지 않는다 — 종료도 모드를 본다', () => {
    // 이 문장이 실제로 들어 있었다. 그런데 closeSymbolPosition은 모드를
    // 못 읽으면 청산을 보내지 않는다 — 화면과 감시가 다른 말을 했다.
    for (const m of [null, 'HEDGE', 'ONE_WAY'] as const) {
      const msg = positionModeVerdict(m as any).message;
      assert(!msg.includes('언제나 닫을 수 있습니다'), `사실이 아닌 문장이 남아 있습니다 (${m})`);
      assert(!msg.includes('청산은 이 검사를 받지 않습니다'), `사실이 아닌 문장이 남아 있습니다 (${m})`);
    }
  });

  console.log('[실행기 — 종료 모드 판정]');

  // ★ 종료 요청으로 **반대 포지션이 생기지 않는다**가 이 판정의 불변식이다.
  //   Binance는 positionSide 없는 reduceOnly를, Gate는 auto_size를 보낸다.
  //   둘 다 양방향 계좌에서의 처리를 공식 문서로 확인하지 못했다.

  test('단방향 + LONG 청산은 통과한다 (binance)', () => {
    const v = closeModeVerdict({ exchange: 'binance', mode: 'ONE_WAY', positionSide: 'LONG' });
    eq(v.ok, true); eq(v.code, 'ONE_WAY'); eq(v.strandsOpenPosition, false);
  });

  test('단방향 + SHORT 청산은 통과한다 (binance)', () => {
    eq(closeModeVerdict({ exchange: 'binance', mode: 'ONE_WAY', positionSide: 'SHORT' }).ok, true);
  });

  test('Gate 단방향은 방향 인자 없이도 통과한다 — auto_size가 정한다', () => {
    const v = closeModeVerdict({ exchange: 'gate', mode: 'ONE_WAY', positionSide: null });
    eq(v.ok, true); eq(v.code, 'ONE_WAY');
  });

  test('★ 양방향 LONG 청산은 막는다 — 규격 미확인', () => {
    const v = closeModeVerdict({ exchange: 'binance', mode: 'HEDGE', positionSide: 'LONG' });
    eq(v.ok, false); eq(v.code, 'HEDGE_UNVERIFIED');
    eq(v.strandsOpenPosition, true, '이미 열린 포지션이 갇힌다는 사실을 적어야 한다');
    assert(v.message.includes('거래소에서 직접'), '사람이 무엇을 해야 하는지 적어야 한다');
  });

  test('★ 양방향 SHORT 청산도 막는다 (거래소 무관)', () => {
    for (const ex of ['binance', 'gate'] as const) {
      const v = closeModeVerdict({ exchange: ex, mode: 'HEDGE', positionSide: 'SHORT' });
      eq(v.ok, false, `★ ${ex} 양방향에 단방향 규격이 나갔습니다`);
      eq(v.code, 'HEDGE_UNVERIFIED');
    }
  });

  test('★ 모드를 모르면 보내지 않는다 (fail closed)', () => {
    for (const ex of ['binance', 'gate'] as const) {
      const v = closeModeVerdict({ exchange: ex, mode: null, positionSide: 'LONG', error: '타임아웃' });
      eq(v.ok, false); eq(v.code, 'UNKNOWN');
      eq(v.strandsOpenPosition, true);
      assert(v.message.includes('타임아웃'), '왜 못 읽었는지 남아야 한다');
      assert(v.message.includes('자동으로 닫히지 않습니다'), '확인 못 한 것을 "닫힘"으로 읽히게 두지 않는다');
    }
  });

  test('★ 방향을 모르면 binance 청산을 보내지 않는다 — 짐작하면 반대 진입이다', () => {
    for (const side of [null, undefined] as const) {
      const v = closeModeVerdict({ exchange: 'binance', mode: 'ONE_WAY', positionSide: side });
      eq(v.ok, false, '★ 방향 없이 청산을 보냈습니다');
      eq(v.code, 'NO_DIRECTION');
      eq(v.strandsOpenPosition, true);
    }
  });

  test('★ 종료가 막히는 모드에서는 신규 진입도 막힌다 (대칭)', () => {
    // 종료가 막힌 계좌에 진입만 열려 있으면 "열 수는 있고 닫을 수는 없는"
    // 상태가 된다. 두 판정이 같은 관측에서 나온다는 것을 여기서 고정한다.
    for (const m of [null, 'HEDGE'] as const) {
      eq(closeModeVerdict({ exchange: 'binance', mode: m as any, positionSide: 'LONG' }).ok, false);
      eq(positionModeVerdict(m as any).ok, false,
        `★ 종료가 막힌 모드(${m})에서 신규 진입이 허용됩니다`);
    }
  });

  test('★ 진입 차단과 종료 차단을 다른 실패로 적는다', () => {
    // 아직 안 연 것은 불편이고, 이미 열려 있는데 못 닫는 것은 사고다.
    const close = closeModeVerdict({ exchange: 'binance', mode: 'HEDGE', positionSide: 'LONG' });
    const entry = positionModeVerdict('HEDGE');
    eq(close.code, 'HEDGE_UNVERIFIED');
    eq(entry.code, 'HEDGE_BLOCKED');
    assert(close.code !== entry.code, '두 실패가 같은 코드입니다');
  });

  console.log('[실행기 — UNKNOWN 판정]');

  test('타임아웃·연결 끊김은 UNKNOWN이다', () => {
    for (const s of [
      '거래소 응답 없음', 'Request timed out', 'ETIMEDOUT', 'ECONNRESET',
      'socket hang up', 'fetch failed', 'The operation was aborted',
      '응답을 받지 못했습니다',
    ]) {
      assert(unknownResultVerdict(s).unknown, `UNKNOWN으로 안 읽힘: ${s}`);
    }
  });

  test('★ 전송 계층 오류는 재시도를 열지 않는다', () => {
    for (const s of [
      'connect ECONNREFUSED 13.33.1.1:443',
      'getaddrinfo ENOTFOUND fapi.binance.com',
      'connect EHOSTUNREACH', 'connect ENETUNREACH', 'write EPIPE',
      'Client network socket disconnected before secure TLS connection was established',
      'Premature close', 'terminated',
      'UND_ERR_SOCKET',
      'The operation was aborted due to timeout', 'TimeoutError', 'AbortError',
      'fetch failed',
    ]) {
      const v = unknownResultVerdict(s);
      assert(v.unknown, `UNKNOWN으로 안 읽힘: ${s}`);
      eq(v.evidence, 'TRANSPORT', s);
    }
  });

  // ── 기본 방향이 뒤집혔다 ──
  //
  //   예전에는 전송 계층 문구에 **걸리면** UNKNOWN이고 안 걸리면
  //   거절이었다. 즉 **처음 보는 문구가 거절로 읽혀 재시도가 열렸다** —
  //   거래소에 이미 나갔는데 다시 보내면 중복 체결이다. 목록을 늘려도
  //   그 방향은 남는다(목록에 없는 문구는 언제나 생긴다).
  //
  //   지금은 **거절로 읽으려면 거절한 모양이 보여야 한다.**
  test('★ 처음 보는 문구는 재시도를 열지 않는다', () => {
    for (const s of [
      'something went terribly wrong',
      'Gate INVALID_PARAM: contract not found',   // 우리 코드가 만들지 않는 모양
      'order service unavailable',
      'unexpected end of JSON input',             // 200 뒤 파싱 실패 — 이미 접수됐다
      '???',
    ]) {
      const v = unknownResultVerdict(s);
      assert(v.unknown, `처음 보는 문구가 거절로 읽혔다: ${s}`);
      eq(v.evidence, 'UNRECOGNIZED', s);
    }
  });

  test('★ 거래소가 거절한 모양만 재시도를 연다', () => {
    // 이 저장소가 실제로 만드는 거절 문구다.
    //   바이낸스 binanceFutures.ts:56 → `[-2019] msg` 또는 `HTTP 400`
    //   Gate      gateFutures.ts:58   → `Gate 400: msg`
    for (const s of [
      '[-2019] Margin is insufficient', '[-1121] Invalid symbol',
      '[-1111] Precision is over the maximum',
      '[-4164] Order\'s notional must be no smaller than 5',
      '[-1003] Too many requests',
      'HTTP 400', 'HTTP 401', 'HTTP 403', 'HTTP 418',
      'Gate 400: invalid argument', 'Gate 400: BALANCE_NOT_ENOUGH',
      'Gate 401: INVALID_SIGNATURE',
    ]) {
      const v = unknownResultVerdict(s);
      eq(v.unknown, false, `거절인데 UNKNOWN으로 읽힘: ${s}`);
      eq(v.evidence, 'REJECTION_SHAPE', s);
    }
  });

  test('★ 거래소가 스스로 "결과 모름"이라고 답한 코드는 거절이 아니다', () => {
    // 모양은 거절과 같다(`[code] msg`). 공식 문구가 "status unknown"이다.
    for (const s of [
      '[-1007] Timeout waiting for response from backend server. Send status unknown; execution status unknown.',
      '[-1006] An unexpected response was received from the message bus. Execution status unknown.',
      '[-1001] Internal error; unable to process your request.',
      '[-1008] Server is currently overloaded with other requests.',
      '[-1016] This service is no longer available.',
    ]) {
      const v = unknownResultVerdict(s);
      assert(v.unknown, `결과 모름인데 거절로 읽힘: ${s}`);
      assert(v.evidence === 'AMBIGUOUS_CODE' || v.evidence === 'TRANSPORT', `${s} → ${v.evidence}`);
    }
  });

  test('★ 처리된 뒤 응답만 잃었을 수 있는 상태는 거절이 아니다', () => {
    // 5xx는 게이트웨이가 **접수 뒤에** 죽을 수 있다. 408·429도 같다.
    for (const s of [
      'HTTP 500', 'HTTP 502', 'HTTP 503', 'HTTP 504',
      'HTTP 408', 'HTTP 429',
      'Gate 500: INTERNAL', 'Gate 502: bad gateway', 'Gate 429: TOO_MANY_REQUESTS',
    ]) {
      const v = unknownResultVerdict(s);
      assert(v.unknown, `5xx·레이트리밋이 거절로 읽혔다: ${s}`);
      eq(v.evidence, 'AMBIGUOUS_STATUS', s);
    }
  });

  test('★ 보내기 전에 우리가 막은 것은 재시도를 연다', () => {
    // 거래소에 닿은 적이 없다. 이걸 UNKNOWN으로 묶으면 나간 적도 없는
    // 주문이 장부에 미확정으로 쌓이고, 그 미확정이 다음 진입을 막는다.
    for (const s of [
      'LIMIT은 가격 필요',
      '최소 수량 미달', '최소 주문금액 미달',
      'Gate 계약 이름을 만들 수 없습니다 (XRPUSDT)',
      'Gate 계약 수를 계산하지 못했습니다',
      '수량을 거래소 규격에 맞추지 못했습니다',
      'clientOrderId가 없어 대조할 수 없습니다',
    ]) {
      const v = unknownResultVerdict(s);
      eq(v.unknown, false, `전송 전 거부가 UNKNOWN으로 읽힘: ${s}`);
      eq(v.evidence, 'NOT_SENT', s);
    }
  });

  test('★ 빈 문구는 모름이다 — 아무것도 모르면서 재시도를 열지 않는다', () => {
    for (const s of ['', null, undefined, '   ']) {
      const v = unknownResultVerdict(s as any);
      assert(v.unknown, `빈 문구가 거절로 읽혔다: ${JSON.stringify(s)}`);
      eq(v.evidence, 'EMPTY');
    }
  });

  test('★ 재시도를 여는 근거는 둘뿐이다', () => {
    // 근거 이름이 늘어나도 "열리는" 쪽은 명시된 둘이어야 한다.
    const samples = [
      '[-2019] Margin is insufficient', 'HTTP 400', 'Gate 400: x',
      'LIMIT은 가격 필요', 'ECONNRESET', 'HTTP 503', '[-1007] execution status unknown',
      'who knows', '',
    ];
    for (const s of samples) {
      const v = unknownResultVerdict(s);
      if (!v.unknown) {
        assert(v.evidence === 'REJECTION_SHAPE' || v.evidence === 'NOT_SENT',
          `재시도를 여는데 근거가 ${v.evidence}다: ${s}`);
      } else {
        assert(v.reason.length > 0, `UNKNOWN인데 사유가 비었다: ${s}`);
      }
    }
  });

  console.log('[실행기 — UNKNOWN 뒤 대조]');

  test('이미 나갔으면 다시 보내지 않는다', () => {
    const d = reconcileDecision({ ok: true, found: true });
    eq(d.action, 'ALREADY_PLACED'); eq(d.mayResend, false);
  });

  test('안 나간 것이 확인되면 다시 보낼 수 있다', () => {
    const d = reconcileDecision({ ok: true, found: false });
    eq(d.action, 'NOT_PLACED'); eq(d.mayResend, true);
  });

  test('조회 실패는 "없음"이 아니다 — 여기서 헷갈리면 중복 체결이다', () => {
    for (const l of [{ ok: false, found: false }, null, undefined]) {
      const d = reconcileDecision(l as any);
      eq(d.action, 'STILL_UNKNOWN', '조회 실패를 없음으로 읽었다');
      eq(d.mayResend, false);
    }
  });

  console.log('[실행기 — 실제로 어디로 나가는가]');

  // ── 여기서부터는 fetch를 가로챈다 ──
  //
  // `netTest`/`withFetch`는 `src/test/netStub.ts`에 있다. 왜 한 줄로
  // 세우는지, 왜 모르는 주소를 원래 fetch로 넘기는지는 거기 적혀 있다.
  // 예전에는 이 설명과 구현이 이 파일 안에만 있었고, 다른 파일이 같은
  // 함정을 처음부터 다시 밟았다.
  // ── 거래소 호스트로는 **실제 네트워크를 타지 않는다** ──
  //
  // 처음에는 "주문 경로"만 목록으로 골라 가로채고 나머지는 원래 fetch로
  // 넘겼다. 그게 CI를 느리게 만들었다 — 로컬에서 6.7초인 유닛 테스트가
  // CI에서는 몇 분이 지나도 안 끝났다(고친 뒤에는 8초다).
  //
  // 이유: 가로챌 목록에 없던 보조 호출이 **진짜 바이낸스로 나갔다.**
  // `getSymbolPositionRiskEx`가 `/fapi/v1/premiumIndex`를 부르는데 목록에
  // 없었고, GitHub 러너에서 그 요청이 오래 걸렸다. 로컬은 되는데 CI만
  // 느린 모양이 정확히 이것이다.
  //
  // 그래서 규칙을 뒤집었다: **거래소 호스트면 전부 가로챈다.** 모르는
  // 주소는 핸들러의 마지막 줄이 빈 응답으로 답한다 — 느려도 몇 마이크로초다.
  //
  // 예외는 klines 하나다. 같이 도는 `exitMonitor.test.ts`가 그 주소로 실제
  // 봉을 읽는다(그 파일은 fetch를 갈아 끼우지 않는다). 그것까지 가로채면
  // 남의 테스트를 이 파일이 깨뜨린다.
  const EXCHANGE_HOSTS = [GATE_TESTNET, GATE_LIVE, BINANCE_TESTNET, 'fapi.binance.com'];
  const NOT_MINE = /\/klines/;

  /** 이 테스트가 답할 주소인가. 아니면 null을 돌려 원래 fetch로 넘긴다 */
  const mine = (url: string) =>
    EXCHANGE_HOSTS.some(h => url.includes(h)) && !NOT_MINE.test(url);

  netTest('Gate TESTNET 주문은 Gate 테스트넷 호스트로만 나간다', async () => {
    __clearGateSpecCache(); __clearPositionModeCache();
    const t: ExecTarget = { exchange: 'gate', key: 'k', secret: 's', testnet: true };
    let placed: any = null;
    const urls = await withFetch((url, init) => {
      if (!mine(url)) return null;
      // 단방향 계좌 — 이게 없으면 신규 진입이 막힌다(그게 맞는 동작이다)
      if (url.includes('/futures/usdt/accounts')) return { body: { in_dual_mode: false, total: '1000', available: '1000' } };
      if (url.includes('/futures/usdt/contracts/')) {
        // 1계약 = 0.0001 BTC
        return { body: { name: 'BTC_USDT', quanto_multiplier: '0.0001', order_size_min: 1, order_price_round: '0.1' } };
      }
      if (url.includes('/futures/usdt/orders') && init?.method === 'POST') {
        placed = JSON.parse(init.body);
        return { body: { id: 987, contract: 'BTC_USDT', size: placed.size, price: '0', status: 'finished', left: 0, fill_price: '63000' } };
      }
      return { body: {} };
    }, async () => {
      const r = await futuresPlaceOrder(t, {
        symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05,
        clientOrderId: 'job-abc',
      });
      eq(r.ok, true, `주문이 실패했다: ${r.error}`);
      eq(r.status, 'FILLED');
      eq(r.orderId, '987');
    });

    assert(urls.length > 0, '아무 호출도 안 나갔다');
    for (const u of urls) {
      assert(u.includes(GATE_TESTNET), `Gate 테스트넷이 아닌 곳으로 나갔다: ${u}`);
      assert(!u.includes('binance'), `바이낸스로 나갔다: ${u}`);
      assert(!u.includes(GATE_LIVE), `실전 Gate로 나갔다: ${u}`);
    }
    // 0.05 BTC ÷ 0.0001 = 500계약. 매수라 양수.
    eq(placed.size, 500, 'Gate 계약 수가 틀렸다');
    eq(placed.contract, 'BTC_USDT');
    eq(placed.tif, 'ioc');
    assert(String(placed.text).startsWith('t-'), 'Gate 주문 이름 규격(t- 접두사)이 안 붙었다');
  });

  netTest('Gate 매도는 계약 수가 음수다 — 부호가 곧 방향이다', async () => {
    __clearGateSpecCache(); __clearPositionModeCache();
    const t: ExecTarget = { exchange: 'gate', key: 'k', secret: 's', testnet: true };
    let placed: any = null;
    await withFetch((url, init) => {
      if (!mine(url)) return null;
      if (url.includes('/futures/usdt/accounts')) return { body: { in_dual_mode: false, total: '1000', available: '1000' } };
      if (url.includes('/futures/usdt/contracts/')) {
        return { body: { name: 'BTC_USDT', quanto_multiplier: '0.0001', order_size_min: 1, order_price_round: '0.1' } };
      }
      if (url.includes('/futures/usdt/orders') && init?.method === 'POST') {
        placed = JSON.parse(init.body);
        return { body: { id: 1, size: placed.size, status: 'finished', left: 0, fill_price: '63000' } };
      }
      return { body: {} };
    }, async () => {
      await futuresPlaceOrder(t, { symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: 0.05 });
    });
    eq(placed.size, -500);
  });

  netTest('계약 규격을 못 읽으면 Gate 주문을 보내지 않는다 — 10,000배가 나갈 수 있다', async () => {
    __clearGateSpecCache(); __clearPositionModeCache();
    const t: ExecTarget = { exchange: 'gate', key: 'k', secret: 's', testnet: true };
    let posted = 0;
    await withFetch((url, init) => {
      if (!mine(url)) return null;
      if (init?.method === 'POST') posted++;
      if (url.includes('/futures/usdt/accounts')) return { body: { in_dual_mode: false } };
      if (url.includes('/futures/usdt/contracts/')) return { status: 500, body: { message: 'down' } };
      return { body: {} };
    }, async () => {
      const r = await futuresPlaceOrder(t, { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05 });
      eq(r.ok, false);
      eq(r.status, 'REJECTED');
      assert(String(r.error).includes('규격'), `이유가 규격 미확인이어야 한다: ${r.error}`);
    });
    eq(posted, 0, '규격을 모르는데 주문이 나갔다');
  });

  // ── 규격 파서: **거래소가 준 값만 보존한다** ──
  //
  // 예전에는 `minQty`가 없으면 `stepSize`를 대신 넣었다. 바이낸스에서
  // 둘은 서로 다른 규칙이다 — 최소가 0.01인데 단위가 0.001인 종목에서
  // 그 추론은 최소를 열 배 낮춰 잡는다.
  netTest('LOT_SIZE에 minQty가 없으면 그 격자는 null이다 — stepSize로 대신 채우지 않는다', async () => {
    const { getSymbolFilters, __clearFiltersCache } = await import('./binanceFutures');
    __clearFiltersCache();
    await withFetch((url) => {
      if (!url.includes('/fapi/v1/exchangeInfo')) return null;
      return { body: { symbols: [{ symbol: 'AAAUSDT', filters: [
        { filterType: 'LOT_SIZE', stepSize: '0.001' },                          // minQty 없음
        { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
        { filterType: 'PRICE_FILTER', tickSize: '0.1' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
      ] }] } };
    }, async () => {
      const f = await getSymbolFilters('AAAUSDT', true);
      // 지정가 격자를 모르므로 규격 전체를 못 읽은 것으로 본다.
      eq(f, null);
    });
  });

  netTest('MARKET_LOT_SIZE에 minQty가 없으면 시장가 격자만 null이다', async () => {
    const { getSymbolFilters, __clearFiltersCache } = await import('./binanceFutures');
    __clearFiltersCache();
    await withFetch((url) => {
      if (!url.includes('/fapi/v1/exchangeInfo')) return null;
      return { body: { symbols: [{ symbol: 'BBBUSDT', filters: [
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01' },                    // minQty 없음
        { filterType: 'PRICE_FILTER', tickSize: '0.1' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
      ] }] } };
    }, async () => {
      const f = await getSymbolFilters('BBBUSDT', true);
      assert(f != null, '규격을 읽지 못했다');
      eq(f!.limitQty!.stepSize, 0.001);
      eq(f!.limitQty!.minQty, 0.001);
      eq(f!.marketQty, null);          // stepSize만 있다고 만들어 채우지 않는다
      eq(f!.minNotional, 5);
    });
  });

  netTest('필터를 다 읽으면 주문유형별 격자가 따로 남는다', async () => {
    const { getSymbolFilters, __clearFiltersCache } = await import('./binanceFutures');
    __clearFiltersCache();
    await withFetch((url) => {
      if (!url.includes('/fapi/v1/exchangeInfo')) return null;
      return { body: { symbols: [{ symbol: 'CCCUSDT', filters: [
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
        { filterType: 'PRICE_FILTER', tickSize: '0.1' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
      ] }] } };
    }, async () => {
      const f = await getSymbolFilters('CCCUSDT', true);
      eq(f!.limitQty!.stepSize, 0.001);
      eq(f!.marketQty!.stepSize, 0.01);
      eq(f!.marketQty!.minQty, 0.01);
      eq(f!.tickSize, 0.1);
      eq(f!.minNotional, 5);
    });
  });

  netTest('바이낸스 TESTNET 주문은 바이낸스 데모 호스트로 나간다', async () => {
    const t: ExecTarget = { exchange: 'binance', key: 'k', secret: 's', testnet: true };
    const urls = await withFetch((url) => {
      if (!mine(url)) return null;
      if (url.includes('/fapi/v1/positionSide/dual')) return { body: { dualSidePosition: false } };
      if (url.includes('/fapi/v1/exchangeInfo')) {
        return { body: { symbols: [{ symbol: 'BTCUSDT', filters: [
          { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
          // 시장가 주문이라 MARKET_LOT_SIZE가 있어야 규격을 안다.
          // 없으면 신규 진입은 막힌다 — 그게 C4 계약이다.
          { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
          { filterType: 'PRICE_FILTER', tickSize: '0.1' },
        ] }] } };
      }
      return { body: { orderId: 5, symbol: 'BTCUSDT', side: 'BUY', origQty: '0.05', executedQty: '0.05', avgPrice: '63000' } };
    }, async () => {
      const r = await futuresPlaceOrder(t, {
        symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId: 'job-xyz',
      });
      eq(r.ok, true, `주문이 실패했다: ${r.error}`);
      eq(r.orderId, '5');
    });
    for (const u of urls) {
      assert(u.includes(BINANCE_TESTNET), `바이낸스 데모가 아닌 곳으로 나갔다: ${u}`);
      assert(!u.includes('gate'), `Gate로 나갔다: ${u}`);
    }
  });

  // ── 판정이 실제로 주문을 막는가 ──
  //
  // 판정 함수만 고치고 배선을 안 하는 것이 이 저장소의 1번 고장이다.
  // 아래 셋은 **POST가 한 번도 안 나갔는지**를 센다.

  netTest('포지션 모드를 못 읽으면 신규 진입 주문이 나가지 않는다', async () => {
    __clearGateSpecCache(); __clearPositionModeCache();
    const t: ExecTarget = { exchange: 'gate', key: 'k1', secret: 's', testnet: true };
    let posted = 0;
    await withFetch((url, init) => {
      if (!mine(url)) return null;
      if (init?.method === 'POST') posted++;
      // 계좌 조회만 실패한다 — 나머지는 정상
      if (url.includes('/futures/usdt/accounts')) return { status: 500, body: { message: 'rate limit' } };
      if (url.includes('/futures/usdt/contracts/')) {
        return { body: { name: 'BTC_USDT', quanto_multiplier: '0.0001', order_size_min: 1, order_price_round: '0.1' } };
      }
      return { body: { id: 1, size: 500, left: 0, status: 'finished' } };
    }, async () => {
      const r = await futuresPlaceOrder(t, { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05 });
      eq(r.ok, false, '모드를 못 읽었는데 주문이 성공으로 끝났다');
      eq(r.status, 'REJECTED');
    });
    eq(posted, 0, '포지션 모드를 모르는데 주문이 나갔다');
  });

  netTest('청산(reduceOnly)은 포지션 모드를 못 읽어도 나간다 — 못 닫게 만들지 않는다', async () => {
    __clearGateSpecCache(); __clearPositionModeCache();
    const t: ExecTarget = { exchange: 'gate', key: 'k2', secret: 's', testnet: true };
    let orderPosts = 0;
    await withFetch((url, init) => {
      if (!mine(url)) return null;
      if (url.includes('/futures/usdt/accounts')) return { status: 500, body: { message: 'rate limit' } };
      if (url.includes('/futures/usdt/contracts/')) {
        return { body: { name: 'BTC_USDT', quanto_multiplier: '0.0001', order_size_min: 1, order_price_round: '0.1' } };
      }
      if (url.includes('/futures/usdt/orders') && init?.method === 'POST') {
        orderPosts++;
        return { body: { id: 7, size: -500, left: 0, status: 'finished', fill_price: '63000' } };
      }
      return { body: {} };
    }, async () => {
      const r = await futuresPlaceOrder(t, {
        symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: 0.05, reduceOnly: true,
      });
      eq(r.ok, true, `청산이 막혔다: ${r.error}`);
    });
    eq(orderPosts, 1, '청산 주문이 안 나갔다');
  });

  netTest('배율이 요청과 다르면 주문이 나가지 않는다 — 100배 요청에 거래소 75배', async () => {
    __clearGateSpecCache(); __clearPositionModeCache();
    const t: ExecTarget = { exchange: 'binance', key: 'k3', secret: 's', testnet: true };
    let orderPosts = 0;
    await withFetch((url, init) => {
      if (!mine(url)) return null;
      if (url.includes('/fapi/v1/positionSide/dual')) return { body: { dualSidePosition: false } };
      // 설정 응답은 100배라고 답한다 — 그런데 되읽으면 75배다.
      if (url.includes('/fapi/v1/leverage')) return { body: { leverage: 100, symbol: 'BTCUSDT' } };
      if (url.includes('/fapi/v2/positionRisk')) {
        return { body: [{ symbol: 'BTCUSDT', positionAmt: '0', entryPrice: '0', markPrice: '63000',
          leverage: '75', marginType: 'isolated', liquidationPrice: '0', unRealizedProfit: '0' }] };
      }
      if (url.includes('/fapi/v1/order')) { orderPosts++; return { body: { orderId: 9 } }; }
      return { body: {} };
    }, async () => {
      const r = await futuresPlaceOrder(t, {
        symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, leverage: 100,
      });
      eq(r.ok, false, '배율이 75배인데 100배 주문이 나갔다');
      eq(r.status, 'REJECTED');
      assert(String(r.error).includes('75'), `실제 배율이 사유에 남아야 한다: ${r.error}`);
    });
    eq(orderPosts, 0, '배율이 요청과 다른데 주문이 나갔다');
  });

  netTest('Gate 조회 실패는 "주문 없음"이 아니다', async () => {
    const t: ExecTarget = { exchange: 'gate', key: 'k', secret: 's', testnet: true };
    await withFetch((url) => (mine(url) ? { status: 500, body: { message: 'rate limit' } } : null), async () => {
      const r = await futuresFindOrderByClientId(t, 'BTCUSDT', 'job-abc');
      eq(r.ok, false, '조회 실패인데 ok로 읽혔다');
      eq(reconcileDecision(r).mayResend, false);
    });
  });

  netTest('Gate ioc가 한 계약도 못 붙이면 체결로 적지 않는다', async () => {
    __clearGateSpecCache(); __clearPositionModeCache();
    const t: ExecTarget = { exchange: 'gate', key: 'k', secret: 's', testnet: true };
    await withFetch((url, init) => {
      if (!mine(url)) return null;
      if (url.includes('/futures/usdt/accounts')) return { body: { in_dual_mode: false, total: '1000', available: '1000' } };
      if (url.includes('/futures/usdt/contracts/')) {
        return { body: { name: 'BTC_USDT', quanto_multiplier: '0.0001', order_size_min: 1, order_price_round: '0.1' } };
      }
      if (url.includes('/futures/usdt/orders') && init?.method === 'POST') {
        // 200 + finished 인데 left가 그대로다 = 하나도 안 붙었다
        return { body: { id: 3, size: 500, left: 500, status: 'finished' } };
      }
      return { body: {} };
    }, async () => {
      const r = await futuresPlaceOrder(t, { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05 });
      eq(r.ok, false, '체결 0인데 성공으로 읽혔다');
      eq(r.status, 'UNFILLED');
      eq(r.filledQty, 0);
    });
  });

  // ── Gate 잔여 세기: 조건부 주문만 남은 계약을 못 찾던 눈먼 자리 ──
  //
  // 예전에는 훑을 계약을 **포지션과 일반 주문에서만** 만들었다.
  // 그래서 이 상태에 눈이 멀었다:
  //
  //   포지션      0
  //   일반 주문   0
  //   조건부      손절 1개  ← 이 계약을 알아낼 단서가 아무 데도 없다
  //
  // 훑을 계약이 없으니 조건부 0건이 되고 킬스위치가 '정리 완료'라고
  // 말한다. **최종 보증이 거기서 깨진다.**
  const GATE_T = 'https://api-testnet.gateapi.io';
  const gateTarget: any = { exchange: 'gate', key: 'k', secret: 's', testnet: true };

  netTest('포지션·일반주문이 0이어도 조건부 주문을 찾아낸다', async () => {
    await withFetch((url) => {
      if (url.includes('/futures/usdt/price_orders')) {
        // contract 필터 없이 전부 조회 — 계약을 몰라도 나온다
        return { body: [{ id: 1, contract: 'BTC_USDT' }] };
      }
      if (url.includes('/futures/usdt/positions')) return { body: [] };
      if (url.includes('/futures/usdt/orders')) return { body: [] };
      return url.startsWith(GATE_T) ? { body: [] } : null;
    }, async () => {
      const r = await futuresCountOpen(gateTarget);
      eq(r.positions, 0);
      eq(r.orders, 1, '조건부 주문만 남은 계약을 못 찾았다 — 킬스위치가 정리 완료라고 말한다');
      eq(r.error, null);
    });
  });

  netTest('전체 조회는 contract 없이 나간다', async () => {
    const urls = await withFetch((url) => {
      if (url.startsWith(GATE_T)) return { body: [] };
      return null;
    }, async () => { await futuresCountOpen(gateTarget); });
    const po = urls.find(u => u.includes('price_orders'));
    assert(!!po, 'price_orders를 아예 안 불렀다');
    assert(!/contract=/.test(po!), `계약을 추측해서 물어봤다 — ${po}`);
  });

  netTest('전체 조회가 실패하고 훑을 계약도 없으면 0이라고 말하지 않는다', async () => {
    await withFetch((url) => {
      if (url.includes('/futures/usdt/price_orders')) return { status: 500, body: { message: 'boom' } };
      if (url.includes('/futures/usdt/positions')) return { body: [] };
      if (url.includes('/futures/usdt/orders')) return { body: [] };
      return url.startsWith(GATE_T) ? { body: [] } : null;
    }, async () => {
      const r = await futuresCountOpen(gateTarget);
      eq(r.orders, null, '아무것도 확인 못 했는데 0건이라고 적었다');
      assert(/없다는 뜻이 아닙니다/.test(r.error || ''), r.error || '');
    });
  });

  netTest('전체 조회가 실패해도 계약을 알면 계약별로 훑는다', async () => {
    let n = 0;
    await withFetch((url) => {
      if (url.includes('/futures/usdt/price_orders')) {
        n += 1;
        // 첫 번째(전체 조회)는 실패, 그다음 계약별 조회는 성공
        if (!url.includes('contract=')) return { status: 500, body: {} };
        return { body: [{ id: 9 }] };
      }
      if (url.includes('/futures/usdt/positions')) return { body: [{ contract: 'BTC_USDT', size: 1 }] };
      if (url.includes('/futures/usdt/orders')) return { body: [] };
      return url.startsWith(GATE_T) ? { body: [] } : null;
    }, async () => {
      const r = await futuresCountOpen(gateTarget);
      eq(r.positions, 1);
      eq(r.orders, 1);
      assert(n >= 2, `계약별 조회로 안 내려갔다 (${n}회)`);
    });
  });

  // ── 바이낸스 잔여 세기: 조회 실패가 "0건"이 되던 자리 ──
  //
  // 예전 바이낸스 갈래는 `bf.countOpen`을 그대로 돌려줬다. 그 함수는
  // `getFuturesPositions`·`getFuturesOpenOrders`의 `success`를 보지 않고
  // `(positions || []).length`·`(orders || []).length`를 셌다. 두 조회가
  // 다 실패해도 `{ positions: 0, orders: 0 }` — 킬스위치(워커·라우트)가
  // 그 0을 "잔여 없음"으로 읽고 **완료**를 적는다.
  const binTarget: any = { exchange: 'binance', key: 'k', secret: 's', testnet: true };
  const BIN_POS = '/fapi/v2/positionRisk';
  const BIN_ORD = '/fapi/v1/openOrders';

  netTest('★ 바이낸스 포지션·주문 조회가 둘 다 실패하면 0이라고 말하지 않는다', async () => {
    await withFetch((url) => {
      if (url.includes(BIN_POS) || url.includes(BIN_ORD)) return { status: 503, body: {} };
      return mine(url) ? { body: {} } : null;
    }, async () => {
      const r = await futuresCountOpen(binTarget);
      eq(r.positions, null, '포지션을 못 읽었는데 0개라고 적었다');
      eq(r.orders, null, '주문을 못 읽었는데 0건이라고 적었다');
      assert(!!r.error, '왜 못 셌는지 사유가 없다');
    });
  });

  netTest('★ 바이낸스 200 비배열 응답도 0건이 아니다', async () => {
    await withFetch((url) => {
      if (url.includes(BIN_POS)) return { body: { code: 0, msg: 'weird' } };
      if (url.includes(BIN_ORD)) return { body: null };
      return mine(url) ? { body: {} } : null;
    }, async () => {
      const r = await futuresCountOpen(binTarget);
      eq(r.positions, null);
      eq(r.orders, null);
    });
  });

  netTest('★ 바이낸스 주문 조회만 실패하면 주문 수만 모른다', async () => {
    await withFetch((url) => {
      if (url.includes(BIN_POS)) return { body: [] };
      if (url.includes(BIN_ORD)) return { status: 500, body: { code: -1001, msg: 'Internal error' } };
      return mine(url) ? { body: {} } : null;
    }, async () => {
      const r = await futuresCountOpen(binTarget);
      eq(r.positions, 0, '포지션은 읽었다');
      eq(r.orders, null, '주문을 못 읽었는데 0건이라고 적었다');
    });
  });

  netTest('★ 바이낸스 수량을 못 읽은 포지션 줄은 버리지 않는다 — 있다·모른다', async () => {
    await withFetch((url) => {
      if (url.includes(BIN_POS)) {
        return { body: [{ symbol: 'BTCUSDT', positionAmt: '1.25junk', entryPrice: '0', markPrice: '0',
          unRealizedProfit: '0', leverage: '100', marginType: 'isolated', liquidationPrice: '0' }] };
      }
      if (url.includes(BIN_ORD)) return { body: [] };
      return mine(url) ? { body: {} } : null;
    }, async () => {
      const r = await futuresCountOpen(binTarget);
      eq(r.positions, null, '수량을 못 읽은 포지션을 0개로 셌다');
      eq(r.orders, 0);
    });
  });

  netTest('바이낸스가 정말로 비었으면 0 · 0이다', async () => {
    await withFetch((url) => {
      if (url.includes(BIN_POS)) {
        return { body: [{ symbol: 'BTCUSDT', positionAmt: '0', entryPrice: '0', markPrice: '0',
          unRealizedProfit: '0', leverage: '100', marginType: 'isolated', liquidationPrice: '0' }] };
      }
      if (url.includes(BIN_ORD)) return { body: [] };
      return mine(url) ? { body: {} } : null;
    }, async () => {
      const r = await futuresCountOpen(binTarget);
      eq(r.positions, 0);
      eq(r.orders, 0);
      eq(r.error, null);
    });
  });

  netTest('바이낸스 잔여가 있으면 그대로 센다', async () => {
    await withFetch((url) => {
      if (url.includes(BIN_POS)) {
        return { body: [
          { symbol: 'BTCUSDT', positionAmt: '0.01', entryPrice: '63000', markPrice: '63000',
            unRealizedProfit: '0', leverage: '100', marginType: 'isolated', liquidationPrice: '62500' },
          { symbol: 'ETHUSDT', positionAmt: '0', entryPrice: '0', markPrice: '0',
            unRealizedProfit: '0', leverage: '100', marginType: 'isolated', liquidationPrice: '0' },
        ] };
      }
      if (url.includes(BIN_ORD)) {
        return { body: [{ orderId: 1, symbol: 'BTCUSDT', type: 'STOP_MARKET', side: 'SELL', closePosition: true }] };
      }
      return mine(url) ? { body: {} } : null;
    }, async () => {
      const r = await futuresCountOpen(binTarget);
      eq(r.positions, 1);
      eq(r.orders, 1);
    });
  });

  // ── 발견만 고치고 제거는 못 고친 자리 ──
  //
  // `futuresCountOpen`은 이제 조건부 주문만 남은 계약을 찾아낸다.
  // 그런데 **취소 함수는 아직 포지션·일반주문에서만 계약을 모았다.**
  // 그래서 정확히 그 사고 상태(포지션 0 · 일반 0 · price_order 1)에서
  // `success: true, count: 0, "미체결 주문이 없습니다"`로 즉시 끝났다.
  // 존재는 검출하는데 킬스위치가 스스로 지우지는 못한 것이다.
  netTest('조건부 주문만 남은 계약도 취소 대상에 넣는다', async () => {
    const gf = await import('./gateFutures');
    const deleted: string[] = [];
    await withFetch((url, init) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (url.includes('/futures/usdt/price_orders')) {
        if (method === 'DELETE') { deleted.push(url); return { body: [{ id: 1 }] }; }
        return { body: [{ id: 1, contract: 'BTC_USDT' }] };
      }
      if (url.includes('/futures/usdt/orders')) {
        if (method === 'DELETE') { deleted.push(url); return { body: [] }; }
        return { body: [] };
      }
      if (url.includes('/futures/usdt/positions')) return { body: [] };
      return url.startsWith(GATE_T) ? { body: [] } : null;
    }, async () => {
      const r = await gf.cancelAllOpenOrdersGateFutures('k', 's', true);
      assert(deleted.some(u => u.includes('price_orders') && u.includes('BTC_USDT')),
        '조건부 주문만 남은 계약을 취소하지 않았다 — 킬스위치가 그것을 못 지운다');
      eq(r.count, 1);
    });
  });

  netTest('조건부 조회에 실패하고 계약도 없으면 "없다"고 말하지 않는다', async () => {
    const gf = await import('./gateFutures');
    await withFetch((url) => {
      if (url.includes('/futures/usdt/price_orders')) return { status: 500, body: {} };
      if (url.includes('/futures/usdt/orders')) return { body: [] };
      if (url.includes('/futures/usdt/positions')) return { body: [] };
      return url.startsWith(GATE_T) ? { body: [] } : null;
    }, async () => {
      const r = await gf.cancelAllOpenOrdersGateFutures('k', 's', true);
      eq(r.success, false, '아무것도 확인 못 했는데 취소 성공이라고 적었다');
      eq(r.count, null, '0건이라고 적었다');
      assert(/없다는 뜻이 아닙니다/.test(r.message), r.message);
    });
  });

  netTest('정말로 아무것도 없으면 0건 성공이다', async () => {
    const gf = await import('./gateFutures');
    await withFetch((url) => {
      if (url.includes('/futures/usdt/price_orders')) return { body: [] };
      if (url.includes('/futures/usdt/orders')) return { body: [] };
      if (url.includes('/futures/usdt/positions')) return { body: [] };
      return url.startsWith(GATE_T) ? { body: [] } : null;
    }, async () => {
      const r = await gf.cancelAllOpenOrdersGateFutures('k', 's', true);
      eq(r.success, true);
      eq(r.count, 0);
    });
  });

  // ── 바이낸스 손절 이동: stopPrice가 호가 단위 위에 있는가 ──
  //
  // 트레일링·본전 이동은 `planTrail` → `placeStop` → `futuresSetTpsl`로
  // 나간다. `planTrail`의 새 손절은 `진입가 ± 1R × R배수`라 생 부동소수다
  // (예: 3.477979). Gate 갈래는 `gateStopSpec`이 호가에 올리고, 진입 경로는
  // `roundTrigger`를 지나는데, **바이낸스 갈래만 그대로 보냈다.** 거래소는
  // 호가 단위 밖의 가격을 거절하고(-4014 · -1111), 손절은 옮겨지지 않는다.
  //
  // 이 스텁은 바이낸스처럼 호가 단위 밖의 stopPrice를 거절한다.
  console.log('[실행기 — 바이낸스 손절 가격을 호가 단위에 올린다]');

  const tickStub = (sym: string, tick: string, sent: string[]) => (url: string) => {
    if (!url.includes('demo-fapi.binance.com')) return null;
    if (url.includes('/fapi/v1/exchangeInfo')) {
      return { body: { symbols: [{ symbol: sym, filters: [
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
        { filterType: 'PRICE_FILTER', tickSize: tick },
      ] }] } };
    }
    if (url.includes('/fapi/v1/order')) {
      const sp = new URL(url).searchParams.get('stopPrice') || '';
      sent.push(sp);
      const t = Number(tick);
      const k = Number(sp) / t;
      if (Math.abs(k - Math.round(k)) > 1e-6 || (sp.split('.')[1]?.length ?? 0) > (tick.split('.')[1]?.length ?? 0)) {
        return { status: 400, body: { code: -4014, msg: 'Price not increased by tick size.' } };
      }
      return { body: { orderId: 77, symbol: sym } };
    }
    return null;
  };

  netTest('LONG 트레일링 손절(3.477979)은 호가 0.0001로 **내려서** 나간다 — 거절되지 않는다', async () => {
    const v = planTrail({ side: 'LONG', entryPrice: 3.4567, initialStop: 3.4444,
      currentStop: 3.4444, highWaterR: 2.73, lastPrice: 3.49 });
    eq(v.action, 'MOVE_STOP');
    const sent: string[] = [];
    const t: ExecTarget = { exchange: 'binance', key: 'k', secret: 's', testnet: true };
    await withFetch(tickStub('TRLAUSDT', '0.0001', sent), async () => {
      const r = await futuresSetTpsl(t, { symbol: 'TRLAUSDT', positionSide: 'LONG',
        tpPrice: null, slPrice: v.newStop!, refPrice: null });
      eq(r.ok, true, `손절이 거절됐다: ${r.message}`);
    });
    eq(sent.length, 1);
    // 손절은 진입에서 멀어지는 쪽(LONG은 아래)으로 — 한 틱 일찍 터지지 않게
    eq(sent[0], '3.4779');
  });

  netTest('SHORT 트레일링 손절(59162.33399…)은 호가 0.1로 **올려서** 나간다', async () => {
    const v = planTrail({ side: 'SHORT', entryPrice: 60000.5, initialStop: 60612.3,
      currentStop: 60612.3, highWaterR: 2.37, lastPrice: 58900 });
    eq(v.action, 'MOVE_STOP');
    const sent: string[] = [];
    const t: ExecTarget = { exchange: 'binance', key: 'k', secret: 's', testnet: true };
    await withFetch(tickStub('TRLBUSDT', '0.1', sent), async () => {
      const r = await futuresSetTpsl(t, { symbol: 'TRLBUSDT', positionSide: 'SHORT',
        tpPrice: null, slPrice: v.newStop!, refPrice: null });
      eq(r.ok, true, `손절이 거절됐다: ${r.message}`);
    });
    eq(sent[0], '59162.4');
  });

  netTest('익절도 같은 격자 — LONG 익절은 올린다', async () => {
    const sent: string[] = [];
    const t: ExecTarget = { exchange: 'binance', key: 'k', secret: 's', testnet: true };
    await withFetch(tickStub('TRLCUSDT', '0.01', sent), async () => {
      const r = await futuresSetTpsl(t, { symbol: 'TRLCUSDT', positionSide: 'LONG',
        tpPrice: 101.123456, slPrice: null, refPrice: null });
      eq(r.ok, true, `익절이 거절됐다: ${r.message}`);
    });
    eq(sent[0], '101.13');
  });

  // ── 호가 단위가 10의 거듭제곱이 아닐 때 (0.05 · 0.25 · 0.025) ──
  //
  // `roundTrigger`는 격자에 맞춘 뒤 자릿수를 `round(-log10(tick))`로 잘랐다.
  // 0.1 · 0.01에서는 맞지만 0.05 → 1자리, 0.25 → 1자리, 0.025 → 2자리라
  // 격자에 맞춘 값을 **다시 잘라 한 칸 옮기거나 격자 밖으로 내보냈다**:
  //
  //   LONG 손절 100.26 · 호가 0.25 → 100.25로 내렸다가 toFixed(1) → 100.3
  //
  // 100.3은 격자 밖이라 거래소가 거절하고(-4014), 원래 손절보다 진입 쪽이다.
  // Gate 갈래(`gatePlan`)에 같은 식이 있었다 — 경로가 둘인데 한쪽만 고치면
  // 이 갈래가 남는다. 이 함수는 진입 손절·대조 복구·트레일링이 같이 쓴다.
  const onGrid = (v: number | null, tick: number) =>
    v != null && Math.abs(v / tick - Math.round(v / tick)) < 1e-9;
  const NON_DECIMAL_TICKS: Array<{ side: 'LONG' | 'SHORT'; price: number; tick: number; stop: number; tp: number }> = [
    { side: 'LONG',  price: 100.26, tick: 0.25,  stop: 100.25, tp: 100.5 },
    { side: 'SHORT', price: 100.6,  tick: 0.25,  stop: 100.75, tp: 100.5 },
    { side: 'LONG',  price: 100.37, tick: 0.05,  stop: 100.35, tp: 100.4 },
    { side: 'SHORT', price: 100.33, tick: 0.05,  stop: 100.35, tp: 100.3 },
    { side: 'LONG',  price: 1.0374, tick: 0.025, stop: 1.025,  tp: 1.05 },
    { side: 'SHORT', price: 1.0374, tick: 0.025, stop: 1.05,   tp: 1.025 },
  ];
  for (const c of NON_DECIMAL_TICKS) {
    test(`roundTrigger ${c.side} 손절 ${c.price} · 호가 ${c.tick} → ${c.stop} (격자 위, 진입에서 멀어지는 쪽)`, () => {
      const r = roundTrigger(c.price, c.side, 'STOP', c.tick);
      assert(onGrid(r.price, c.tick), `격자 밖: ${r.price}`);
      eq(r.price, c.stop);
      assert(c.side === 'LONG' ? r.price! <= c.price : r.price! >= c.price,
        `손절이 진입 쪽으로 옮겨졌다: ${c.price} → ${r.price}`);
    });
    test(`roundTrigger ${c.side} 익절 ${c.price} · 호가 ${c.tick} → ${c.tp} (격자 위, 불리한 쪽)`, () => {
      const r = roundTrigger(c.price, c.side, 'TAKE_PROFIT', c.tick);
      assert(onGrid(r.price, c.tick), `격자 밖: ${r.price}`);
      eq(r.price, c.tp);
      assert(c.side === 'LONG' ? r.price! >= c.price : r.price! <= c.price,
        `익절이 진입 쪽으로 옮겨졌다: ${c.price} → ${r.price}`);
    });
  }

  test('roundTrigger 10의 거듭제곱 호가(0.1 · 0.01 · 0.0001)는 그대로다 — 회귀 대조군', () => {
    eq(roundTrigger(60123.47, 'LONG', 'STOP', 0.1).price, 60123.4);
    eq(roundTrigger(60123.41, 'SHORT', 'STOP', 0.1).price, 60123.5);
    eq(roundTrigger(3.4561, 'LONG', 'TAKE_PROFIT', 0.01).price, 3.46);
    eq(roundTrigger(3.4569, 'SHORT', 'TAKE_PROFIT', 0.01).price, 3.45);
    eq(roundTrigger(3.477979, 'LONG', 'STOP', 0.0001).price, 3.4779);
  });

  test('exitFromFill 호가 0.25 — 체결가 기준 손절도 격자 위·진입에서 멀어지는 쪽', () => {
    // 100.4 × (1 − 0.14%) = 100.25944 → 0.25 격자 내림 100.25.
    // 예전 식은 toFixed(1)로 100.3을 만들었다(격자 밖, 진입 쪽).
    const e = exitFromFill({ side: 'LONG', basis: fillBasis({ avgPrice: 100.4, filledQty: 1 }),
      stopPct: 0.14, tickSize: 0.25 });
    eq(e.ok, true, e.reason);
    eq(e.stop, 100.25);
  });

  netTest('바이낸스 LONG 손절 100.26 · 호가 0.25 → 100.25로 나간다 — 거절(-4014)되지 않는다', async () => {
    const sent: string[] = [];
    const t: ExecTarget = { exchange: 'binance', key: 'k', secret: 's', testnet: true };
    await withFetch(tickStub('TRLQUSDT', '0.25', sent), async () => {
      const r = await futuresSetTpsl(t, { symbol: 'TRLQUSDT', positionSide: 'LONG',
        tpPrice: null, slPrice: 100.26, refPrice: null });
      eq(r.ok, true, `손절이 거절됐다: ${r.message}`);
    });
    eq(sent.length, 1);
    eq(sent[0], '100.25');
  });

  netTest('규격을 못 읽으면 가격을 지어내지 않고 그대로 보낸다 — 손절 자체는 막지 않는다', async () => {
    const sent: string[] = [];
    const t: ExecTarget = { exchange: 'binance', key: 'k', secret: 's', testnet: true };
    await withFetch((url) => {
      if (!url.includes('demo-fapi.binance.com')) return null;
      if (url.includes('/fapi/v1/exchangeInfo')) return { status: 500, body: {} };
      if (url.includes('/fapi/v1/order')) {
        sent.push(new URL(url).searchParams.get('stopPrice') || '');
        return { body: { orderId: 78, symbol: 'TRLDUSDT' } };
      }
      return null;
    }, async () => {
      const r = await futuresSetTpsl(t, { symbol: 'TRLDUSDT', positionSide: 'LONG',
        tpPrice: null, slPrice: 3.477979, refPrice: null });
      eq(r.ok, true, r.message);
    });
    eq(sent.length, 1, '규격 조회 실패로 손절이 아예 안 나갔다');
    eq(sent[0], '3.477979');
  });

  // ── 상태 대조: Gate 포지션 수량이 깨졌을 때 ──
  //
  // `getPositionsGateFutures`는 `Number(size) !== 0`으로 거른다. 'NaN'은
  // 거기를 통과한다. 그 행을 대조가 `qty: 0`으로 옮기면 "읽었고, 0이다"가
  // 되어 대조가 성공으로 끝난다 — 확인하지 못한 것을 통과로 적는 자리다.
  netTest('Gate 포지션 수량을 못 읽으면 대조는 도달 불가다 — qty 0으로 적지 않는다', async () => {
    const { gatherAndReconcile } = await import('../engine/reconcileCheck');
    // 어떤 체인이든 받아 주고, await하면 빈 결과를 주는 가짜 DB
    const conn = { exchange_id: 'gate', api_key: 'k', api_secret_enc: '', has_withdrawal: false };
    const chain = (final: any): any => new Proxy(function () {}, {
      get: (_t, p) => {
        if (p === 'then') return (res: any) => res(final);
        if (p === 'maybeSingle') return () => Promise.resolve({ data: conn, error: null });
        return () => chain(final);
      },
      apply: () => chain(final),
    });
    const sb = { from: () => chain({ data: [], error: null }) };

    let r: any = null;
    await withFetch((url) => {
      if (!url.startsWith(GATE_T)) return null;
      if (url.includes('/futures/usdt/positions')) {
        return { body: [{ contract: 'BTC_USDT', size: 'NaN', leverage: '100' }] };
      }
      return { body: [] };
    }, async () => { r = await gatherAndReconcile(sb, 'u1', true, 'c1'); });

    eq(r.reachable, false,
      `수량을 모르는 포지션을 대조했다 — ${JSON.stringify(r.exchangePositions)}`);
    assert(/수량/.test(String(r.error || '')), `이유가 수량을 말하지 않는다: ${r.error}`);
  });
}
