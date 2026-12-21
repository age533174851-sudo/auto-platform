// src/lib/engine/paperChallengeApi.test.ts
//
// **취소가 남의 사유를 덮어쓰지 않는지, 파라미터가 DB 제약과 같은 집합인지.**
//
// 여기서 고정하는 것
// ──────────────────
//  ① 생성 파라미터는 `083`의 CHECK와 **같은 규칙**이다 (제약 이름을 주석에 적었다)
//  ② 기간은 길이로만 받는다 — 시작·종료 시각을 밖에서 받지 않는다
//  ③ 취소를 다시 눌러도 실패가 아니다 (멱등)
//  ④ **목표 달성·만료가 먼저 정해졌으면 "취소했습니다"라고 적지 않는다**
//  ⑤ 모르는 결과를 성공으로 적지 않는다
//  ⑥ 잔고를 못 읽으면 0이 아니라 null이다
import { test, eq, assert } from '../../test/harness';
import {
  parseChallengeCreate, challengeCreateRejected, challengeEndsAt,
  challengeCancelView, challengeView, CHALLENGE_CANCEL_CODES,
  MAX_INITIAL_EQUITY, MIN_DURATION_DAYS, MAX_DURATION_DAYS,
} from './paperChallengeApi';
import { CLOSE_INTENTS } from './paperChallenge';

const OK = { initialEquity: 10000, targetEquity: 12000, failureEquity: 8000, durationDays: 90 };


/**
 * 실제 `GET /api/paper/challenge` 를 불러 목록 응답을 본다.
 *
 * 판정을 복제하지 않는다 — 러너가 낸 그 라우트를 그대로 실행하고
 * Supabase 만 메모리 fixture 로 바꾼다 (`paperChallengeSweepRoute.test.ts`
 * 와 같은 방식).
 */
async function hitChallengeList(
  list: { data: unknown; error: unknown },
  bal: { data: unknown; error: unknown } = { data: [], error: null },
) {
  const serverPath = require.resolve('../supabase/server');
  const adminPath = require.resolve('../supabase/admin');
  const routePath = require.resolve('../../app/api/paper/challenge/route');
  const prevServer = require.cache[serverPath];
  const prevAdmin = require.cache[adminPath];
  const calls = { list: 0, bal: 0 };

  const fake = {
    from: (table: string) => {
      const target = table === 'paper_challenges' ? 'list' : 'bal';
      calls[target as 'list' | 'bal']++;
      const res = target === 'list' ? list : bal;
      const q: any = {
        select: () => q, eq: () => q, order: () => q,
        in: () => Promise.resolve(res),
        limit: () => Promise.resolve(res),
        then: (ok: any, no: any) => Promise.resolve(res).then(ok, no),
      };
      return q;
    },
    // 목록 조회는 rpc 를 쓰지 않는다. 불리면 그것이 결함이다.
    rpc: async (name: string) => ({ data: null, error: { message: `부르면 안 된다: ${name}` } }),
  };

  require.cache[serverPath] = {
    id: serverPath, filename: serverPath, loaded: true, exports: {
      getSupabaseAdmin: () => fake,
      resolveUserId: async () => 'u-1',
      getUserIdFromRequest: async () => 'u-1',
      serviceRoleKeyRole: () => 'service_role',
    },
  } as any;
  delete require.cache[adminPath];
  delete require.cache[routePath];
  let GET: (r: any) => Promise<any>;
  try {
    GET = require(routePath).GET;
  } finally {
    delete require.cache[routePath];
    delete require.cache[adminPath];
    if (prevServer) require.cache[serverPath] = prevServer; else delete require.cache[serverPath];
    if (prevAdmin) require.cache[adminPath] = prevAdmin;
  }
  const res = await GET!({ headers: { get: (k: string) => (k === 'x-user-id' ? 'u-1' : null) } });
  return { status: res.status as number, json: await res.json(), calls };
}

