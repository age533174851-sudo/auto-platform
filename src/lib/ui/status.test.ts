// src/lib/ui/status.test.ts
//
// 스크린샷에서 실제로 본 것들을 못 박는다:
//   `0.00000000 USDT` + "계좌가 없습니다"가 **동시에** 떠 있었고,
//   `column paper_accounts.started_at does not exist`가 빨간 박스에 있었고,
//   '확인 불가'가 한 화면에 열다섯 번 있었다.
import { test, eq, assert } from '../../test/harness';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { showBinanceTestnetDiagnosis } from './binanceDiagnosisGate';
import {
  STATUS_TONE, STATUS_LABEL, envView, ENV_VIEW,
  accountStatusOf, unknownSummaryOf, looksLikeRawError, splitDiagnostics, statusNotice,
} from './status';
import { UNKNOWN_LABEL } from './display';
import { readSafetyStatus, killActionResult } from './safetyPanel';

export function runStatusTests() {

  test('TESTNET 조회 진단 버튼은 Binance TESTNET에만 표시한다', () => {
    eq(showBinanceTestnetDiagnosis('binance', true), true);
    for (const exchange of ['binance', 'gate', 'bybit', '', null, undefined]) {
      if (exchange === 'binance') continue;
      eq(showBinanceTestnetDiagnosis(exchange, true), false);
    }
    for (const flag of [false, null, undefined]) {
      eq(showBinanceTestnetDiagnosis('binance', flag), false);
    }
  });

  test('연결 화면의 진단 버튼 배선·키 비노출·실전 권유 금지를 지킨다', () => {
    const component = readFileSync(resolve(__dirname, '../../components/ExchangeConnectPage.tsx'), 'utf8');
    assert(component.includes('showBinanceTestnetDiagnosis(selConn.exchange, selConn.isTestnet) && ('),
      'TESTNET 전용 진단 버튼 표시 관문이 연결되지 않았다');
    assert(!component.includes('diag.keyPrefix'), '진단 화면에서 API 키 일부를 출력한다');
    assert(!component.includes('소액 실전 테스트 가능'), 'TESTNET 진단을 실전 거래 승인으로 안내한다');
    assert(component.includes('diag.forConnectionId === selConn.id'),
      '다른 연결에서 받은 진단 응답이 현재 연결에 섞일 수 있다');
  });

  console.log('\n🧪 상태 표현 — 없음·못 읽음·0을 섞지 않는다');

  // ══ ① 상태 색조 ══
  test('막힌 것만 빨갛다 — 못 읽은 것은 빨강이 아니다', () => {
    eq(STATUS_TONE.ERROR, 'bad');
    eq(STATUS_TONE.WARNING, 'warn');
    eq(STATUS_TONE.UNKNOWN, 'muted');
    eq(STATUS_TONE.DISABLED, 'muted');
    eq(STATUS_TONE.SUCCESS, 'good');
  });

  test("모른다는 문구는 한 곳에서 나온다", () => {
    eq(STATUS_LABEL.UNKNOWN, UNKNOWN_LABEL);
  });

  // ══ ② 환경 ══
  test('실전만 실제 돈이고, 실전과 테스트넷만 주문 전에 다시 묻는다', () => {
    eq(ENV_VIEW.LIVE.realMoney, true);
    eq(ENV_VIEW.TESTNET.realMoney, false);
    eq(ENV_VIEW.MOCK.realMoney, false);
    eq(ENV_VIEW.LIVE.confirmBeforeOrder, true);
    eq(ENV_VIEW.TESTNET.confirmBeforeOrder, true);
    eq(ENV_VIEW.MOCK.confirmBeforeOrder, false);
  });

  test('세 환경의 색이 서로 다르다 — 구분이 색으로도 보여야 한다', () => {
    const tones = [ENV_VIEW.LIVE.tone, ENV_VIEW.TESTNET.tone, ENV_VIEW.MOCK.tone];
    eq(new Set(tones).size, 3, `색이 겹친다 — ${tones.join(',')}`);
  });

  test('모르는 환경을 실전으로 승격하지 않는다', () => {
    eq(envView(null).env, 'TESTNET');
    eq(envView(undefined).env, 'TESTNET');
    eq(envView('LIVE' as any).env, 'LIVE');
  });

  test('모의 환경은 거래소로 안 나간다고 말한다', () => {
    assert(ENV_VIEW.MOCK.meaning.includes('거래소'), ENV_VIEW.MOCK.meaning);
    assert(ENV_VIEW.LIVE.meaning.includes('실제'), ENV_VIEW.LIVE.meaning);
  });

  // ══ ③ NO_ACCOUNT ≠ UNREADABLE ≠ READY(0) ══
  test('계좌 없음 · 못 읽음 · 잔고 0은 서로 다른 문장이다', () => {
    const none = accountStatusOf({ code: 'NO_ACCOUNT' });
    const un = accountStatusOf({ code: 'UNREADABLE' });
    const zero = accountStatusOf({ code: 'READY', balance: 0 });
    const three = [none.headline, un.headline, zero.headline];
    eq(new Set(three).size, 3, `문장이 겹친다 — ${three.join(' / ')}`);
  });

  test('못 읽었다는 것은 0도 아니고 계좌 없음도 아니라고 적는다', () => {
    const un = accountStatusOf({ code: 'UNREADABLE' });
    eq(un.kind, 'UNKNOWN');
    assert(un.detail!.includes('0이라는 뜻'), un.detail);
    assert(un.detail!.includes('계좌가 없다는 뜻도'), un.detail);
  });

  test('잔고 0은 정상이다 — 실패로 그리지 않는다', () => {
    const zero = accountStatusOf({ code: 'READY', balance: 0 });
    eq(zero.kind, 'SUCCESS');
    eq(zero.tone, 'good');
    assert(zero.detail!.includes('정상'), zero.detail);
  });

  test('계좌 없음은 실패가 아니라 아직 안 만든 상태다', () => {
    eq(accountStatusOf({ code: 'NO_ACCOUNT' }).kind, 'DISABLED');
  });

  test('코드를 안 주면 정상이라고 하지 않는다', () => {
    eq(accountStatusOf(null).code, 'UNREADABLE');
    eq(accountStatusOf({ code: null }).kind, 'UNKNOWN');
  });

  test('환경 이름이 문장 앞에 붙는다', () => {
    assert(accountStatusOf({ code: 'NO_ACCOUNT', envLabel: '모의' }).headline.startsWith('모의'),
      accountStatusOf({ code: 'NO_ACCOUNT', envLabel: '모의' }).headline);
  });

  // ══ ④ 반복 '확인 불가'를 한 장으로 ══
  test('못 읽은 것이 없으면 카드를 띄우지 않는다', () => {
    const s = unknownSummaryOf([{ label: '현금', known: true }, { label: '증거금', known: true }]);
    eq(s.any, false);
    eq(s.headline, null);
  });

  test('일부만 못 읽으면 개수와 항목을 한 줄로 모은다', () => {
    const s = unknownSummaryOf([
      { label: '현금', known: true },
      { label: '증거금', known: false },
      { label: '실현손익', known: false },
    ]);
    eq(s.any, true);
    eq(s.count, 2);
    eq(s.all, false);
    assert(s.headline!.includes('2개'), s.headline!);
    assert(s.detail!.includes('증거금') && s.detail!.includes('실현손익'), s.detail!);
  });

  test('전부 못 읽었으면 그렇게 말한다 — 일부라고 하지 않는다', () => {
    const s = unknownSummaryOf([{ label: 'a', known: false }, { label: 'b', known: false }]);
    eq(s.all, true);
    assert(s.headline!.includes('하나도'), s.headline!);
  });

  test('못 읽은 것은 실패가 아니라 모름이다', () => {
    eq(unknownSummaryOf([{ label: 'a', known: false }]).kind, 'UNKNOWN');
  });

  test('빈 목록을 정상으로도 실패로도 읽지 않는다', () => {
    eq(unknownSummaryOf([]).any, false);
    eq(unknownSummaryOf(null).any, false);
  });

  // ══ ⑤ raw error는 본문에서 뗀다 ══
  test('DB 오류 원문을 사용자 본문으로 보지 않는다', () => {
    assert(looksLikeRawError('column paper_accounts.started_at does not exist'), '못 잡았다');
    assert(looksLikeRawError('relation "x" does not exist'), '못 잡았다');
    assert(looksLikeRawError('PGRST202 not found'), '못 잡았다');
    assert(looksLikeRawError('at foo (/app/x.ts:12:3)'), '스택을 못 잡았다');
  });

  test('사람이 쓴 문장은 원문으로 오해하지 않는다', () => {
    eq(looksLikeRawError('모의 계좌를 아직 시작하지 않았습니다'), false);
    eq(looksLikeRawError('시세를 받지 못했습니다'), false);
    eq(looksLikeRawError(''), false);
  });

  test('원문이 섞이면 앞의 사람 문장만 본문에 남고 원문은 진단으로 간다', () => {
    const r = splitDiagnostics('모의 계좌를 읽지 못했습니다 (column paper_accounts.started_at does not exist)');
    assert(!r.body.includes('does not exist'), `본문에 원문이 남았다 — ${r.body}`);
    assert(r.body.includes('읽지 못했습니다'), r.body);
    assert(r.diagnostics!.includes('does not exist'), '원문을 버리면 안 된다');
  });

  test('원문만 있으면 본문은 사람 문장으로 대체한다 — 빈칸으로 두지 않는다', () => {
    const r = splitDiagnostics('column x does not exist');
    eq(r.body, UNKNOWN_LABEL);
    assert(!!r.diagnostics, '원문은 남긴다');
  });

  test('원문을 버리지 않는다 — 진단에서 찾을 수 있어야 한다', () => {
    const raw = 'PGRST116: JSON object requested, multiple rows returned';
    eq(splitDiagnostics(raw).diagnostics, raw);
  });

  test('알림으로 만들면 첫 줄이 짧고 원문은 본문 밖이다', () => {
    const n = statusNotice('ERROR', '모의 계좌를 읽지 못했습니다 (column paper_accounts.started_at does not exist)');
    eq(n.level, 'blocking');
    assert(!n.headline.includes('does not exist'), n.headline);
    assert(!!(n as any).diagnostics, '원문은 진단으로 남는다');
  });

  test('모름은 blocking이 아니다 — 빨간 박스를 늘리지 않는다', () => {
    eq(statusNotice('UNKNOWN', '값을 읽지 못했습니다').level, 'info');
    eq(statusNotice('WARNING', '지연되고 있습니다').level, 'warn');
  });

  // ── 안전 제어판 (SafetyDashboard) ──
  //
  // 안전 제어판(SafetyDashboard)이 **확인하지 못한 정지 상태**를
  // 「자동매매 정상 운영 중」(초록)으로 적고, **실패한 정지 요청**을
  // 아무 말 없이 넘기던 것을 고정한다.
  //
  //   ① `/api/safety?action=status`가 실패하면(`catch {}`) status가 null이고
  //      `ks?.active`가 undefined → 초록 「정상 운영 중」.
  //   ② 401·403·500 응답은 `{ error }`라 `killSwitch`가 없다 → 같은 초록.
  //   ③ 「🛑 전체 정지」가 403을 받아도 응답을 보지 않고 사유칸을 비운 뒤
  //      다시 읽는다 — 누른 사람은 정지했다고 믿는다.
  test('★ 상태를 못 받았으면 정상이 아니라 모름이다', () => {
    for (const [ok, body] of [
      [false, null], [false, { error: 'x' }], [true, null], [true, undefined],
      [true, { error: 'Unauthorized' }], [true, { killSwitch: null }],
      [true, { killSwitch: {} }], [true, { killSwitch: { active: 'false' } }],
      [true, { killSwitch: { active: 0 } }], [true, []], [true, 'ok'],
    ] as const) {
      const v = readSafetyStatus(ok, body);
      eq(v.kill, 'UNKNOWN', `${ok} ${JSON.stringify(body)}`);
      assert(!/정상/.test(v.headline), `모름인데 정상이라고 적었습니다: ${v.headline}`);
    }
  });

  test('HTTP 실패면 본문이 「꺼짐」이어도 믿지 않는다', () => {
    eq(readSafetyStatus(false, { killSwitch: { active: false } }).kill, 'UNKNOWN');
  });

  test('읽힌 상태는 그대로 — 켜짐/꺼짐', () => {
    const on = readSafetyStatus(true, { killSwitch: { active: true, reason: '점검', activatedAt: '2026-12-09T00:00:00Z' } });
    eq(on.kill, 'ACTIVE');
    eq(on.reason, '점검');
    eq(on.activatedAt, '2026-12-09T00:00:00Z');
    const off = readSafetyStatus(true, { killSwitch: { active: false, reason: '' } });
    eq(off.kill, 'INACTIVE');
    // 이 스위치는 서버 메모리의 웹훅 차단 플래그다 — 자동매매 전체가
    // 정상이라는 근거가 아니다.
    assert(!/자동매매 정상/.test(off.headline), off.headline);
  });

  test('못 읽은 손실 칸은 0이 아니라 null이다', () => {
    const v = readSafetyStatus(true, { killSwitch: { active: false } });
    eq(v.dailyLossKRW, null);
    eq(v.consecutiveLoss, null);
    const bad = readSafetyStatus(true, { killSwitch: { active: false }, dailyLossKRW: '5', consecutiveLoss: NaN });
    eq(bad.dailyLossKRW, null);
    eq(bad.consecutiveLoss, null);
    const neg = readSafetyStatus(true, { killSwitch: { active: false }, dailyLossKRW: -1, consecutiveLoss: 1.5 });
    eq(neg.dailyLossKRW, null);
    eq(neg.consecutiveLoss, null);
    const good = readSafetyStatus(true, { killSwitch: { active: false }, dailyLossKRW: 0, consecutiveLoss: 2 });
    eq(good.dailyLossKRW, 0);
    eq(good.consecutiveLoss, 2);
    // 상태 자체를 못 읽었으면 숫자도 싣지 않는다
    eq(readSafetyStatus(false, { dailyLossKRW: 10, consecutiveLoss: 1 }).dailyLossKRW, null);
  });

  test('★ 정지 요청이 403이면 실패로 적는다 — 「정지했다」고 믿게 두지 않는다', () => {
    const r = killActionResult(true, 403, { error: 'Unauthorized' });
    eq(r.ok, false);
    assert(/정지하지 못했습니다/.test(r.text), r.text);
    const off = killActionResult(false, 403, { error: 'Unauthorized' });
    eq(off.ok, false);
    assert(/해제하지 못했습니다/.test(off.text), off.text);
  });

  test('200이어도 서버가 돌려준 상태가 요청과 다르면 성공이 아니다', () => {
    eq(killActionResult(true, 200, { ok: true, state: { active: false } }).ok, false);
    eq(killActionResult(true, 200, { ok: true }).ok, false);
    eq(killActionResult(true, 200, null).ok, false);
    eq(killActionResult(true, 500, { error: 'x' }).ok, false);
    assert(/500/.test(killActionResult(true, 500, { error: 'x' }).text));
  });

  test('요청대로 바뀐 것이 확인되면 성공', () => {
    eq(killActionResult(true, 200, { ok: true, state: { active: true } }).ok, true);
    eq(killActionResult(false, 200, { ok: true, state: { active: false } }).ok, true);
  });
}
