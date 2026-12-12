// src/lib/strategies/syncPlan.test.ts
//
// 막으려는 것:
//  1. **새 기기에서 로그인했더니 전략이 다 지워지는 것.** 새 기기의
//     localStorage는 비어 있다. 그걸 "사용자가 다 지웠다"로 읽으면
//     휴대폰 로그인 한 번에 PC에서 만든 전략이 전부 사라진다
//  2. 서버 조회가 실패했는데 빈 목록을 그리는 것 — 사용자는 날아갔다고
//     믿고 다시 만들고, 서버에는 원본이 남아 중복이 된다.
//     그리고 둘 다 켜지면 주문이 두 번 나간다
//  3. 양쪽이 다 바뀌었는데 조용히 최신 것을 고르는 것 — 진 쪽의 변경은
//     흔적도 없이 사라지고, 사용자는 자기가 바꾼 게 안 먹혔다고만 안다
import { test, assert, eq } from '../../test/harness';
import { syncPlan, listVerdict, fingerprintOf, fromRow, updatedAtUnreadable,
  rowToStrategy, toRow } from './syncPlan';

const S = (id: string, over: any = {}): any =>
  ({ id, name: id, enabled: false, tp: 1, updatedAt: 1000, createdAt: 0, ...over });

export function runStrategySyncTests() {
  console.log('[전략 동기화 — 없는 것을 지운 것으로 읽지 않는다]');

  test('새 기기의 빈 목록이 서버 전략을 지우지 않는다', () => {
    // 이게 이 파일이 있는 이유다. 휴대폰으로 한 번 로그인한 것만으로
    // PC에서 만든 전략이 사라지면 안 된다.
    const p = syncPlan({ local: [], remote: [S('a'), S('b')], remoteReadOk: true });
    eq(p.deletions.length, 0);
    eq(p.downloads.length, 2);
    eq(p.uploads.length, 0);
    assert(p.downloads[0].reason.includes('지워진 것이 아닙니다'), p.downloads[0].reason);
  });

  test('서버에 없는 것은 올린다', () => {
    const p = syncPlan({ local: [S('a')], remote: [], remoteReadOk: true });
    eq(p.uploads.length, 1);
    eq(p.deletions.length, 0);
  });

  test('어떤 경우에도 지울 것을 내지 않는다', () => {
    const cases: any[] = [
      { local: [], remote: [S('a')], remoteReadOk: true },
      { local: [S('a')], remote: [], remoteReadOk: true },
      { local: [S('a')], remote: [S('a', { tp: 9 })], remoteReadOk: true },
      { local: [], remote: [], remoteReadOk: true },
    ];
    for (const c of cases) eq(syncPlan(c).deletions.length, 0, JSON.stringify(c.local));
  });

  console.log('[전략 동기화 — 못 읽었으면 아무것도 쓰지 않는다]');

  test('서버를 못 읽으면 올리지도 내리지도 않는다', () => {
    // 서버 상태를 모르는 채로 올리면 갱신인지 새로 만드는 건지도 모른다.
    const p = syncPlan({ local: [S('a')], remote: null, remoteReadOk: false });
    eq(p.blocked, true);
    eq(p.ok, false);
    eq(p.uploads.length, 0);
    assert(p.reason.includes('중복'), p.reason);
  });

  test('읽었는지조차 모르면 성공으로 치지 않는다', () => {
    const p = syncPlan({ local: [S('a')], remote: [], remoteReadOk: null });
    eq(p.blocked, true);
    assert(p.reason.includes('확인하지 못했습니다'), p.reason);
  });

  test('입력이 아예 없어도 막는다', () => {
    eq(syncPlan(null).blocked, true);
    eq(syncPlan(undefined as any).ok, false);
  });

  console.log('[전략 동기화 — 양쪽이 바뀌면 고르지 않는다]');

  test('마지막 동기화 이후 양쪽이 다 바뀌면 충돌이다', () => {
    // 휴대폰에서 손절을, PC에서 익절을 바꿨다. 최신 것만 남기면
    // 다른 하나는 소리 없이 사라진다.
    const p = syncPlan({
      local: [S('a', { sl: 2, updatedAt: 3000 })],
      remote: [S('a', { tp: 3, updatedAt: 2500 })],
      remoteReadOk: true, lastSyncAtMs: 2000,
    });
    eq(p.conflicts.length, 1);
    eq(p.uploads.length, 0);
    eq(p.downloads.length, 0);
    assert(p.conflicts[0].reason.includes('조용히 없어집니다'), p.conflicts[0].reason);
    assert(p.reason.includes('직접 정하세요'), p.reason);
  });

  test('한쪽만 바뀌었으면 그쪽이 이긴다', () => {
    const up = syncPlan({
      local: [S('a', { tp: 9, updatedAt: 3000 })],
      remote: [S('a', { updatedAt: 1000 })],
      remoteReadOk: true, lastSyncAtMs: 2000,
    });
    eq(up.uploads.length, 1);
    eq(up.conflicts.length, 0);

    const down = syncPlan({
      local: [S('a', { updatedAt: 1000 })],
      remote: [S('a', { tp: 9, updatedAt: 3000 })],
      remoteReadOk: true, lastSyncAtMs: 2000,
    });
    eq(down.downloads.length, 1);
    eq(down.conflicts.length, 0);
  });

  test('마지막 동기화 시각을 모르면 최신 것을 고르지 않는다', () => {
    // 모르는 채로 고르면 진 쪽 변경이 사라진다. 모를 때는 물어본다.
    const p = syncPlan({
      local: [S('a', { tp: 9, updatedAt: 3000 })],
      remote: [S('a', { tp: 1, updatedAt: 1000 })],
      remoteReadOk: true,
    });
    eq(p.conflicts.length, 1);
    eq(p.uploads.length, 0);
    assert(p.conflicts[0].reason.includes('확인하지 못했습니다'), p.conflicts[0].reason);
  });

  test('내용이 같으면 저장 시각이 달라도 충돌이 아니다', () => {
    // 저장만 다시 눌러도 updatedAt은 바뀐다. 그게 변경은 아니다.
    const p = syncPlan({
      local: [S('a', { updatedAt: 5000 })],
      remote: [S('a', { updatedAt: 1000 })],
      remoteReadOk: true, lastSyncAtMs: 2000,
    });
    eq(p.inSync.length, 1);
    eq(p.conflicts.length, 0);
    eq(p.summary, '이미 같습니다');
  });

  test('내용은 다른데 양쪽 다 안 바뀐 것으로 나오면 충돌로 둔다', () => {
    const p = syncPlan({
      local: [S('a', { tp: 9, updatedAt: 500 })],
      remote: [S('a', { tp: 1, updatedAt: 600 })],
      remoteReadOk: true, lastSyncAtMs: 2000,
    });
    eq(p.conflicts.length, 1);
    assert(p.conflicts[0].reason.includes('어긋났습니다'), p.conflicts[0].reason);
  });

  test('시각은 지문에서 뺀다', () => {
    eq(fingerprintOf(S('a', { updatedAt: 1 })), fingerprintOf(S('a', { updatedAt: 999 })));
    assert(fingerprintOf(S('a', { tp: 1 })) !== fingerprintOf(S('a', { tp: 2 })), '내용은 잡아야 한다');
  });

  test('id가 없는 줄은 세지 않는다', () => {
    const p = syncPlan({ local: [S(''), S('a')], remote: [], remoteReadOk: true });
    eq(p.uploads.length, 1);
  });

  console.log('[전략 동기화 — 못 읽었을 때 빈 목록을 그리지 않는다]');

  test('서버를 못 읽으면 전략이 없다고 하지 않는다', () => {
    const v = listVerdict([], null, false);
    eq(v.complete, false);
    eq(v.strategies.length, 0);
    assert(v.warning.includes('없다는 뜻이 아닙니다'), v.warning);
    assert(v.warning.includes('중복'), v.warning);
  });

  test('서버를 못 읽어도 브라우저 것은 보여 준다', () => {
    const v = listVerdict([S('a')], null, false);
    eq(v.source, 'BROWSER');
    eq(v.strategies.length, 1);
    eq(v.complete, false);
    assert(v.warning.includes('다른 기기'), v.warning);
  });

  test('아직 안 올라간 전략이 있으면 그렇다고 적는다', () => {
    const v = listVerdict([S('local-only')], [S('a')], true);
    eq(v.source, 'MERGED');
    eq(v.strategies.length, 2);
    assert(v.warning.includes('기기를 바꾸면'), v.warning);
  });

  test('전부 서버에 있으면 군말이 없다', () => {
    const v = listVerdict([S('a')], [S('a')], true);
    eq(v.source, 'SERVER');
    eq(v.warning, '');
    eq(v.strategies.length, 1);
  });

  test('최신순으로 낸다', () => {
    const v = listVerdict([], [S('old', { updatedAt: 100 }), S('new', { updatedAt: 900 })], true);
    eq(v.strategies[0].id, 'new');
  });

  console.log('[전략 동기화 — 모르는 칸을 그럴듯하게 채우지 않는다]');

  test('enabled는 true일 때만 true다', () => {
    // 'true' 문자열이나 1을 켜짐으로 읽으면 안 켠 전략이 돈다.
    for (const v of ['true', 1, 'yes', null, undefined]) {
      eq(fromRow({ id: 'a', enabled: v })!.enabled, false, String(v));
    }
    eq(fromRow({ id: 'a', enabled: true })!.enabled, true);
  });

  test('id가 없으면 줄을 만들지 않는다', () => {
    eq(fromRow({ name: 'x' }), null);
    eq(fromRow(null), null);
  });

  test('ISO 시각을 읽는다', () => {
    const r = fromRow({ id: 'a', updated_at: '2026-01-01T00:00:00Z' });
    eq(r!.updatedAt, Date.parse('2026-01-01T00:00:00Z'));
  });

  console.log('[전략 동기화 — 못 읽은 수정 시각을 1970년으로 적지 않는다]');

  // 2026-12-05 실측 RED. `fromRow` 는 바로 위 주석에 **"모르는 칸을
  // 그럴듯한 기본값으로 채우지 않는다"** 고 적어 두고, 그 아래에서
  // `ms(...) ?? 0` 으로 시각을 채웠다. 돌려서 받은 답:
  //
  //   updated_at: undefined · null · '' · '  ' · 'not-a-date'
  //               · '2026-13-45' · true · {} · []  → 전부 updatedAt: 0
  //
  // 그 0 이 세 곳으로 흘렀다:
  //   ① listVerdict 의 최신순 → **가장 옛날**로 놓이고 warning 은 ''
  //   ② sync.ts:52 의 `r.updatedAt > l.updatedAt` → **항상 false** →
  //      다른 기기에서 고친 전략이 흔적 없이 밀린다
  //   ③ api/strategies/sync/route.ts:54 →
  //      `new Date(0).toISOString()` = **1970-01-01T00:00:00.000Z** 가
  //      DB 에 다시 쓰인다. 그러면 이후 모든 충돌에서 진다
  //
  // ②③ 은 점유된 파일이라 이 PR 에서 못 고친다. 여기서 고칠 수 있는
  // 것은 **0 이 사실인지 자리인지 구분하고, 화면에 말하는 것**이다.

  const BAD_TIMES: any[] = [undefined, null, '', '  ', 'not-a-date',
    '2026-13-45', true, false, {}, [], NaN, Infinity];

  test('★ 못 읽은 시각을 "읽었다"로 적지 않는다', () => {
    for (const bad of BAD_TIMES) {
      const r = fromRow({ id: 'a', updated_at: bad, created_at: bad }) as any;
      eq(r.updatedAtReadable, false, `updated_at ${JSON.stringify(bad)}`);
      eq(r.createdAtReadable, false, `created_at ${JSON.stringify(bad)}`);
      // 숫자 칸의 **모양은 바꾸지 않는다** — 점유된 호출부가 number 로 읽는다
      eq(typeof r.updatedAt, 'number', `타입 ${JSON.stringify(bad)}`);
    }
  });

  test('★ 읽은 시각은 읽었다고 적는다 (대조군)', () => {
    const r = fromRow({ id: 'a', updated_at: '2026-01-01T00:00:00Z', created_at: 5 }) as any;
    eq(r.updatedAtReadable, true);
    eq(r.createdAtReadable, true);
    eq(r.updatedAt, Date.parse('2026-01-01T00:00:00Z'));
    eq(r.createdAt, 5);
  });

  test('★ 판정자는 fromRow 를 거치지 않은 줄도 본다', () => {
    // 브라우저 저장소에서 온 줄에는 깃발이 없다. 원래 값을 직접 읽는다.
    eq(updatedAtUnreadable({ id: 'a', updatedAt: 'not-a-date' }), true);
    eq(updatedAtUnreadable({ id: 'a', updatedAt: undefined }), true);
    eq(updatedAtUnreadable({ id: 'a' }), true);
    // 멀쩡한 로컬 전략은 Date.now() 로 저장된다 — 걸리지 않는다
    eq(updatedAtUnreadable({ id: 'a', updatedAt: Date.now() }), false);
    eq(updatedAtUnreadable({ id: 'a', updated_at: '2026-01-01T00:00:00Z' }), false);
    // 깃발이 거짓이면 숫자가 멀쩡해 보여도 모름이다
    eq(updatedAtUnreadable({ id: 'a', updatedAt: 0, updatedAtReadable: false }), true);
  });

  test('★ 시각을 못 읽은 전략이 있으면 화면에 말한다', () => {
    // 예전에는 warning 이 '' 였다 — 사용자는 아무것도 못 봤다.
    const v = listVerdict([], [
      fromRow({ id: 'a', name: '읽힘', updated_at: '2026-12-01T00:00:00Z' }),
      fromRow({ id: 'b', name: '못 읽음', updated_at: 'not-a-date' }),
    ], true);
    assert(v.warning.includes('1개'), v.warning);
    assert(v.warning.includes('시각'), v.warning);
    assert(v.warning.includes('밀릴 수 있습니다'), v.warning);
    // 목록에서 빼지 않는다 — 안 보이면 사용자가 다시 만들고 중복이 된다
    eq(v.strategies.length, 2);
    eq(v.complete, true);
  });

  test('★ 여러 개면 개수를 센다', () => {
    const v = listVerdict([], [
      fromRow({ id: 'a', updated_at: 'nope' }),
      fromRow({ id: 'b', updated_at: null }),
      fromRow({ id: 'c', updated_at: '2026-12-01T00:00:00Z' }),
    ], true);
    assert(v.warning.includes('2개'), v.warning);
    eq(v.strategies.length, 3);
  });

  test('★ 로컬 전용 경고와 시각 경고가 둘 다 나온다', () => {
    const local = [S('L1', { updatedAt: Date.now() })];
    const v = listVerdict(local, [fromRow({ id: 'R1', updated_at: 'nope' })], true);
    assert(v.warning.includes('서버에 올라가지 않은'), v.warning);
    assert(v.warning.includes('시각'), v.warning);
    eq(v.source, 'MERGED');
  });

  test('★ 대조군 — 다 읽혔으면 경고가 없고 최신순이 그대로다', () => {
    const v = listVerdict([], [
      fromRow({ id: 'old', updated_at: '2026-01-01T00:00:00Z' }),
      fromRow({ id: 'new', updated_at: '2026-12-01T00:00:00Z' }),
    ], true);
    eq(v.warning, '');
    eq(v.source, 'SERVER');
    eq(v.strategies.map((s: any) => s.id).join(','), 'new,old');
  });

  test('★ 대조군 — 서버를 못 읽은 경우의 기존 경고를 덮지 않는다', () => {
    const v = listVerdict([S('L1')], null, false);
    eq(v.complete, false);
    eq(v.source, 'BROWSER');
    assert(v.warning.includes('서버 목록을 읽지 못해'), v.warning);
  });

  // ── 라우트가 들고 있던 사본 — 같은 판정으로 모았다 ─────────
  //
  // `api/strategies/sync/route.ts` 가 제 사본으로 줄↔전략을 읽고 있었고,
  // 그 사본만 시각을 지어냈다. 여기 적는 값은 **라우트 모듈을 그대로
  // 돌려서 잰 것**이다 (2026-12-09).

  /** 못 읽은 시각 11가지 — `fromRow` 주석의 목록과 같다 */
  const UNREADABLE: any[] = [undefined, null, '', '   ', 'not-a-date', '2026-13-45',
    true, {}, [], NaN, Infinity];

  test('★ 못 읽은 updated_at 이 "지금"이 되지 않는다 (덮어쓰기의 원인)', () => {
    // 고치기 전 라우트 사본:
    //   updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
    // → undefined · null · '' · NaN 이 **지금**이 됐다. "지금"은 언제나
    //   마지막 동기화보다 뒤이므로 `syncPlan` 이 remoteChanged 로 읽고
    //   DOWNLOAD 를 골라 **이 브라우저의 수정을 조용히 덮는다.**
    const now = Date.now();
    const bad: string[] = [];
    for (const v of UNREADABLE) {
      const r = rowToStrategy({ id: 'str-1', updated_at: v, created_at: v });
      if (!r) { bad.push(`${String(v)}: null 이 나왔다`); continue; }
      if (Math.abs((r.updatedAt as number) - now) < 60_000) {
        bad.push(`${String(v)}: updatedAt 이 지금(${r.updatedAt})이 됐다`);
      }
      if (r.updatedAtReadable !== false) bad.push(`${String(v)}: readable 깃발이 ${String(r.updatedAtReadable)}`);
      if (r.createdAtReadable !== false) bad.push(`${String(v)}: createdAt 깃발이 ${String(r.createdAtReadable)}`);
      if (!Number.isFinite(r.updatedAt)) bad.push(`${String(v)}: updatedAt 이 수가 아니다 (${String(r.updatedAt)})`);
      if (!updatedAtUnreadable(r)) bad.push(`${String(v)}: updatedAtUnreadable 이 못 잡았다`);
    }
    eq(bad.join(' | '), '');
  });

  test('★ 못 읽은 시각의 서버 줄은 DOWNLOAD 가 아니라 CONFLICT 다', () => {
    // 덮어쓰기가 실제로 막히는지 — 판정기까지 이어서 본다.
    const local = [S('x', { tp: 2, updatedAt: 5_000 })];
    const remote = [rowToStrategy({ id: 'x', tp: 9, updated_at: 'nope', created_at: 'nope' })];
    const p = syncPlan({ local, remote, remoteReadOk: true, lastSyncAtMs: 1_000 });
    eq(p.downloads.length, 0);
    eq(p.uploads.length, 0);
    eq(p.conflicts.length, 1);
    assert(p.conflicts[0].reason.includes('언제 바뀌었는지 확인하지 못했습니다'), p.conflicts[0].reason);
    eq(p.conflicts[0].remoteUpdatedAt, null);
  });

  test('★ 못 읽은 시각 11가지 전부 — 한쪽이 조용히 이기지 않는다', () => {
    // 고치기 전(기준 52967828, 라우트 모듈을 그대로 돌려서 잰 값):
    //   undefined · null · '' · NaN  → updatedAt = **지금** → remoteChanged
    //     → **DOWNLOAD** (이 브라우저의 수정이 조용히 사라진다) 4건
    //   나머지 7가지                  → updatedAt = NaN → JSON 으로 null → CONFLICT
    // 고친 뒤: 11/11 **CONFLICT**.
    const bad: string[] = [];
    for (const v of UNREADABLE) {
      const r = rowToStrategy({ id: 'x', tp: 9, updated_at: v, created_at: v });
      const p = syncPlan({ local: [S('x', { tp: 2, updatedAt: 5_000 })], remote: [r],
        remoteReadOk: true, lastSyncAtMs: 1_000 });
      if (p.conflicts.length !== 1 || p.downloads.length || p.uploads.length) {
        bad.push(`${String(v)}: 충돌 ${p.conflicts.length} · 내림 ${p.downloads.length}`
          + ` · 올림 ${p.uploads.length}`);
      }
    }
    eq(bad.join(' | '), '');
  });

  test('★ 대조군 — 읽히는 시각은 그대로 내려받는다', () => {
    const r = rowToStrategy({ id: 'x', updated_at: '2026-12-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z' });
    eq(r!.updatedAtReadable, true);
    eq(r!.updatedAt, Date.parse('2026-12-01T00:00:00Z'));
    // 로컬은 마지막 동기화 이후 안 바뀌었고 서버만 바뀌었다 → DOWNLOAD
    const p = syncPlan({ local: [S('x', { tp: 2, updatedAt: 500 })], remote: [r],
      remoteReadOk: true, lastSyncAtMs: 1_000 });
    eq(p.downloads.length, 1);
    eq(p.conflicts.length, 0);
  });

  test('★ 라우트가 돌려주던 칸은 그대로 있다 (응답 모양을 깨지 않는다)', () => {
    const r: any = rowToStrategy({
      id: 'x', name: 'n', asset: 'BTC', market: 'crypto', timeframe: '4h',
      mode: 'paper', action: 'sell', conditions: [{ indicator: 'RSI' }],
      order_spec: { type: 'market', amount: 10, currency: 'KRW' },
      risk: { stopLossPct: 2 }, enabled: true, source: 'ai', prompt: 'p',
      updated_at: '2026-12-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z',
    });
    eq(r.action, 'sell');
    eq(r.timeframe, '4h');
    eq(r.order.amount, 10);
    eq(r.risk.stopLossPct, 2);
    eq(r.enabled, true);
    eq(r.source, 'ai');
    eq(r.prompt, 'p');
    eq(r.conditions.length, 1);
    // 빈 줄의 기본값도 예전과 같다
    const d: any = rowToStrategy({ id: 'y', updated_at: 0, created_at: 0 });
    eq(d.market, 'crypto'); eq(d.timeframe, '1h'); eq(d.mode, 'paper'); eq(d.action, 'buy');
    eq(d.order.currency, 'KRW'); eq(d.risk.stopLossPct, 0); eq(d.source, 'manual');
    eq(d.enabled, false);
  });

  test('★ 못 읽은 시각으로는 DB 줄을 만들지 않는다 (1970 도 예외도 없다)', () => {
    // 고치기 전 라우트 사본: `new Date(s.updatedAt).toISOString()`
    //   undefined · 'not-a-date' · {} · NaN → **RangeError** → batch 전체 500
    //   null                              → **1970-01-01 이 DB 에 적힌다**
    const bad: string[] = [];
    for (const v of [...UNREADABLE, 1e300, -1e300, 8.64e15 + 1]) {
      let got: any;
      try { got = toRow({ id: 'x', name: 'n', updatedAt: v, createdAt: v }, 'uid'); }
      catch (e: any) { bad.push(`${String(v)}: 던졌다 (${e?.constructor?.name})`); continue; }
      if (!('bad' in got)) {
        bad.push(`${String(v)}: 거절하지 않고 ${JSON.stringify((got as any).row.updated_at)} 을 적으려 했다`);
        continue;
      }
      if (!got.bad.includes('시각')) bad.push(`${String(v)}: 이유에 '시각'이 없다 — ${got.bad}`);
      if (!got.bad.includes('n')) bad.push(`${String(v)}: 어느 전략인지 안 적었다 — ${got.bad}`);
    }
    eq(bad.join(' | '), '');
  });

  test('★ 대조군 — 읽히는 시각은 예전과 똑같은 줄을 만든다', () => {
    const s = { id: 'x', name: 'n', asset: 'BTC', market: 'crypto', timeframe: '4h',
      mode: 'paper', action: 'sell', conditions: [{ indicator: 'RSI' }],
      order: { type: 'market', amount: 10, currency: 'KRW' }, risk: { stopLossPct: 2 },
      enabled: true, source: 'ai', prompt: 'p',
      createdAt: Date.parse('2026-11-01T00:00:00Z'), updatedAt: Date.parse('2026-12-01T00:00:00Z') };
    const got = toRow(s, 'uid-1') as any;
    assert(!('bad' in got), JSON.stringify(got));
    eq(got.row.user_id, 'uid-1');
    eq(got.row.created_at, '2026-11-01T00:00:00.000Z');
    eq(got.row.updated_at, '2026-12-01T00:00:00.000Z');
    eq(got.row.order_spec, s.order);
    eq(got.row.risk, s.risk);
    eq(got.row.action, 'sell');
    eq(got.row.enabled, true);
    eq(got.row.prompt, 'p');
    eq(got.row.source, 'ai');
  });

  test('★ 켜 둔 봇을 저장하다가 끄지 않는다', () => {
    // 읽기(`fromRow`)는 `=== true` 로 조여야 하지만, **쓰기를 조이면**
    // `'true'`·`1` 로 저장된 켜진 봇이 DB 에 false 로 적혀 꺼진다.
    const base = { id: 'x', name: 'n', createdAt: 1000, updatedAt: 2000 };
    for (const v of [true, 'true', 1]) {
      const got = toRow({ ...base, enabled: v }, 'u') as any;
      eq(got.row.enabled, true);
    }
    for (const v of [false, undefined, null, 0, '']) {
      const got = toRow({ ...base, enabled: v }, 'u') as any;
      eq(got.row.enabled, false);
    }
  });

  test('★ id 가 없는 줄은 지어내지 않는다', () => {
    eq(rowToStrategy({ updated_at: 0 }), null);
    eq(rowToStrategy(null), null);
    for (const s of [null, undefined, 'x', [], { name: 'n' }]) {
      const got: any = toRow(s, 'u');
      assert('bad' in got, JSON.stringify(got));
    }
  });
}
