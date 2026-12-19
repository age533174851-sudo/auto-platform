// GET /api/system/status — 지금 무엇이 실제로 돌고 있는가
//
// 이 라우트는 **설정을 보여주지 않는다.** 마지막으로 실제로 일어난 일만
// 본다. 설정값만 보이면 사람은 그것이 돌고 있다고 믿는다 — 이 저장소에서
// 하루에만 여덟 개가 그 모양이었다.
//
// 판정은 여기 없다. statusReport.ts에 있고 테스트가 붙어 있다.
// 이 파일은 읽어 오기만 한다.
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/admin';
// 시각은 **KST 정본 하나**로 적는다. 배포 런타임의 기본 시간대는 UTC 라
// `toLocaleString('ko-KR')` 는 로케일만 한국이고 시계는 UTC 다 — 사용자는
// 그것을 한국 시각으로 읽는다. `dueDiagView.ts` 가 적어 둔 규칙 그대로
// `nextRun.fmtKst` 를 쓴다.
import { fmtKst } from '@/lib/autotrade/nextRun';
import {
  cronStatus, tableStatus, connectionStatus, overallSummary, autotradeStatus,
  type CronExpectation, type TableProbe, type StatusItem, type AutotradeProbe,
} from '@/lib/system/statusReport';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const HOUR = 3_600_000;

/**
 * 크론이 얼마나 자주 돌아야 하는가.
 *
 * Vercel 무료 플랜은 **하루 1회**만 허용한다. 그래서 실제 등록 주기보다
 * 넉넉하게 잡는다 — 실제로 하루 한 번 도는 것을 '문제'로 그리면 매일
 * 빨간불이 켜지고, 그러면 사람은 곧 이 화면을 안 본다.
 */
const CRONS: CronExpectation[] = [
  // **자동매매 진입이 여기 없어서**, 이 화면은 '자동매매가 도는가'에
  // 답하지 못했다. 정작 그게 가장 자주 묻는 질문이다.
  { job: 'daily-ladder',   label: '자동매매 진입', maxGapMs: 30 * HOUR },
  // **청산 감시는 이제 Fly Worker가 5분마다 부른다.**
  // 예전엔 GitHub Actions가 유일한 실행자라 하루치 여유를 뒀지만, 지금은
  // 2시간을 넘겼다면 워커가 죽었거나 라우트가 막힌 것이다 — 30시간으로
  // 두면 그 사실이 하루 넘게 초록불 뒤에 숨는다.
  { job: 'exit-monitor',   label: '청산 감시',     maxGapMs: 2 * HOUR },
  { job: 'scheduled-exit', label: '시간 예약 청산', maxGapMs: 30 * HOUR },
  { job: 'calendar-sync',  label: '일정 동기화',   maxGapMs: 30 * HOUR },
];

/** 있어야 하는 표 */
// ── 실제로 진입을 막는 표만 센다 ──
//
// 이 목록이 032에서 멈춰 있었다. 그동안 진입 경로에 표가 넷 더 생겼고,
// 그중 `strategy_cycles`가 없으면 원본 전략은 **503으로 매번 막힌다.**
// 그런데 상태판은 "8/8 정상"이라고 적었다 — 검사 목록에 없으니까.
//
// **화면이 정상이라고 말하려면 진입에 필요한 것을 전부 봐야 한다.**
// 표가 늘면 여기도 같이 늘려야 하고, 그걸 잊으면 이 고장이 그대로 돌아온다.
const TABLES: Array<{ name: string; label: string; migration: string; blocksEntry: boolean }> = [
  { name: 'sub_accounts',  label: '가상 서브계좌', migration: '024', blocksEntry: false },
  { name: 'safety_events', label: '안전장치 기록', migration: '026', blocksEntry: false },
  { name: 'cron_runs',     label: '크론 실행 기록', migration: '029', blocksEntry: false },
  { name: 'trader_signals', label: '방송자 신호',   migration: '030', blocksEntry: false },
  { name: 'autotrade_schedules', label: '자동매매 예약', migration: '031', blocksEntry: true },
  { name: 'scheduled_exits', label: '시간 예약 청산', migration: '032', blocksEntry: false },
  // 여기부터가 빠져 있던 것들이다.
  { name: 'mock_sessions', label: '모의 세션(서버 보관)', migration: '046', blocksEntry: false },
  { name: 'account_equity_snapshots', label: '자산 스냅샷', migration: '048', blocksEntry: false },
  // **없으면 원본 전략이 매번 503이다.** 가상 원장을 못 읽으면 주문 크기를
  // 정할 수 없고, 거래소 잔고로 대신 계산하지 않는다.
  { name: 'strategy_cycles', label: '전략 회차 원장', migration: '051', blocksEntry: true },
  { name: 'smoke_tests', label: '스모크 테스트', migration: '052', blocksEntry: false },
  { name: 'smoke_runs', label: '반복 스모크', migration: '053', blocksEntry: false },
  // 마이그레이션 번호가 아니라 워커가 만든다. 없으면 화면이 워커가
  // 살아 있는지 판단할 수 없다.
  { name: 'worker_heartbeat', label: '워커 심장박동', migration: '워커', blocksEntry: false },
];