export function runPaperChallengeApiTests() {
  // ── ① 생성 파라미터 ──
  test('정상 파라미터는 통과한다', () => {
    const p = parseChallengeCreate(OK);
    assert(!challengeCreateRejected(p), '정상값이 거부됐습니다');
    eq((p as any).params.initialEquity, 10000);
    eq((p as any).params.failureEquity, 8000);
  });

  test('시작금은 0보다 커야 한다 (paper_challenges_equity_chk)', () => {
    for (const v of [0, -1, NaN, null, undefined, '', 'abc']) {
      const p = parseChallengeCreate({ ...OK, initialEquity: v });
      assert(challengeCreateRejected(p), `${JSON.stringify(v)}가 통과했습니다`);
      eq((p as any).code, 'INITIAL_EQUITY');
    }
  });

  test('시작금에 상한이 있다 — 무한대가 들어오지 않는다', () => {
    const p = parseChallengeCreate({ ...OK, initialEquity: MAX_INITIAL_EQUITY + 1 });
    assert(challengeCreateRejected(p), '상한을 넘겼는데 통과했습니다');
    const q = parseChallengeCreate({ ...OK, initialEquity: Infinity });
    assert(challengeCreateRejected(q), 'Infinity가 통과했습니다');
  });

  test('목표는 시작금보다 커야 한다 (paper_challenges_equity_chk)', () => {
    for (const v of [10000, 9999, 0, -5, null]) {
      const p = parseChallengeCreate({ ...OK, targetEquity: v });
      assert(challengeCreateRejected(p), `목표 ${v}가 통과했습니다`);
      eq((p as any).code, 'TARGET_EQUITY');
    }
  });

  test('실패선은 선택이고, 주면 시작금보다 작아야 한다', () => {
    const none = parseChallengeCreate({ ...OK, failureEquity: undefined });
    assert(!challengeCreateRejected(none), '실패선 없음이 거부됐습니다');
    eq((none as any).params.failureEquity, null);

    // **0과 없음은 다르다.** 0은 "전액을 잃을 때까지"이고, 없음은 실패선을 두지 않는 것이다
    const zero = parseChallengeCreate({ ...OK, failureEquity: 0 });
    assert(!challengeCreateRejected(zero), '실패선 0이 거부됐습니다');
    eq((zero as any).params.failureEquity, 0);

    for (const v of [10000, 10001, -1]) {
      const p = parseChallengeCreate({ ...OK, failureEquity: v });
      assert(challengeCreateRejected(p), `실패선 ${v}가 통과했습니다`);
      eq((p as any).code, 'FAILURE_EQUITY');
    }
  });

  test('기간은 정수 일수이고 범위가 있다', () => {
    for (const v of [0, -1, 1.5, MAX_DURATION_DAYS + 1, NaN, null, 'x']) {
      const p = parseChallengeCreate({ ...OK, durationDays: v });
      assert(challengeCreateRejected(p), `기간 ${JSON.stringify(v)}가 통과했습니다`);
      eq((p as any).code, 'DURATION');
    }
    for (const v of [MIN_DURATION_DAYS, MAX_DURATION_DAYS]) {
      const p = parseChallengeCreate({ ...OK, durationDays: v });
      assert(!challengeCreateRejected(p), `경계 ${v}가 거부됐습니다`);
    }
  });

  // ── ② 시각은 밖에서 오지 않는다 ──
  test('본문의 시작·종료·사건 시각은 읽지 않는다', () => {
    const p = parseChallengeCreate({
      ...OK,
      startsAt: '2000-01-01T00:00:00.000Z',
      endsAt: '2000-01-02T00:00:00.000Z',
      eventEffectiveAt: '2000-01-01T00:00:00.000Z',
      event_effective_at: '2000-01-01T00:00:00.000Z',
    });
    assert(!challengeCreateRejected(p), '정상값이 거부됐습니다');
    // 파라미터에 시각 칸이 아예 없다 — 들어올 자리가 없다
    eq(Object.keys((p as any).params).sort().join(','),
       'durationDays,failureEquity,initialEquity,targetEquity');
  });

  test('끝 시각은 시작 시각에서 계산한다 (paper_challenges_period_chk)', () => {
    const start = '2026-01-01T00:00:00.000Z';
    eq(challengeEndsAt(start, 1), '2026-01-02T00:00:00.000Z');
    eq(challengeEndsAt(start, 90), '2026-04-01T00:00:00.000Z');
    // ends_at > starts_at가 항상 성립한다
    assert(Date.parse(challengeEndsAt(start, 1)) > Date.parse(start), '끝이 시작보다 앞입니다');
  });

  test('시작 시각을 못 읽으면 기간을 지어내지 않는다', () => {
    let threw = false;
    try { challengeEndsAt('not a time', 30); } catch { threw = true; }
    assert(threw, '읽지 못한 시각으로 기간을 만들었습니다');
  });

  // ── ③④⑤ 취소 ──
  test('취소 성공은 200이다', () => {
    const v = challengeCancelView('CLOSING');
    eq(v.http, 200); eq(v.ok, true);
  });

  test('다시 눌러도 실패가 아니다 — 멱등이다', () => {
    const v = challengeCancelView('ALREADY_CLOSING', 'CANCELLED');
    eq(v.http, 200); eq(v.ok, true);
  });

  test('이미 다른 사유로 얼어 있으면 "취소했습니다"라고 적지 않는다', () => {
    for (const intent of ['TARGET_REACHED', 'EXPIRED', 'FAILED']) {
      const v = challengeCancelView('INTENT_FROZEN', intent);
      eq(v.ok, false);
      eq(v.http, 409);
      assert(!/취소했습니다/.test(v.message), `${intent}인데 취소했다고 적었습니다`);
    }
  });

  test('얼어 있는 사유는 083의 사유 집합 안에서만 설명한다', () => {
    for (const intent of CLOSE_INTENTS) {
      const v = challengeCancelView('INTENT_FROZEN', intent);
      // CANCELLED로 언 것은 INTENT_FROZEN으로 오지 않지만, 와도 성공으로 적지 않는다
      eq(v.ok, false);
    }
  });

  test('이미 끝났거나 없는 것은 각각 409·404다', () => {
    eq(challengeCancelView('ALREADY_CLOSED').http, 409);
    eq(challengeCancelView('NOT_FOUND').http, 404);
    eq(challengeCancelView('NOT_FOUND').ok, false);
  });

  test('모르는 결과를 성공으로 적지 않는다', () => {
    for (const c of [null, undefined, '', 'WHATEVER', 'closing']) {
      const v = challengeCancelView(c as any);
      eq(v.ok, false);
      eq(v.http, 500);
    }
  });

  test('취소 코드 집합이 087과 같다', () => {
    eq(CHALLENGE_CANCEL_CODES.length, 5);
    for (const c of CHALLENGE_CANCEL_CODES) {
      // 집합 안의 코드는 전부 판정이 있다 — default로 떨어지면 500이 된다
      const v = challengeCancelView(c);
      assert(v.http !== 500, `${c}에 판정이 없습니다`);
    }
  });

  // ── ⑥ 화면이 읽는 모양 ──
  test('잔고를 못 읽으면 0이 아니라 null이다', () => {
    const row = { id: 'x', status: 'RUNNING', initial_equity: 10000, target_equity: 12000 };
    const v = challengeView(row, null);
    eq(v.balance, null);
    eq(v.returnPct, null);
  });

  test('수익률은 시작금이 있을 때만 계산한다', () => {
    const row = { id: 'x', status: 'RUNNING', initial_equity: 10000, target_equity: 12000 };
    // 손익 몫을 함께 넘긴다. 이 시험이 원래 쓰던
    // `challengeView(row, 11000)` 두 인자 모양은 **현금만 주는 것**이고,
    // 현금으로는 충전·증거금과 거래 손익을 구분할 수 없다(아래 ⑧ 참조).
    // 이 시험이 고정하려던 두 가지 — 「실제 이익은 적는다」와
    // 「시작금이 없으면 계산하지 않는다」 — 는 그대로 둔다.
    const pnl = { realizedPnl: 1000, unrealizedPnl: 0, totalEquity: 11000 };
    eq(challengeView(row, 11000, pnl).returnPct, 10);
    eq(challengeView({ ...row, initial_equity: 0 }, 11000, pnl).returnPct, null);
  });

  test('주문 가능 여부는 RUNNING일 때만 참이다', () => {
    const row = { id: 'x', initial_equity: 10000, target_equity: 12000 };
    eq(challengeView({ ...row, status: 'RUNNING' }, 1).ordersAllowed, true);
    for (const s of ['READY', 'CLOSING', 'CLOSED', 'WAT', '']) {
      eq(challengeView({ ...row, status: s }, 1).ordersAllowed, false);
    }
  });

  test('계좌 id를 내보내지 않는다', () => {
    const row = {
      id: 'x', status: 'RUNNING', initial_equity: 10000, target_equity: 12000,
      paper_account_id: 'acct-secret', user_id: 'u',
    };
    const v = challengeView(row, 1) as any;
    eq(v.paperAccountId, undefined);
    eq(v.paper_account_id, undefined);
    eq(v.userId, undefined);
    assert(!JSON.stringify(v).includes('acct-secret'), '계좌 id가 응답에 들어갔습니다');
  });

  // ── ⑦ 목록을 못 받은 것을 "챌린지 없음"으로 적지 않는다 ──
  //
  // 라우트는 `if (error)` 만 봤다. Supabase 는 조회 실패를
  // `{ data: null, error }` 로 돌려주지만 **`data: null` 에 `error: null`
  // 인 경우가 그 관문을 통과한다.** 그 뒤 `Array.isArray(data) ? data : []`
  // 가 빈 배열을 만들어 200 `ok: true` `challenges: []` 가 나갔고, 그건
  // **진짜로 챌린지가 없을 때와 같은 응답**이다 (기준 main 85977870 에서
  // 실제로 돌려 확인: status=200 {"ok":true,"challenges":[]}).
  test('★ ⑦ 목록을 못 받으면 "챌린지 없음"이 아니라 503 unreadable 이다', async () => {
    const r = await hitChallengeList({ data: null, error: null });
    eq(r.json.ok, false, '못 받은 목록을 ok:true 로 답했다');
    eq(r.status, 503);
    eq(r.json.error, 'unreadable');
    // 목록을 못 받았으면 잔고를 묻지 않는다 — 없는 계좌를 조회할 일이 없다.
    eq(r.calls.bal, 0);
  });

  test('★ ⑦ 비배열 응답 전부 — 문자열·객체·숫자·boolean 도 0건이 아니다', async () => {
    for (const bad of ['', 'x', {}, { rows: [] }, 0, 1, true, false, NaN]) {
      const r = await hitChallengeList({ data: bad as unknown, error: null });
      eq(r.json.ok, false, `data=${JSON.stringify(bad)} 를 통과시켰다`);
      eq(r.status, 503);
    }
  });

  test('⑦ 대조군: 진짜 0건은 그대로 200 ok:true 빈 목록이다', async () => {
    const r = await hitChallengeList({ data: [], error: null });
    eq(r.status, 200);
    eq(r.json.ok, true);
    assert(Array.isArray(r.json.challenges) && r.json.challenges.length === 0,
      `빈 목록이 아니다: ${JSON.stringify(r.json.challenges)}`);
  });

  test('⑦ 대조군: error 가 있으면 전과 같이 503 unreadable 이다', async () => {
    const r = await hitChallengeList({ data: null, error: { message: 'connection reset' } });
    eq(r.status, 503);
    eq(r.json.error, 'unreadable');
  });

  test('⑦ 대조군: 정상 1건은 그대로 돌려주고 잔고도 읽는다', async () => {
    const row = {
      id: 'c1', paper_account_id: 'a1', status: 'ACTIVE', close_intent: null, terminal_status: null,
      initial_equity: 10000, target_equity: 12000, failure_equity: 8000,
      starts_at: '2026-12-01T00:00:00Z', ends_at: '2026-12-31T00:00:00Z', closed_at: null,
    };
    const r = await hitChallengeList(
      { data: [row], error: null },
      { data: [{ id: 'a1', balance: 10500 }], error: null },
    );
    eq(r.status, 200);
    eq(r.json.ok, true);
    eq(r.json.challenges.length, 1);
    // 조회 3번이 맞다: 현금(`balancesOf`) · 계좌 줄 · 열린 포지션.
    // 현금 하나로는 충전·증거금과 거래 손익을 구분할 수 없어서(아래 ⑧)
    // 수익률을 적으려면 뒤의 둘이 필요하다. 1번이던 때는 현금으로 수익률을
    // 지어내고 있었다.
    eq(r.calls.bal, 3);
  });


  // ══ ⑧ 챌린지 카드의 수익률이 **현금 하나**로 계산되고 있었다 ══
  //
  // `challengeView` 는 `((balance − initial_equity) / initial_equity) × 100`
  // 을 적었다. `balance` 는 **현금**이고 총자산이 아니다. 그래서 거래로 번
  // 돈이 0 인데도 두 경우에 숫자가 나왔다 (기준 main `42e1ee90` 실측):
  //
  //   포지션을 열어 증거금 3,000 이 묶였다  →  **−30%**   (잃은 것이 없다)
  //   51,258.32 를 충전했다                →  **+512.58%** (번 것이 없다)
  //
  // 뒤의 수치가 이슈 #592 의 제목에 적힌 그 숫자다. 판정 정본
  // `paperReturnVerdict` 는 같은 입력을 각각 `OK 0%` 와 `EXTERNAL_FLOW null`
  // 로 되돌려준다 — 저장소에 이미 있는데 이 경로만 쓰지 않았다.
  //
  // 현금 하나로는 「거래로 번 돈」을 **구할 수 없다.** 그래서 못 구하면
  // 숫자를 적지 않는다 — 0% 도 아니다.

  test('★★ 증거금이 묶인 것을 손실로 적지 않는다', () => {
    const row = { id: 'c1', status: 'RUNNING', initial_equity: 10000,
      target_equity: 12000, failure_equity: 8000 };
    // 현금 7,000 (증거금 3,000 묶임) · 거래 손익 0 · 총자산 10,000
    const v = challengeView(row, 7000, { realizedPnl: 0, unrealizedPnl: 0, totalEquity: 10000 });
    eq(v.returnPct, 0);
    eq(v.returnPctReason, '');
  });

  test('★★ 충전을 수익으로 적지 않는다 (#592 의 +512.58%)', () => {
    const row = { id: 'c1', status: 'RUNNING', initial_equity: 10000,
      target_equity: 12000, failure_equity: 8000 };
    const v = challengeView(row, 61258.32,
      { realizedPnl: 0, unrealizedPnl: 0, totalEquity: 61258.32 });
    eq(v.returnPct, null);
    assert(v.returnPctReason.includes('입출금'),
      `왜 계산 못 했는지 적지 않았다: ${v.returnPctReason}`);
  });

  test('★ 실제로 번 것은 그대로 적는다 (대조군 — 막기만 하지 않는다)', () => {
    const row = { id: 'c1', status: 'RUNNING', initial_equity: 10000,
      target_equity: 12000, failure_equity: 8000 };
    const v = challengeView(row, 11000,
      { realizedPnl: 1000, unrealizedPnl: 0, totalEquity: 11000 });
    eq(v.returnPct, 10);
    const loss = challengeView(row, 9000,
      { realizedPnl: -1000, unrealizedPnl: 0, totalEquity: 9000 });
    eq(loss.returnPct, -10);
  });

  test('★★ 손익을 못 읽으면 0% 가 아니라 null 이다', () => {
    const row = { id: 'c1', status: 'RUNNING', initial_equity: 10000,
      target_equity: 12000, failure_equity: 8000 };
    // 미실현을 못 구했다
    const u = challengeView(row, 11000,
      { realizedPnl: 1000, unrealizedPnl: null, totalEquity: 11000 });
    eq(u.returnPct, null);
    assert(u.returnPctReason.length > 0, '이유를 적지 않았다');
    // 실현이 쓰레기 문자열이다
    const g = challengeView(row, 11000,
      { realizedPnl: 'n/a' as any, unrealizedPnl: 0, totalEquity: 11000 });
    eq(g.returnPct, null);
  });

  test('★★ 손익 몫 자체를 못 받으면 현금으로 지어내지 않는다', () => {
    const row = { id: 'c1', status: 'RUNNING', initial_equity: 10000,
      target_equity: 12000, failure_equity: 8000 };
    // 세 번째 인자가 없다 — 예전 호출 모양
    const v = challengeView(row, 61258.32);
    eq(v.returnPct, null);
    assert(v.returnPctReason.length > 0,
      '현금만 있는데 이유 없이 비워 뒀다');
    // 잔고도 못 읽은 경우는 전부터 null 이었다 — 그대로다
    eq(challengeView(row, null).returnPct, null);
  });

  test('★ 수익률 말고 나머지 칸은 그대로다 (회귀 없음)', () => {
    const row = { id: 'c1', status: 'RUNNING', initial_equity: 10000,
      target_equity: 12000, failure_equity: 8000, close_intent: null,
      terminal_status: null, starts_at: 's', ends_at: 'e', closed_at: null };
    const v = challengeView(row, 11000, { realizedPnl: 1000, unrealizedPnl: 0, totalEquity: 11000 });
    eq(v.id, 'c1');
    eq(v.status, 'RUNNING');
    eq(v.initialEquity, 10000);
    eq(v.targetEquity, 12000);
    eq(v.failureEquity, 8000);
    eq(v.balance, 11000);
    eq(v.ordersAllowed, true);
    eq((v as any).accountId, undefined);   // 계좌 id 는 여전히 안 나간다
  });


  // ══ ⑨ 배선 — 라우트가 실제로 그 몫을 넘기는가 ══
  //
  // ⑧은 `challengeView` 단독 판정을 묶는다. 판정을 고쳐 놓고 라우트가 몫을
  // 안 넘기면 화면은 **언제나 「계산 불가」**가 된다 — 만들어 놓고 배선을 안
  // 한 꼴이다. 그래서 실제 라우트 핸들러를 가짜 DB에 붙여 부른다(복제 아님).

  /** 표마다 다른 답을 주는 가짜 DB로 목록 라우트를 부른다 */
  async function hitListTables(tables: Record<string, { data: unknown; error: unknown }>) {
    const serverPath = require.resolve('../supabase/server');
    const adminPath = require.resolve('../supabase/admin');
    const routePath = require.resolve('../../app/api/paper/challenge/route');
    const prevServer = require.cache[serverPath];
    const prevAdmin = require.cache[adminPath];
    const seen: string[] = [];

    const fake = {
      from: (table: string) => {
        seen.push(table);
        const res = tables[table] ?? { data: [], error: null };
        // **모든 메서드가 체인이면서 await 된다.** 실제 Supabase 빌더가 그렇다.
        // `.in()`을 종단으로 만들면 `.in(...).eq('status','open')`이 Promise에서
        // 죽어 **제품 결함처럼 보이는 가짜 실패**가 난다 (여기서 당했다).
        const q: any = {
          select: () => q, eq: () => q, order: () => q, in: () => q,
          limit: () => q, maybeSingle: () => Promise.resolve(res),
          then: (ok: any, no: any) => Promise.resolve(res).then(ok, no),
        };
        return q;
      },
      rpc: async (name: string) => ({ data: null, error: { message: `부르면 안 된다: ${name}` } }),
    };
    require.cache[serverPath] = {
      id: serverPath, filename: serverPath, loaded: true, exports: {
        getSupabaseAdmin: () => fake,
        resolveUserId: async () => 'u-1',
        getUserIdFromRequest: async () => 'u-1',
        serviceRoleKeyRole: () => 'service_role',
      },
    } as any;
    delete require.cache[adminPath];
    delete require.cache[routePath];
    try {
      const GET = require(routePath).GET;
      const res = await GET({ headers: { get: () => 'x' } } as any);
      return { json: await res.json(), status: res.status, seen };
    } finally {
      if (prevServer) require.cache[serverPath] = prevServer; else delete require.cache[serverPath];
      if (prevAdmin) require.cache[adminPath] = prevAdmin; else delete require.cache[adminPath];
      delete require.cache[routePath];
    }
  }

  const chalRow = {
    id: 'c1', paper_account_id: 'a1', status: 'RUNNING', close_intent: null,
    terminal_status: null, initial_equity: 10000, target_equity: 12000,
    failure_equity: 8000, starts_at: 's', ends_at: 'e', closed_at: null,
  };

  test('★★ 배선: 충전만 한 계좌에 라우트가 수익률을 적지 않는다', async () => {
    const r = await hitListTables({
      paper_challenges: { data: [chalRow], error: null },
      // 현금 61,258.32 · 누적 실현 0 · 열린 포지션 없음 = 51,258.32 충전
      paper_accounts: { data: [{ id: 'a1', balance: 61258.32, initial_balance: 10000, total_pnl: 0 }], error: null },
      paper_positions: { data: [], error: null },
    });
    eq(r.json.ok, true);
    const c = r.json.challenges[0];
    eq(c.returnPct, null, '충전을 수익으로 적었다');
    assert(String(c.returnPctReason).includes('입출금'),
      `이유를 적지 않았다: ${c.returnPctReason}`);
    eq(c.balance, 61258.32);   // 잔고 자체는 그대로 보여 준다
    assert(r.seen.includes('paper_positions'), '포지션을 읽지 않았다');
  });

  test('★★ 배선: 실제로 번 계좌는 라우트가 수익률을 적는다 (대조군)', async () => {
    const r = await hitListTables({
      paper_challenges: { data: [chalRow], error: null },
      paper_accounts: { data: [{ id: 'a1', balance: 11000, initial_balance: 10000, total_pnl: 1000 }], error: null },
      paper_positions: { data: [], error: null },
    });
    const c = r.json.challenges[0];
    eq(c.returnPct, 10);
    eq(c.returnPctReason, '');
  });

  test('★★ 배선: 포지션 조회가 실패하면 0건으로 읽지 않는다', async () => {
    const r = await hitListTables({
      paper_challenges: { data: [chalRow], error: null },
      paper_accounts: { data: [{ id: 'a1', balance: 11000, initial_balance: 10000, total_pnl: 1000 }], error: null },
      paper_positions: { data: null, error: { message: 'boom' } },
    });
    const c = r.json.challenges[0];
    // 포지션을 못 읽었으면 평가손익을 모른다 — 수익률을 적지 않는다
    eq(c.returnPct, null);
    assert(String(c.returnPctReason).length > 0, '이유를 적지 않았다');
  });

  test('★★ 배선: 계좌 줄을 못 읽으면 수익률이 null 이다', async () => {
    const r = await hitListTables({
      paper_challenges: { data: [chalRow], error: null },
      paper_accounts: { data: null, error: { message: 'boom' } },
      paper_positions: { data: [], error: null },
    });
    const c = r.json.challenges[0];
    eq(c.balance, null);        // 전부터 null 이었다
    eq(c.returnPct, null);
    assert(String(c.returnPctReason).length > 0, '이유를 적지 않았다');
  });

}
