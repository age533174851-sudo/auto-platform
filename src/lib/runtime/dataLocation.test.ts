// src/lib/runtime/dataLocation.test.ts
//
// 실제로 찾은 것:
//
//   AutoTradeEngine이 브라우저에서 전략을 주기적으로 평가한다
//   → listStrategies()가 읽는다
//   → src/lib/strategies/store.ts: window.localStorage.getItem(KEY)
//
// **전략이 브라우저 안에만 있다.** 서버는 그 전략이 있는지조차 모른다.
// 크론을 아무리 잘 붙여도 읽을 것이 없다.
//
// 막으려는 것:
//  1. 이걸 타이머 문제로 오해하는 것 — 크론을 붙이면 될 거라고 믿게 된다
//  2. 브라우저 저장을 전부 문제로 모는 것 — 접힘 상태는 거기 있는 게 맞다
//  3. 저장 위치를 모르는데 괜찮다고 하는 것
import { test, assert, eq } from '../../test/harness';
import {
  locationVerdict, auditDataLocations, DATA_ITEMS,
} from './dataLocation';

export function runDataLocationTests() {
  console.log('[저장 위치 — 크론을 붙여도 돌릴 것이 없었다]');

  test('실행에 쓰이는 것이 브라우저에만 있으면 막힌다', () => {
    const v = locationVerdict('EXECUTION', 'BROWSER_ONLY');
    eq(v.ok, false);
    assert(v.warning.includes('자동 실행이 되지 않습니다'), v.warning);
    assert(v.nextStep.includes('크론을 붙여도'), v.nextStep);
  });

  test('서버에 있으면 통과다', () => {
    for (const k of ['EXECUTION', 'USER_ASSET', 'PREFERENCE', 'EPHEMERAL'] as const) {
      const v = locationVerdict(k, 'SERVER');
      eq(v.ok, true, k);
      eq(v.warning, '', k);
    }
  });

  test('브라우저 저장을 전부 문제로 몰지 않는다', () => {
    // 접힘/펼침이나 정렬 순서는 거기 있는 것이 맞다. 전부 경고로 띄우면
    // 경고가 배경이 되고 진짜 문제가 묻힌다.
    eq(locationVerdict('PREFERENCE', 'BROWSER_ONLY').ok, true);
    eq(locationVerdict('EPHEMERAL', 'BROWSER_ONLY').ok, true);
  });

  test('잃으면 다시 만들어야 하는 것은 경고한다', () => {
    const v = locationVerdict('USER_ASSET', 'BROWSER_ONLY');
    eq(v.ok, false);
    assert(v.warning.includes('기기를 바꾸면 사라집니다'), v.warning);
  });

  test('저장 위치를 모르면 괜찮다고 하지 않는다', () => {
    const v = locationVerdict('PREFERENCE', 'UNKNOWN');
    eq(v.ok, false);
    assert(v.nextStep.includes('잃어도 모릅니다'), v.nextStep);
  });

  console.log('[저장 위치 — 전수 판정]');

  test('서버에 복사돼 있는 것을 못 읽는 것으로 몰지 않는다', () => {
    // **처음에 이걸 BROWSER_ONLY로 적었는데 틀렸다.** 005 마이그레이션에
    // 표가 있고, /api/strategies/sync에 pull·push·delete가 있고,
    // StrategyBuilderPage가 실제로 부른다. 서버는 읽을 수 있다.
    // 못 읽는 것으로 몰면 "옮겨야 한다"고 적게 되고, 이미 돼 있는 일을
    // 또 하면서 진짜 원인(실행기 없음)은 그대로 남는다.
    const v = locationVerdict('EXECUTION', 'SERVER_MIRROR');
    eq(v.ok, false);
    assert(v.warning.includes('실행기가 없습니다'), v.warning);
    assert(v.nextStep.includes('이미 있습니다'), v.nextStep);
    assert(!v.nextStep.includes('옮겨야'), v.nextStep);
  });

  test('미러링이라도 실행에 쓰이면 통과는 아니다', () => {
    // 복사가 조용히 실패하면 서버의 것은 옛날 것이다.
    const a = auditDataLocations();
    const strat = a.misplaced.find(x => x.id === 'user_strategies');
    assert(!!strat, '전략빌더 전략이 목록에 없다');
    eq(strat!.kind, 'EXECUTION');
    eq(strat!.location, 'SERVER_MIRROR');
    assert(a.blocksExecution > 0, String(a.blocksExecution));
  });

  test('편의 설정은 미러링이면 통과다', () => {
    eq(locationVerdict('PREFERENCE', 'SERVER_MIRROR').ok, true);
  });

  test('요약이 자동 실행을 막는 개수를 따로 적는다', () => {
    const a = auditDataLocations();
    eq(a.ok, false);
    assert(a.summary.includes('자동 실행을 막습니다'), a.summary);
    assert(a.summary.includes('서버가 읽을 수 없습니다'), a.summary);
  });

  test('서버에 있는 것은 목록에 안 뜬다', () => {
    const a = auditDataLocations();
    for (const id of ['autotrade_schedules', 'scheduled_exits', 'strategy_accounts']) {
      assert(!a.misplaced.some(x => x.id === id), `${id}가 잘못 잡혔다`);
    }
  });

  test('화면 설정은 목록에 안 뜬다', () => {
    const a = auditDataLocations();
    assert(!a.misplaced.some(x => x.id === 'ui_prefs'), '편의 설정이 잘못 잡혔다');
  });

  test('전부 서버면 통과라고 말한다', () => {
    const a = auditDataLocations([
      { id: 'a', label: 'A', kind: 'EXECUTION', location: 'SERVER', where: 'x' },
    ]);
    eq(a.ok, true);
    eq(a.blocksExecution, 0);
    assert(a.summary.includes('모두 서버에'), a.summary);
  });

  test('목록의 모든 항목이 어디 저장되는지 적혀 있다', () => {
    // 'localStorage'라고만 적으면 어느 파일인지 못 찾는다.
    for (const it of DATA_ITEMS) {
      assert(it.where.trim().length > 0, it.id);
      assert(it.label.trim().length > 0, it.id);
    }
  });

  // ── 그 브라우저 저장소가 깨졌을 때 ───────────────────────
  //
  // 위에서 확인한 경로의 끝이 `store.ts: window.localStorage` 다. 저장소는
  // **브라우저가 들고 있는 JSON** 이라 예전 스키마·반쯤 쓰인 값·다른 탭이
  // 덮어쓴 값이 들어올 수 있고, 쓰기는 용량이 차면 던진다. 아래 값은
  // 2026-12-09 에 `store.ts` 를 가짜 `localStorage` 로 **직접 돌려서** 잰
  // 것이다.

  const KEY = 'tg_user_strategies_v1';

  /** 가짜 `window.localStorage` 를 끼우고 돌린 뒤 **반드시 되돌린다** */
  function withStore<T>(
    rows: unknown,
    body: (api: any, ctl: { failWrite: boolean; read: () => any[] }) => T,
    startFailing = false,
  ): T {
    const g = globalThis as any;
    const had = 'window' in g;
    const prev = g.window;
    const cell: Record<string, string> = {};
    if (rows !== undefined) cell[KEY] = JSON.stringify(rows);
    const ctl = { failWrite: startFailing, read: () => JSON.parse(cell[KEY] ?? '[]') };
    g.window = {
      localStorage: {
        getItem: (k: string) => (k in cell ? cell[k] : null),
        setItem: (k: string, v: string) => {
          if (ctl.failWrite) throw new Error('QuotaExceededError');
          cell[k] = v;
        },
        removeItem: (k: string) => { delete cell[k]; },
      },
    };
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const api = require('../strategies/store');
      return body(api, ctl);
    } finally {
      if (had) g.window = prev; else delete g.window;
    }
  }

  const THREE = [
    { id: 'a', name: 'a', updatedAt: 1000, createdAt: 0, enabled: true },
    { id: 'b', name: 'b', updatedAt: 2000, createdAt: 0, enabled: true },
    { id: 'c', name: 'c', updatedAt: 3000, createdAt: 0, enabled: true },
  ];

  test('★ 전략 목록이 저장소의 깨진 줄 하나에 죽지 않는다', () => {
    // 고치기 전 실측: `null` 한 줄이면 `listStrategies()` 가
    //   TypeError: Cannot read properties of null (reading 'updatedAt')
    // 로 던졌다. `StrategyBuilderPage` 는 감싸지 않으므로 화면이 죽는다.
    const bad: string[] = [];
    for (const row of [null, 'x', 5, [], true, { name: '아이디 없음' }] as any[]) {
      withStore([...THREE, row], (api) => {
        let ids: string;
        try { ids = api.listStrategies().map((s: any) => s.id).join(','); }
        catch (e: any) { bad.push(`${JSON.stringify(row)}: 던졌다 (${e?.constructor?.name})`); return; }
        if (ids !== 'c,b,a') bad.push(`${JSON.stringify(row)}: 목록이 ${ids}`);
        const v = api.listStrategiesVerdict();
        if (v.dropped !== 1) bad.push(`${JSON.stringify(row)}: dropped=${v.dropped}`);
      });
    }
    eq(bad.join(' | '), '');
  });

  test('★ 대조군 — 멀쩡한 저장소는 그대로 최신순이고 뺀 줄 0이다', () => {
    withStore(THREE, (api) => {
      const v = api.listStrategiesVerdict();
      eq(v.strategies.map((s: any) => s.id).join(','), 'c,b,a');
      eq(v.dropped, 0);
      eq(v.undated, 0);
    });
    // 저장소가 아예 없거나 배열이 아니어도 던지지 않는다
    withStore(undefined, (api) => { eq(api.listStrategies().length, 0); });
    withStore({ not: 'an array' } as any, (api) => { eq(api.listStrategies().length, 0); });
  });

  test('★ 수정 시각을 못 읽은 전략은 최신순에 끼우지 않고 센다', () => {
    withStore([...THREE, { id: 'U', name: 'U', updatedAt: NaN, createdAt: 0 }], (api) => {
      const v = api.listStrategiesVerdict();
      eq(v.strategies.map((s: any) => s.id).join(','), 'c,b,a,U');
      eq(v.undated, 1);
      eq(v.dropped, 0);   // 모양은 전략이다 — 뺄 줄이 아니다
    });
  });

  test('★ 저장이 실패했는데 저장됐다고 답하지 않는다', () => {
    // 고치기 전 실측 (쓰기가 던지는 상태):
    //   saveStrategy(...)         -> 저장된 객체를 돌려줬다. 목록에는 없다
    //   toggleEnabled('a', false) -> {enabled:false} 를 돌려줬다.
    //                                저장소에는 enabled: true 가 그대로
    withStore(THREE, (api, ctl) => {
      eq(api.saveStrategy({ id: 'd', name: 'd', updatedAt: 1, createdAt: 1 }), null);
      eq(api.toggleEnabled('a', false), null);
      eq(api.deleteStrategy('a'), false);
      // 저장소는 손대지 않았다 — 거절이 곧 무변경이다
      ctl.failWrite = false;
      const after = api.listStrategies();
      eq(after.map((s: any) => s.id).join(','), 'c,b,a');
      eq(after.find((s: any) => s.id === 'a').enabled, true);
    }, true);
  });

  test('★ 대조군 — 쓰기가 되면 예전과 똑같이 저장한다', () => {
    withStore(THREE, (api) => {
      const saved = api.saveStrategy({ id: 'd', name: 'd', updatedAt: 1, createdAt: 1 });
      assert(saved != null, '저장이 null 이면 안 된다');
      eq(api.listStrategies().some((s: any) => s.id === 'd'), true);
      const off = api.toggleEnabled('a', false);
      assert(off != null && off.enabled === false, JSON.stringify(off));
      eq(api.listStrategies().find((s: any) => s.id === 'a').enabled, false);
      eq(api.deleteStrategy('a'), true);
      eq(api.listStrategies().some((s: any) => s.id === 'a'), false);
    });
  });

  test('★ 저장이 안 된 이유를 지어내지 않는다 — 시각 탓과 저장소 탓을 가른다', () => {
    // 앞 커밋에서 `saveStrategy` 의 null 이 두 가지를 뜻하게 됐다.
    // `pullStrategies` 는 그중 하나만 적고 있었다 — 서버 탓을 하던 쪽이다.
    const { downloadFailReason } = require('../strategies/sync');
    const bad: string[] = [];

    // ① 서버가 준 시각을 못 읽은 경우 → 시각을 말한다
    for (const v of [undefined, null, NaN, 'nope', {}, [], true] as any[]) {
      const why = downloadFailReason({ id: 'x', name: 'x', updatedAt: v, createdAt: 0 });
      if (!why.includes('수정 시각')) bad.push(`시각=${String(v)}: ${why}`);
      if (why.includes('저장 공간')) bad.push(`시각=${String(v)}: 저장소 탓을 했다`);
    }

    // ② 시각은 멀쩡한데 저장이 안 된 경우 → 저장소를 말한다. **서버 탓을 하지 않는다**
    for (const v of [1, 5000, Date.now()] as any[]) {
      const why = downloadFailReason({ id: 'x', name: 'x', updatedAt: v, createdAt: 0 });
      if (!why.includes('저장하지 못했습니다')) bad.push(`시각=${String(v)}: ${why}`);
      if (why.includes('서버')) bad.push(`시각=${String(v)}: **서버 탓을 했다** — ${why}`);
    }

    // 줄 자체가 전략이 아니면 시각도 못 읽은 것이다
    for (const row of [null, undefined, 'x', 5] as any[]) {
      const why = downloadFailReason(row);
      if (!why.includes('수정 시각')) bad.push(`row=${JSON.stringify(row)}: ${why}`);
    }

    eq(bad.join(' | '), '');
  });

  test('★ 실제로 store 가 null 을 주는 두 경로가 서로 다른 사유를 받는다', () => {
    // 문구만 보지 않고 **`store.saveStrategy` 를 실제로 돌려** 두 경로를 만든다.
    const { downloadFailReason } = require('../strategies/sync');
    const okRow = { id: 'z', name: 'z', updatedAt: 5000, createdAt: 0 };
    const badTime = { id: 'z', name: 'z', updatedAt: NaN, createdAt: 0 };

    // 쓰기 실패 경로: 시각은 멀쩡하다
    withStore([], (api) => {
      eq(api.saveStrategy(okRow, { keepUpdatedAt: true }), null);
      assert(downloadFailReason(okRow).includes('저장하지 못했습니다'),
        downloadFailReason(okRow));
    }, true);

    // 시각 경로: 쓰기는 멀쩡하다
    withStore([], (api) => {
      eq(api.saveStrategy(badTime, { keepUpdatedAt: true }), null);
      assert(downloadFailReason(badTime).includes('수정 시각'),
        downloadFailReason(badTime));
      // 대조군 — 둘 다 멀쩡하면 저장된다
      assert(api.saveStrategy(okRow, { keepUpdatedAt: true }) != null, '대조군이 저장되지 않았다');
    });
  });

  // ── 못 읽은 목록을 "빈 목록"으로 읽지 않는다 ──────────────
  //
  // 앞 커밋의 내 계약이 틀렸다: `getItem` 예외·파싱 실패·배열 아님을 모두
  // `{ strategies: [], dropped: 0 }` 으로 바꿔서 **"읽었는데 비었다"와
  // "못 읽었다"가 같은 값**이 됐고, 같은 커밋에서 더한
  // `guard.listReadFailed` 는 영원히 false 였다. 아래 값은 2026-12-10 에
  // `store.ts` 를 가짜 `localStorage` 로 직접 돌려서 잰 것이다.

  /** 읽기/쓰기를 각각 던지게 만들 수 있는 저장소 */
  function withBrokenStore<T>(
    raw: string | undefined,
    opts: { getThrows?: boolean; setThrows?: boolean },
    body: (api: any, cell: Record<string, string>) => T,
  ): T {
    const g = globalThis as any;
    const had = 'window' in g;
    const prev = g.window;
    const cell: Record<string, string> = {};
    if (raw !== undefined) cell[KEY] = raw;
    g.window = {
      localStorage: {
        getItem: (k: string) => {
          if (opts.getThrows) throw new Error('SecurityError');
          return k in cell ? cell[k] : null;
        },
        setItem: (k: string, v: string) => {
          if (opts.setThrows) throw new Error('QuotaExceededError');
          cell[k] = v;
        },
        removeItem: (k: string) => { delete cell[k]; },
      },
    };
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return body(require('../strategies/store'), cell);
    } finally {
      if (had) g.window = prev; else delete g.window;
    }
  }

  const TWO_ON = JSON.stringify([
    { id: 'a', name: 'a', updatedAt: 1000, createdAt: 0, enabled: true },
    { id: 'b', name: 'b', updatedAt: 2000, createdAt: 0, enabled: true },
  ]);

  test('★ 못 읽은 목록과 빈 목록을 구분한다', () => {
    const bad: string[] = [];

    // 못 읽은 세 가지
    withBrokenStore(TWO_ON, { getThrows: true }, (api) => {
      const v = api.listStrategiesVerdict();
      if (v.readOk !== false) bad.push('getItem 예외인데 readOk=' + v.readOk);
      if (!v.why) bad.push('getItem 예외인데 why 가 비었다');
    });
    withBrokenStore('[{"id":"a","updatedAt":1', {}, (api) => {
      const v = api.listStrategiesVerdict();
      if (v.readOk !== false) bad.push('잘린 JSON 인데 readOk=' + v.readOk);
    });
    withBrokenStore('{"not":"an array"}', {}, (api) => {
      const v = api.listStrategiesVerdict();
      if (v.readOk !== false) bad.push('배열이 아닌데 readOk=' + v.readOk);
    });

    // **읽었는데 비어 있는** 두 가지 — 이쪽은 readOk=true 여야 한다
    withBrokenStore(undefined, {}, (api) => {
      const v = api.listStrategiesVerdict();
      if (v.readOk !== true) bad.push('값이 없는 것은 읽은 것이다: readOk=' + v.readOk);
      if (v.strategies.length !== 0) bad.push('빈 목록이어야 한다');
    });
    withBrokenStore('[]', {}, (api) => {
      const v = api.listStrategiesVerdict();
      if (v.readOk !== true) bad.push('빈 배열은 읽은 것이다: readOk=' + v.readOk);
      if (v.why !== '') bad.push('읽었으면 why 는 비어야 한다: ' + v.why);
    });

    eq(bad.join(' | '), '');
  });

  test('★ 못 읽은 목록 위에 쓰지 않는다 — 덮어쓰기로 전략을 잃지 않는다', () => {
    // 고치기 전 실측: getItem 이 던진 뒤 saveStrategy(new) 를 부르면
    // `[]` 위에 새 한 줄을 써서 **기존 2행이 사라졌다.**
    const bad: string[] = [];

    withBrokenStore(TWO_ON, { getThrows: true }, (api, cell) => {
      eq(api.saveStrategy({ id: 'new', name: 'new', updatedAt: 5000, createdAt: 0 }), null);
      eq(api.toggleEnabled('a', false), null);
      eq(api.deleteStrategy('a'), false);
      eq(api.duplicateStrategy('a'), null);
      // 저장소는 손대지 않았다
      const kept = JSON.parse(cell[KEY]).map((x: any) => x.id).join(',');
      if (kept !== 'a,b') bad.push('저장소가 바뀌었다: [' + kept + ']');
    });

    // 파싱 실패에서도 같다
    withBrokenStore('[{"id":"a","updatedAt":1', {}, (api, cell) => {
      eq(api.saveStrategy({ id: 'new', name: 'new', updatedAt: 1, createdAt: 0 }), null);
      if (cell[KEY] !== '[{"id":"a","updatedAt":1') bad.push('깨진 값을 덮어썼다');
    });

    eq(bad.join(' | '), '');
  });

  test('★ 복제도 쓰기 실패를 성공으로 적지 않는다', () => {
    // 고치기 전: writeAll 의 false 를 무시하고 복제본을 돌려줬다.
    withBrokenStore(TWO_ON, { setThrows: true }, (api, cell) => {
      eq(api.duplicateStrategy('a'), null);
      eq(JSON.parse(cell[KEY]).length, 2);
    });
    // 대조군 — 쓰기가 되면 복제된다
    withBrokenStore(TWO_ON, {}, (api, cell) => {
      const c = api.duplicateStrategy('a');
      assert(c != null && c.id !== 'a', JSON.stringify(c));
      eq(JSON.parse(cell[KEY]).length, 3);
      eq(c.enabled, false);
    });
    // 없는 원본은 null
    withBrokenStore(TWO_ON, {}, (api) => { eq(api.duplicateStrategy('없음'), null); });
  });

  test('★ 대조군 — 읽히는 저장소에서는 네 함수가 예전처럼 동작한다', () => {
    withBrokenStore(TWO_ON, {}, (api, cell) => {
      assert(api.saveStrategy({ id: 'c', name: 'c', updatedAt: 1, createdAt: 1 }) != null, 'save');
      eq(JSON.parse(cell[KEY]).length, 3);
      const off = api.toggleEnabled('a', false);
      assert(off != null && off.enabled === false, JSON.stringify(off));
      eq(api.deleteStrategy('b'), true);
      eq(JSON.parse(cell[KEY]).map((x: any) => x.id).sort().join(','), 'a,c');
    });
  });
}