export async function GET(req: NextRequest) {
  const uid = await resolveUserId(
    req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ ok: false, error: 'auth_required' }, { status: 401 });
  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ ok: false, error: 'supabase_not_configured' }, { status: 503 });

  const now = Date.now();
  const items: StatusItem[] = [];

  // ── 크론 ──
  const { readCronRuns } = await import('@/lib/system/cronLog');
  const runs = await readCronRuns(sb, now - 7 * 24 * HOUR);
  items.push(...cronStatus(runs as any, CRONS, now));

  // ── 표(마이그레이션) ──
  //
  // 한 줄만 세어 본다. 실제로 못 읽으면 exists를 **null로 둔다** —
  // 없는 것과 못 읽은 것은 대응이 다르다.
  const probes: TableProbe[] = [];
  for (const t of TABLES) {
    let exists: boolean | null = null;
    try {
      const { error } = await (sb as any).from(t.name).select('*', { count: 'exact', head: true }).limit(1);
      if (!error) exists = true;
      else if (/does not exist|schema cache|relation/i.test(String(error.message))) exists = false;
      // 그 외 오류(권한 등)는 null로 남는다 — 없다고 단정하지 않는다.
    } catch { /* null */ }
    probes.push({ ...t, exists });
  }
  items.push(...tableStatus(probes));

  // ── 진입을 막는 표가 빠졌는가 ──
  //
  // 표 목록이 전부 초록이어도 "그래서 진입이 되나?"에는 답이 안 된다.
  // **진입을 막는 표 하나가 없으면 나머지가 다 있어도 주문은 안 나간다** —
  // 실제로 `strategy_cycles`가 없으면 원본 전략은 매번 503이었는데,
  // 그 표가 검사 목록에 없어서 상태판은 정상이라고 적었다.
  {
    const blockers = probes.filter(p => (p as any).blocksEntry);
    const absent = blockers.filter(p => p.exists === false);
    const unknown = blockers.filter(p => p.exists == null);
    items.push({
      key: 'entry_tables',
      label: '진입에 필요한 표',
      // **확인하지 못한 것은 통과가 아니다.**
      state: absent.length > 0 ? 'bad' : unknown.length > 0 ? 'warn' : 'good',
      detail: absent.length > 0
        ? `${absent.map(a => `${a.label}(마이그레이션 ${a.migration})`).join(' · ')}이(가) 없습니다 — `
          + '이 표가 없으면 다른 항목이 전부 정상이어도 주문이 나가지 않습니다'
        : unknown.length > 0
          ? `${unknown.map(u => u.label).join(' · ')}을(를) 확인하지 못했습니다 — 정상이라고 적지 않습니다`
          : `진입에 필요한 표 ${blockers.length}개가 모두 있습니다`,
    } as any);
  }

  // ── 자동매매가 지금 돌 수 있는가 ──
  //
  // 위 항목들이 각각 초록불이어도 "그래서 도는 거야?"에는 답이 안 된다.
  // 넷 중 하나만 빠져도 아무 일도 안 일어나는데, 화면에는 초록 셋과
  // 회색 하나가 보일 뿐이다. 한 줄로 합쳐서 답한다.
  {
    const tableExists = probes.find(x => x.name === 'autotrade_schedules')?.exists ?? null;
    let enabledRows: number | null = null;
    let rowsMissingConnection: number | null = null;
    if (tableExists) {
      try {
        const { data, error } = await (sb as any)
          .from('autotrade_schedules')
          .select('connection_id')
          .eq('user_id', uid).eq('enabled', true);
        if (!error && Array.isArray(data)) {
          enabledRows = data.length;
          rowsMissingConnection = data.filter((r: any) => !r?.connection_id).length;
        }
        // 오류면 null로 남는다 — 0으로 채우면 '켜진 줄 없음'이 되고,
        // 그건 조회 실패와 완전히 다른 사실이다.
      } catch { /* null */ }
    }

    const ladder = (runs as any[])
      .filter(r => r?.job === 'daily-ladder')
      .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime())[0];

    const probe: AutotradeProbe = {
      tableExists, enabledRows, rowsMissingConnection,
      // **서버에 값이 있는지만 본다.** 값 자체는 응답에 절대 싣지 않는다.
      adminSecretSet: !!process.env.ADMIN_SECRET,
      cronSecretSet: !!process.env.CRON_SECRET,
      lastRunMs: ladder?.started_at ? new Date(ladder.started_at).getTime() : null,
      lastResult: ladder?.status ?? null,
    };
    items.push(autotradeStatus(probe, now));
  }

  // ── 마이그레이션 ──
  //
  // 표 하나하나를 세는 위 항목과 다르다. 여기는 **코드가 요구하는 파일
  // 목록과 DB의 적용 기록을 맞춰 본다.** 표가 있어도 마지막 마이그레이션이
  // 안 돌았으면 칸이 빠져 있을 수 있고, 그러면 쓰기가 조용히 실패한다.
  //
  // 적용은 migrate 워크플로가 자동으로 한다. 여기서는 **시스템이 무엇을
  // 했는지**만 적는다 — "SQL 편집기를 여세요"라고 쓰지 않는다.
  {
    const { migrationStatusOf } = await import('@/lib/system/migrationStatus');
    const { MIGRATION_MANIFEST, REQUIRED_MIGRATIONS } = await import('@/lib/system/migrationManifest');
    let rows: any[] | null = null;
    try {
      const { data, error } = await (sb as any)
        .from('schema_migrations')
        .select('filename, checksum, status, verified, applied_at');
      if (!error && Array.isArray(data)) rows = data;
      else if (error && /does not exist|schema cache|relation/i.test(String(error.message))) rows = [];
      // 그 밖의 오류는 null로 남는다 — **못 읽은 것을 '없음'으로 적지 않는다**
    } catch { /* null */ }

    const checksums: Record<string, string> = {};
    for (const m of MIGRATION_MANIFEST) checksums[m.name] = m.checksum;
    const ms = migrationStatusOf({ required: REQUIRED_MIGRATIONS, rows, checksums });
    items.push({
      id: 'migrations', label: '데이터베이스 마이그레이션',
      health: ms.health,
      detail: ms.detail,
      // 사람이 할 일은 자동으로 못 한 것이 있을 때만 나온다.
      action: ms.blockedReason,
    });
  }

  // ── 연결 ──
  let count: number | null = null;
  let lastOkMs: number | null = null;
  let untested = 0;
  try {
    const { data, error } = await (sb as any)
      .from('exchange_connections')
      .select('id, last_tested_at, test_status')
      .eq('user_id', uid);
    if (error) throw new Error(error.message);
    const rows = Array.isArray(data) ? data : [];
    count = rows.length;
    for (const r of rows) {
      const t = Date.parse(String(r?.last_tested_at ?? ''));
      if (!Number.isFinite(t)) { untested += 1; continue; }
      if (r?.test_status === 'ok' && (lastOkMs == null || t > lastOkMs)) lastOkMs = t;
    }
  } catch { /* count는 null로 남는다 → 확인 불가 */ }
  items.push(connectionStatus({ count, lastOkMs, untested }, now));

  // ── 안전장치가 한 번이라도 발동한 적 있는가 ──
  //
  // 발동한 적 없는 안전장치는 작동한다고 말할 수 없다. 다만 이것은
  // '문제'가 아니다 — 걸릴 일이 없었을 수도 있다. 사실만 적는다.
  try {
    const { data, error } = await (sb as any)
      .from('safety_events').select('occurred_at')
      .eq('user_id', uid).order('occurred_at', { ascending: false }).limit(1);
    if (error) throw new Error(error.message);
    const t = Date.parse(String(data?.[0]?.occurred_at ?? ''));
    items.push({
      id: 'safety', label: '안전장치 발동 이력',
      health: Number.isFinite(t) ? 'ok' : 'warn',
      detail: Number.isFinite(t)
        ? `마지막 발동 ${fmtKst(t)}`
        : '한 번도 발동한 적이 없습니다 — 걸릴 일이 없었을 수도 있고, 안 도는 것일 수도 있습니다',
      action: Number.isFinite(t) ? null : '소액 실거래로 한 번 발동시켜 보는 것이 유일한 확인 방법입니다',
    });
  } catch {
    items.push({
      id: 'safety', label: '안전장치 발동 이력', health: 'unknown',
      detail: '이력을 읽지 못했습니다 — 발동 안 했다는 뜻이 아닙니다', action: null,
    });
  }

  const overall = overallSummary(items);
  return NextResponse.json({
    ok: true, overall, items, checkedAt: now,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
