// src/lib/engine/lifecycleRows.test.ts
//
// **DB가 코드보다 뒤처져도 이미 열린 포지션은 계속 관리한다.**
//
// 마이그레이션이 아직인 DB에 코드가 먼저 닿으면, 새 칸을 넣은 조회는
// PostgREST가 통째로 거절한다. 그때 회차가 죽으면 청산·보호·복구가 함께
// 멈춘다 — 못 여는 것은 불편이고 열린 것을 못 닫는 것은 사고다.
//
// 여기서는 **후퇴가 좁게 일어나는지**를 본다. 아무 실패에나 후퇴하면
// 권한 오류·연결 끊김이 "마이그레이션이 아직"으로 덮여 정상 회차처럼
// 보인다.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, assert, eq } from '../../test/harness';
import {
  loadLifecycleRows, isMissingIdentityColumn, isMissingRiskSnapshotColumn,
  LIFECYCLE_SELECT_RISK, LIFECYCLE_SELECT_IDENTITY, LIFECYCLE_SELECT_LEGACY,
  IDENTITY_COLUMNS, RISK_SNAPSHOT_COLUMNS,
} from './lifecycleRows';
import { managedCandidates, mayActOn } from './managedPosition';
import { collectLifecycleFailures, exitRunOutcome } from './exitRunOutcome';

const T = '2026-08-27T09:00:00.000Z';

/** 090가 적용된 DB의 줄 */
const rowWithIdentity = (o: any = {}) => ({
  id: 'ord-1', connection_id: 'conn-bn', exchange: 'binance',
  symbol: 'BTCUSDT', side: 'BUY', avg_price: 100, stop_loss: 90,
  status: 'FILLED', reduce_only: false, acked_at: T,
  signal_id: '[s:scalp]sig-1', stop_policy: 'FIXED_SL',
  execution_profile_id: 'MAX_LEV_100X',
  execution_preset_id: 'EXACT_100X',
  execution_contract_version: 2,
  ...o,
});

/** 090 + 091이 적용된 DB의 줄 */
const rowWithRisk = (o: any = {}) => ({
  ...rowWithIdentity(),
  entry_adverse_distance_pct: 0.4,
  entry_liquidation_distance_pct_raw: 0.6,
  ...o,
});

/** 090가 아직인 DB의 줄 — 세 칸이 **아예 없다** */
const rowLegacy = (o: any = {}) => {
  const r: any = rowWithIdentity(o);
  for (const c of IDENTITY_COLUMNS) delete r[c];
  return r;
};

/**
 * 091만 아직인 DB. RISK 모양만 거절하고 IDENTITY는 받는다.
 *
 * 시험이 이 헬퍼를 쓰는 것이 요점이다 — "첫 조회가 곧 IDENTITY"라고
 * 가정하면 단계가 하나 늘 때마다 시험이 조용히 다른 것을 보게 된다.
 */
const rejectRisk = (sel: string) =>
  sel === LIFECYCLE_SELECT_RISK
    ? { error: { code: '42703',
        message: 'column live_orders.entry_adverse_distance_pct does not exist' } }
    : null;

/** PostgREST가 모르는 칼럼에 주는 오류 */
const missingCol = (col: string) => ({
  code: '42703',
  message: `column live_orders.${col} does not exist`,
});

/**
 * 조회 하나를 흉내 낸다. 어떤 select로 몇 번 불렸는지 센다 —
 * "후퇴했다"를 글자가 아니라 **호출 기록**으로 확인한다.
 */
function fakeQuery(handler: (select: string) => { data?: any; error?: any }) {
  const calls: string[] = [];
  const fn = async (select: string) => {
    calls.push(select);
    const r = handler(select);
    return { data: r.data ?? null, error: r.error ?? null };
  };
  return { fn, calls };
}

