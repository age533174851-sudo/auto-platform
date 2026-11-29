// src/lib/engine/paperAutomationGate.test.ts
//
// **이 시험이 지키는 것: 안 돈 회차가 조용히 넘어가지 않는다.**
//
// 고치기 전에는 열린 포지션 하나의 시세를 못 받으면 회차가 통째로
// 안 돌았고, 응답은 `automation: null`이었다 — 회차 기록도, 이유도
// 남지 않았다. 사용자는 스위치를 켜 둔 채로 "왜 안 도는지" 알 수 없었다.
import { readFileSync } from 'node:fs';
import { test, eq, assert } from '../../test/harness';
import { paperAutomationGate, PAPER_GATE_LABEL, isPaperGateBlock } from './paperAutomationGate';
import { runDuePaperAutomation } from './paperAutomation';

const ok = { wakePath: true, failedExits: 0, unknownMarks: 0 };

export function runPaperAutomationGateTests() {
  console.log('[모의 자동매매 관문 — 안 돈 이유를 값으로 남긴다]');

  test('깨우는 경로 · 실패 0 · 못 읽음 0 이면 돌린다', () => {
    const v = paperAutomationGate(ok);
    eq(v.ready, true);
    eq(v.code, 'READY');
  });

  test('시세를 못 읽은 포지션이 있으면 막고, 이유와 심볼을 남긴다', () => {
    const v = paperAutomationGate({
      wakePath: true, failedExits: 0, unknownMarks: 2,
      unknownSymbols: ['futures:XYZUSDT', 'spot:ABCUSDT'],
    });
    eq(v.ready, false);
    eq(v.code, 'BLOCKED_UNREADABLE_MARKS');
    eq(v.unknownMarks, 2);
    assert(v.message.includes('XYZUSDT'), `막힌 심볼을 안 적었다: ${v.message}`);
    assert(v.message.includes('2건'), `몇 건인지 안 적었다: ${v.message}`);
    // 사람이 무엇을 하면 풀리는지 적어야 한다 — 이유만 적고 끝내지 않는다
    assert(v.message.includes('다음 회차'), `풀리는 조건을 안 적었다: ${v.message}`);
  });

  test('심볼이 많으면 줄여 적되 전체 건수는 숨기지 않는다', () => {
    const many = Array.from({ length: 9 }, (_, i) => `futures:S${i}USDT`);
    const v = paperAutomationGate({
      wakePath: true, failedExits: 0, unknownMarks: 9, unknownSymbols: many,
    });
    assert(v.message.includes('외 3건'), `생략한 건수를 안 적었다: ${v.message}`);
    eq(v.unknownSymbols.length, 9, '원본 목록은 줄이지 않는다');
  });

  test('보호 청산이 실패하면 막는다 — 닫지 못한 채로 새로 진입하지 않는다', () => {
    const v = paperAutomationGate({ wakePath: true, failedExits: 1, unknownMarks: 0 });
    eq(v.ready, false);
    eq(v.code, 'BLOCKED_FAILED_EXITS');
    assert(v.message.includes('1건'), v.message);
  });

  test('청산 실패가 시세 못 읽음보다 먼저 보고된다 (더 센 사유)', () => {
    const v = paperAutomationGate({
      wakePath: true, failedExits: 2, unknownMarks: 5, unknownSymbols: ['futures:A'],
    });
    eq(v.code, 'BLOCKED_FAILED_EXITS');
    // 가린 것이 아니라 둘 다 값으로 남긴다
    eq(v.unknownMarks, 5);
    eq(v.failedExits, 2);
  });

  test('화면 조회는 회차를 전진시키지 않는다 — 그리고 그것은 고장이 아니다', () => {
    const v = paperAutomationGate({ ...ok, wakePath: false });
    eq(v.ready, false);
    eq(v.code, 'NOT_WAKE_PATH');
  });

  test('★ 집계를 못 읽으면 0건으로 적지 않고 막는다', () => {
    for (const bad of [undefined, null, NaN, 'x', -1]) {
      const v = paperAutomationGate({ wakePath: true, failedExits: 0, unknownMarks: bad as never });
      eq(v.ready, false, `unknownMarks=${String(bad)}`);
      eq(v.code, 'BLOCKED_UNREADABLE_MARKS', `unknownMarks=${String(bad)}`);
    }
    for (const bad of [undefined, null, NaN, 'x', -2]) {
      const v = paperAutomationGate({ wakePath: true, failedExits: bad as never, unknownMarks: 0 });
      eq(v.ready, false, `failedExits=${String(bad)}`);
    }
  });

  test('★ ready 가 되는 길은 하나뿐이다 — 어떤 조합도 몰래 통과하지 않는다', () => {
    let readyCount = 0;
    for (const wakePath of [true, false]) {
      for (const failedExits of [0, 1]) {
        for (const unknownMarks of [0, 3]) {
          const v = paperAutomationGate({ wakePath, failedExits, unknownMarks });
          if (v.ready) {
            readyCount += 1;
            eq(wakePath, true);
            eq(failedExits, 0);
            eq(unknownMarks, 0);
          }
          // 막혔으면 반드시 이유가 있다
          if (!v.ready) assert(v.message.length > 10, '막혔는데 이유가 비어 있다');
        }
      }
    }
    eq(readyCount, 1, '통과 조합이 하나가 아니다');
  });

  test('심볼 목록의 빈 값·공백은 세지 않는다', () => {
    const v = paperAutomationGate({
      wakePath: true, failedExits: 0, unknownMarks: 1,
      unknownSymbols: ['', '  ', 'futures:A', null as never],
    });
    eq(v.unknownSymbols.length, 1);
    eq(v.unknownSymbols[0], 'futures:A');
  });

  // ══ 실제로 기록이 남는가 ══
  //
  // 관문 판정만 맞아도, 막힌 회차가 **기록되지 않으면** 화면은 여전히
  // 아무것도 못 보여 준다. 그래서 `runDuePaperAutomation`을 가짜 Supabase로
  // 실제로 돌려 `paper_auto_finish`에 무엇이 들어가는지 본다.

  const fakeSb = (claimRows: unknown[], log: { rpc: string; args: unknown }[]) => ({
    rpc: async (name: string, args?: unknown) => {
      log.push({ rpc: name, args: args ?? null });
      if (name === 'paper_auto_claim') return { data: claimRows, error: null };
      if (name === 'paper_auto_finish') return { data: true, error: null };
      return { data: null, error: null };
    },
  });

  test('★ 막힌 회차도 claim·finish 를 지나 사유가 기록된다', async () => {
    const log: { rpc: string; args: unknown }[] = [];
    const sb = fakeSb([{ id: 'run-1', lease_token: 'tok-1' }], log);
    const blocked = {
      code: 'BLOCKED_UNREADABLE_MARKS',
      message: '열린 포지션 2건의 시세를 읽지 못했습니다',
    };
    const out = await runDuePaperAutomation(sb as never, undefined, { blocked });

    eq(out.ok, true);
    eq(out.code, 'BLOCKED_UNREADABLE_MARKS');
    eq(log.length, 2, `claim·finish 두 번이어야 한다: ${JSON.stringify(log.map(l=>l.rpc))}`);
    eq(log[0].rpc, 'paper_auto_claim');
    eq(log[1].rpc, 'paper_auto_finish');
    const args = log[1].args as { p_run_id: string; p_token: string; p_result: { code: string; message: string } };
    eq(args.p_run_id, 'run-1');
    eq(args.p_token, 'tok-1');
    eq(args.p_result.code, 'BLOCKED_UNREADABLE_MARKS');
    assert(args.p_result.message.includes('2건'), `사유가 기록에 없다: ${args.p_result.message}`);
  });

  test('막힌 회차는 평가 자료를 읽지 않는다 — 진입하지 않는다', async () => {
    const log: { rpc: string; args: unknown }[] = [];
    const sb = fakeSb([{ id: 'run-2', lease_token: 'tok-2' }], log);
    let evaluated = 0;
    // `sources`를 넘겨도 막힌 회차는 쓰지 않아야 한다.
    const sources = { get bars() { evaluated += 1; return null; } } as never;
    await runDuePaperAutomation(sb as never, sources, {
      blocked: { code: 'BLOCKED_FAILED_EXITS', message: '보호 청산 1건 실패' },
    });
    eq(evaluated, 0, '막힌 회차가 평가 자료를 읽었다');
  });

  test('돌아야 할 회차가 없으면 NOT_DUE — 막힌 것과 구분한다', async () => {
    const log: { rpc: string; args: unknown }[] = [];
    const out = await runDuePaperAutomation(fakeSb([], log) as never, undefined, {
      blocked: { code: 'BLOCKED_UNREADABLE_MARKS', message: 'x' },
    });
    eq(out.code, 'NOT_DUE');
    eq(log.length, 1, 'claim 만 불려야 한다');
  });

  test('claim 을 못 하면 CLAIM_UNAVAILABLE — 성공으로 적지 않는다', async () => {
    const sb = { rpc: async () => ({ data: null, error: { message: 'boom' } }) };
    const out = await runDuePaperAutomation(sb as never);
    eq(out.ok, false);
    eq(out.code, 'CLAIM_UNAVAILABLE');
  });

  test('모든 관문 코드에 한국어 라벨이 있다 — 사용자가 BLOCKED_ 를 그대로 보지 않는다', () => {
    for (const code of ['READY','NOT_WAKE_PATH','BLOCKED_FAILED_EXITS','BLOCKED_UNREADABLE_MARKS'] as const) {
      const label = PAPER_GATE_LABEL[code];
      assert(typeof label === 'string' && label.length > 1, `${code} 라벨이 없다`);
      assert(!label.includes('_'), `${code} 라벨이 코드 그대로다: ${label}`);
    }
    eq(isPaperGateBlock('BLOCKED_UNREADABLE_MARKS'), true);
    eq(isPaperGateBlock('READY'), false);
    eq(isPaperGateBlock(null), false);
  });

  // ══ 배선 ══
  //
  // 관문을 만들어 놓고 라우트가 안 부르면 예전 그대로다. 단정은 **주석을
  // 벗긴 코드**에만 대고 돌린다 — 라우트 머리말이 옛 코드를 인용하므로
  // 원문 글자로 단정하면 머리말이 단정을 만족시킨다.
  test('★ exit-monitor 라우트가 관문을 실제로 부르고, 옛 조건이 남아 있지 않다', () => {
    const raw = readFileSync('src/app/api/paper/exit-monitor/route.ts', 'utf8');
    const code = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*)/.test(l))
      .join('\n');

    assert(/paperAutomationGate\(/.test(code), '관문을 부르지 않는다');
    assert(/from '@\/lib\/engine\/paperAutomationGate'/.test(code), '관문 모듈을 import하지 않는다');
    // 막혔을 때도 회차를 기록해야 한다
    assert(/blocked:\s*\{\s*code:\s*gate\.code/.test(code), '막힌 사유를 회차에 넘기지 않는다');
    // 응답에도 사유를 싣는다
    assert(/gate:\s*\{\s*ready:\s*gate\.ready/.test(code), '응답에 관문 판정을 싣지 않는다');
    // **옛 조건이 남아 있으면 안 된다** — 그것이 조용한 스킵의 원인이었다
    assert(
      !/failed === 0 && plan\.unknownMarks === 0/.test(code),
      '회차를 아예 안 부르던 옛 조건이 남아 있다 — 조용한 스킵이 되돌아온다',
    );
  });

  test('★ 화면이 마지막 평가 시각과 사유를 그린다', () => {
    const raw = readFileSync('src/components/trading/PaperAutomationControl.tsx', 'utf8');
    const code = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*)/.test(l))
      .join('\n');
    assert(/paper-automation-last-eval/.test(code), '마지막 평가 줄이 없다');
    assert(/PAPER_GATE_LABEL/.test(code), '코드를 한국어 라벨로 바꾸지 않는다');
    assert(/isPaperGateBlock/.test(code), '막힌 회차를 눈에 띄게 그리지 않는다');
    assert(/formatAge\(/.test(code), '마지막 평가 시각을 적지 않는다');
  });
}