export function runLifecycleRowsTests() {
  console.log('\n🗄  주문 장부 읽기 — 090 미적용에서도 멈추지 않는다');

  // ── 오류가 없는데 목록이 배열이 아니면 **읽은 것이 아니다** ──
  //
  // 호출자(`exit-monitor`)는 `loaded.error || loaded.projection == null`로
  // 회차를 멈춘다. `projection`이 채워지고 `error`가 null이면 그 관문이
  // **발동할 수 없고**, 청산·보호·복구가 그 회차에 한 건도 돌지 않으면서
  // 화면에는 정상 회차로 남는다. 호출자가 `{ data: r?.data, error: r?.error }`
  // 로 쓰므로 `r`이 nullish면 바로 이 조합이 된다.

  /** 오류 없이 값만 주는 조회. `fakeQuery`는 data를 null로 정규화해서 못 쓴다 */
  const rawQuery = (data: any) => {
    const calls: string[] = [];
    return { calls, fn: async (select: string) => { calls.push(select); return { data, error: null }; } };
  };

  for (const [label, data] of [
    ['null', null], ['undefined', undefined], ['객체', {}], ['문자열', 'rows'], ['숫자', 0],
  ] as [string, any][]) {
    test(`★ 오류 없이 목록이 ${label}이면 '0건'으로 적지 않는다`, () => {
      const q = rawQuery(data);
      return loadLifecycleRows(q.fn).then(r => {
        eq(r.projection, null, `★ ${label}을 읽은 것으로 적었습니다 — 호출자 관문이 발동하지 못합니다`);
        assert(r.error != null, '왜 못 읽었는지를 적어야 한다');
        assert(/0건이라는 뜻이 아닙니다/.test(String(r.error)), '0건과 못 읽음을 가르는 문구가 있어야 한다');
        eq(r.rows.length, 0);
        eq(q.calls.length, 1, '못 읽은 것을 후퇴로 읽어 다시 조회하면 안 된다');
      });
    });
  }

  test('★ 진짜 빈 목록은 막지 않는다 — 0건은 읽은 것이다', () => {
    const q = rawQuery([]);
    return loadLifecycleRows(q.fn).then(r => {
      eq(r.projection, 'RISK', '빈 배열을 못 읽음으로 바꾸면 안 된다');
      eq(r.error, null);
      eq(r.rows.length, 0);
    });
  });

  test('★ 한 줄이라도 있으면 그대로 읽는다 (동작 변화 0)', () => {
    const q = rawQuery([rowWithRisk()]);
    return loadLifecycleRows(q.fn).then(r => {
      eq(r.projection, 'RISK');
      eq(r.error, null);
      eq(r.rows.length, 1);
    });
  });

  test('★ exit-monitor 가 projection==null 로 회차를 멈춘다 (배선)', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/app/api/autotrade/exit-monitor/route.ts'), 'utf8');
    assert(/loaded\.error \|\| loaded\.projection == null/.test(src),
      '라우트가 projection==null 로 멈추지 않는다 — 이 수정이 닿지 않는다');
    assert(src.includes('data: r?.data, error: r?.error'),
      '호출자 모양이 바뀌었다 — 이 시험의 전제를 다시 확인해야 한다');
  });

  // Missing-column fallback still has to prove it received a list. An invalid
  // IDENTITY response must not trigger LEGACY; that would hide a read failure.
  for (const projection of ['IDENTITY', 'LEGACY'] as const) {
    const expectedSelects = projection === 'IDENTITY'
      ? [LIFECYCLE_SELECT_RISK, LIFECYCLE_SELECT_IDENTITY]
      : [LIFECYCLE_SELECT_RISK, LIFECYCLE_SELECT_IDENTITY, LIFECYCLE_SELECT_LEGACY];
    const fallbackQuery = (data: any) => {
      const calls: string[] = [];
      return { calls, fn: async (select: string) => {
        calls.push(select);
        if (select === LIFECYCLE_SELECT_RISK)
          return { data: null, error: missingCol('entry_adverse_distance_pct') };
        if (projection === 'LEGACY' && select === LIFECYCLE_SELECT_IDENTITY)
          return { data: null, error: missingCol('execution_profile_id') };
        return { data, error: null };
      } };
    };
    for (const [label, data] of [
      ['null', null], ['undefined', undefined], ['object', {}], ['string', 'rows'], ['number', 0],
    ] as [string, any][]) {
      test(`★ ${projection}: unreadable ${label} is not a successful empty list`, async () => {
        const q = fallbackQuery(data);
        const r = await loadLifecycleRows(q.fn);
        eq(r.projection, null);
        assert(r.error != null && /0건이라는 뜻이 아닙니다/.test(r.error));
        eq(r.rows.length, 0);
        eq(q.calls.join('|'), expectedSelects.join('|'), 'only a proven missing column permits another query');
        const outcome = exitRunOutcome({ results: [],
          lifecycleFailed: collectLifecycleFailures({ error: r.error, results: [] }) });
        eq(outcome.status, 'FAILED');
        eq(outcome.ok, false);
        assert(outcome.errors != null && /0건이라는 뜻이 아닙니다/.test(outcome.errors));
      });
    }
    for (const [label, rows] of [
      ['empty', []], ['one row', [projection === 'LEGACY' ? rowLegacy() : rowWithIdentity()]],
    ] as [string, any[]][]) {
      test(`★ ${projection}: a real ${label} list keeps its projection and rows`, async () => {
        const q = fallbackQuery(rows);
        const r = await loadLifecycleRows(q.fn);
        eq(r.projection, projection);
        eq(r.error, null);
        eq(r.rows, rows);
        eq(q.calls.join('|'), expectedSelects.join('|'));
        const outcome = exitRunOutcome({ results: [],
          lifecycleFailed: collectLifecycleFailures({ error: r.error, results: [] }) });
        eq(outcome.status, 'OK');
        eq(outcome.ok, true);
      });
    }
  }

  // ① 칸이 있으면 한 번에 읽는다
  test('★ 091까지 있으면 위험 스냅숏까지 한 번에 읽는다', () => {
    const q = fakeQuery(() => ({ data: [rowWithRisk()] }));
    return loadLifecycleRows(q.fn).then(r => {
      eq(r.projection, 'RISK');
      eq(r.error, null);
      eq(r.rows.length, 1);
      eq(q.calls.length, 1, '★ 멀쩡한데 두 번 읽었습니다');
      eq(q.calls[0], LIFECYCLE_SELECT_RISK);
      eq(r.rows[0].entry_adverse_distance_pct, 0.4);
    });
  });

  test('★ 계약 칸이 있으면 identity까지 한 번에 읽는다 (091만 아직)', () => {
    const q = fakeQuery(sel => rejectRisk(sel) ?? { data: [rowWithIdentity()] });
    return loadLifecycleRows(q.fn).then(r => {
      eq(r.projection, 'IDENTITY');
      eq(r.error, null);
      eq(r.rows.length, 1);
      eq(q.calls.length, 2, '정확히 한 단계만 후퇴한다');
      eq(q.calls[1], LIFECYCLE_SELECT_IDENTITY);
      eq(r.rows[0].execution_preset_id, 'EXACT_100X');
    });
  });

  // ★ 이 시험이 ⑤B의 핵심 보장이다.
  //
  //   091이 아직이라고 **계약 세 칸까지 함께 잃으면** 이미 검증된 ⑤A의
  //   4시간 TIME_EXIT이 죽는다. 새 위험 기록이 없다는 이유로 되는 종료까지
  //   멈추는 것은 후퇴가 아니라 고장이다.
  test('★ 091이 아직이어도 실행 계약 칸을 잃지 않는다 — TIME_EXIT이 산다', () => {
    const q = fakeQuery(sel => rejectRisk(sel)
      ?? { data: [rowWithIdentity({ stop_policy: 'NO_FIXED_SL', stop_loss: null })] });
    return loadLifecycleRows(q.fn).then(r => {
      eq(r.projection, 'IDENTITY', '★ LEGACY로 내려가면 계약을 잃는다');
      const c = managedCandidates(r.rows);
      eq(c.authorityCandidates.length, 1,
        '★ 091이 아직이라고 전용 종료 권한 후보가 사라졌습니다 — TIME_EXIT이 멈춥니다');
      eq(c.authorityCandidates[0].capabilities.timeExit, true);
      // 위험 스냅숏은 **없다.** 그건 UNKNOWN이고 0이 아니다.
      eq(c.authorityCandidates[0].entryAdverseDistancePct, null,
        '★ 없는 위험 기록을 숫자로 만들었습니다');
      eq(c.authorityCandidates[0].entryLiquidationDistancePctRaw, null);
    });
  });

  test('★ 091 스냅숏이 있으면 후보가 그 값을 그대로 들고 온다', () => {
    const q = fakeQuery(() => ({ data: [rowWithRisk({
      stop_policy: 'NO_FIXED_SL', stop_loss: null,
      entry_adverse_distance_pct: 0.37, entry_liquidation_distance_pct_raw: 0.58,
    })] }));
    return loadLifecycleRows(q.fn).then(r => {
      const c = managedCandidates(r.rows);
      eq(c.authorityCandidates.length, 1);
      eq(c.authorityCandidates[0].entryAdverseDistancePct, 0.37);
      eq(c.authorityCandidates[0].entryLiquidationDistancePctRaw, 0.58);
    });
  });

  // ② 칸이 없으면 옛 모양으로 한 번 더
  test('★ 계약 칸이 없으면 옛 모양으로 다시 읽어 회차를 살린다', () => {
    const q = fakeQuery(sel => sel !== LIFECYCLE_SELECT_LEGACY
      ? { error: missingCol('execution_profile_id') }
      : { data: [rowLegacy()] });
    return loadLifecycleRows(q.fn).then(r => {
      eq(r.error, null, '★ 090가 아직이라고 회차를 죽였습니다 — 열린 포지션이 방치됩니다');
      eq(r.projection, 'LEGACY');
      eq(r.rows.length, 1);
      eq(q.calls.length, 3, 'RISK → IDENTITY → LEGACY 순으로 한 단계씩만 내려간다');
      eq(q.calls[2], LIFECYCLE_SELECT_LEGACY);
      // 후퇴 모양에서 세 칸이 빠졌는지 — 넣은 채로 재시도하면 또 실패한다
      for (const c of IDENTITY_COLUMNS) {
        eq(LIFECYCLE_SELECT_LEGACY.includes(c), false, `${c}가 옛 모양에 남아 있습니다`);
      }
    });
  });

  // ③ 후퇴로 읽은 줄은 identity가 null이다 — 지어내지 않는다
  test('★ 후퇴로 읽은 줄의 identity는 null이지 추측값이 아니다', () => {
    const q = fakeQuery(sel => sel !== LIFECYCLE_SELECT_LEGACY
      ? { error: missingCol('execution_contract_version') }
      : { data: [rowLegacy()] });
    return loadLifecycleRows(q.fn).then(r => {
      const c = managedCandidates(r.rows);
      eq(c.positions.length, 1);
      eq(c.positions[0].executionIdentity, null,
        '★ 칸을 못 읽었는데 identity를 만들어 냈습니다');
    });
  });

  // ④ 후퇴해도 기존 고정 손절 포지션은 평소대로 관리된다
  test('★ 후퇴 상태에서도 고정 손절 포지션은 계속 관리된다', () => {
    const q = fakeQuery(sel => sel !== LIFECYCLE_SELECT_LEGACY
      ? { error: missingCol('execution_preset_id') }
      : { data: [rowLegacy({ stop_policy: 'FIXED_SL', stop_loss: 90 })] });
    return loadLifecycleRows(q.fn).then(r => {
      const c = managedCandidates(r.rows);
      eq(c.positions.length, 1, '★ 후퇴가 관리 대상을 줄였습니다');
      eq(c.positions[0].management.code, 'MANAGED');
      eq(mayActOn(c.positions[0]), true,
        '★ 마이그레이션이 아직이라는 이유로 열린 포지션을 못 닫게 됐습니다');
    });
  });

  // ⑤ 후퇴해도 NO_FIXED_SL 유예 규칙은 그대로다
  test('★ 후퇴 상태에서도 NO_FIXED_SL 유예가 유지된다', () => {
    const q = fakeQuery(sel => sel !== LIFECYCLE_SELECT_LEGACY
      ? { error: missingCol('execution_profile_id') }
      : { data: [rowLegacy({ stop_policy: 'NO_FIXED_SL', stop_loss: null })] });
    return loadLifecycleRows(q.fn).then(r => {
      const c = managedCandidates(r.rows);
      eq(c.positions.length, 0, '★ 후퇴가 PR1의 유예를 풀었습니다');
      assert(!!c.deferred.find((d: any) => d.code === 'NO_FIXED_SL_EXIT_UNWIRED'),
        '유예 기록은 그대로 남는다');
    });
  });
  // 후퇴 모양이 `stop_policy`를 함께 빼면 위 규칙이 조용히 풀린다.
  test('★ 옛 모양도 stop_policy는 읽는다', () => {
    eq(LIFECYCLE_SELECT_LEGACY.includes('stop_policy'), true,
      '★ 후퇴가 손절 정책까지 버렸습니다 — NO_FIXED_SL 주문이 일반 생명주기로 들어갑니다');
  });

  // ⑥ 090와 무관한 오류에는 후퇴하지 않는다
  test('★ 090와 무관한 오류는 후퇴하지 않고 실패한다', () => {
    const others = [
      { code: '42501', message: 'permission denied for table live_orders' },
      { code: 'PGRST301', message: 'JWT expired' },
      { message: 'fetch failed' },
      // 다른 칼럼이 없다는 오류 — 이건 우리 문제가 아니다
      { code: '42703', message: 'column live_orders.strategy_id does not exist' },
    ];
    return Promise.all(others.map(err => {
      const q = fakeQuery(() => ({ error: err }));
      return loadLifecycleRows(q.fn).then(r => {
        eq(r.projection, null, `★ ${err.message}를 "090 미적용"으로 읽었습니다`);
        assert(!!r.error, '실패는 실패로 적는다');
        eq(q.calls.length, 1, `★ ${err.message}에 후퇴를 시도했습니다 — 진짜 고장이 덮입니다`);
      });
    })).then(() => undefined);
  });

  // ⑦ 후퇴 판정 자체
  test('후퇴 판정은 세 칸을 가리키는 "칼럼 없음"에만 참이다', () => {
    for (const c of IDENTITY_COLUMNS) {
      eq(isMissingIdentityColumn(missingCol(c)), true, c);
      eq(isMissingIdentityColumn({
        code: 'PGRST204',
        message: `Could not find the '${c}' column of 'live_orders' in the schema cache`,
      }), true, `${c} (스키마 캐시)`);
    }
    for (const [err, why] of [
      [null, '오류 없음'],
      [{ code: '42501', message: 'permission denied' }, '권한'],
      [{ code: '42703', message: 'column live_orders.foo does not exist' }, '다른 칼럼'],
      [{ message: 'execution_profile_id' }, '코드도 문구도 칼럼 없음이 아님'],
    ] as Array<[any, string]>) {
      eq(isMissingIdentityColumn(err), false, why);
    }
  });

  test('091 후퇴 판정은 두 칸을 가리키는 "칼럼 없음"에만 참이다', () => {
    for (const c of RISK_SNAPSHOT_COLUMNS) {
      eq(isMissingRiskSnapshotColumn(missingCol(c)), true, c);
      eq(isMissingRiskSnapshotColumn({
        code: 'PGRST204',
        message: `Could not find the '${c}' column of 'live_orders' in the schema cache`,
      }), true, `${c} (스키마 캐시)`);
      // 090 판정과 **섞이지 않는다** — 섞이면 한 단계를 건너뛴다
      eq(isMissingIdentityColumn(missingCol(c)), false, `${c}는 090 칸이 아니다`);
    }
    for (const c of IDENTITY_COLUMNS) {
      eq(isMissingRiskSnapshotColumn(missingCol(c)), false, `${c}는 091 칸이 아니다`);
    }
    eq(isMissingRiskSnapshotColumn({ code: '42501', message: 'permission denied' }), false);
    eq(isMissingRiskSnapshotColumn(null), false);
  });

  test('★ 091 모양에 090 세 칸이 전부 들어 있다', () => {
    for (const c of IDENTITY_COLUMNS) {
      eq(LIFECYCLE_SELECT_RISK.includes(c), true,
        `★ ${c}가 091 모양에서 빠졌습니다 — 091을 적용한 DB가 계약을 잃습니다`);
    }
    for (const c of RISK_SNAPSHOT_COLUMNS) {
      eq(LIFECYCLE_SELECT_RISK.includes(c), true, c);
      eq(LIFECYCLE_SELECT_IDENTITY.includes(c), false,
        `★ ${c}가 IDENTITY 모양에 남아 있습니다 — 후퇴해도 또 실패합니다`);
      eq(LIFECYCLE_SELECT_LEGACY.includes(c), false, `${c}가 옛 모양에 남아 있습니다`);
    }
    eq(LIFECYCLE_SELECT_RISK.includes('stop_policy'), true);
  });

  test('두 번째 조회까지 실패하면 실패로 적는다', () => {
    const q = fakeQuery(sel => sel !== LIFECYCLE_SELECT_LEGACY
      ? { error: missingCol('execution_profile_id') }
      : { error: { code: '42501', message: 'permission denied' } });
    return loadLifecycleRows(q.fn).then(r => {
      eq(r.projection, null);
      eq(r.rows.length, 0, '못 읽은 것을 0건으로 적지 않는다');
      assert(String(r.error).includes('permission'), '두 번째 실패 사유를 적는다');
    });
  });

  test('던져진 예외도 같은 규칙으로 다룬다', () => {
    const q = fakeQuery(sel => {
      if (sel !== LIFECYCLE_SELECT_LEGACY) throw missingCol('execution_preset_id');
      return { data: [rowLegacy()] };
    });
    return loadLifecycleRows(q.fn).then(r => {
      eq(r.projection, 'LEGACY');
      eq(r.rows.length, 1);
    });
  });
}
