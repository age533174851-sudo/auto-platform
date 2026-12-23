// src/test/integration/reconcileCronAuthIntegration.test.ts
//
// Issue #509: reconcile cron must never authenticate via URL query parameters.
// Actual GET handler + FakeSupabase/FakeVenue; no real DB, credentials, or orders.
import { test, eq, assert } from '../harness';
import { FakeVenue } from './venueHarness';

const SECRET = 'fake-reconcile-secret-for-tests-only';

type AuthCase = {
  label: string;
  configured: boolean;
  authorization?: string | null;
  adminHeader?: string | null;
  querySecret?: string | null;
  expectedStatus: number;
  expectedDb: boolean;
  /** 장부가 돌려줄 미확정 줄 (기본: 없음) */
  rows?: any[];
  /** graceSec 쿼리 원문. undefined면 붙이지 않는다 */
  graceSec?: string;
};

export async function runReconcileCronAuthIntegrationTests(): Promise<void> {
  console.log('[통합 — reconcile 크론 URL 시크릿 인증 거부 (#509)]');

  const adminPath = require.resolve('../../lib/supabase/admin');
  const routePath = require.resolve('../../app/api/cron/reconcile/route');

  async function hit(c: AuthCase) {
    const oldCron = process.env.CRON_SECRET;
    const oldAdmin = process.env.ADMIN_SECRET;
    const oldAdminModule = require.cache[adminPath];
    const oldRouteModule = require.cache[routePath];
    const venue = new FakeVenue();
    const restoreVenue = venue.install();
    let adminCalls = 0;
    let dbCalls = 0;
    const fakeDb = {
      from(_table: string) {
        dbCalls++;
        return {
          select(_columns: string) { return this; },
          in(_column: string, _statuses: string[]) { return this; },
          order(_column: string, _opts: any) { return this; },
          limit(_count: number) { return Promise.resolve({ data: c.rows ?? [], error: null }); },
        };
      },
    };

    if (c.configured) process.env.CRON_SECRET = SECRET;
    else delete process.env.CRON_SECRET;
    delete process.env.ADMIN_SECRET;
    require.cache[adminPath] = {
      id: adminPath, filename: adminPath, loaded: true,
      exports: { getSupabaseAdmin: () => { adminCalls++; return fakeDb; } },
    } as any;
    delete require.cache[routePath];

    const url = new URL('https://example.test/api/cron/reconcile');
    url.searchParams.set('dry', '1');
    if (c.querySecret != null) url.searchParams.set('secret', c.querySecret);
    if (c.graceSec !== undefined) url.searchParams.set('graceSec', c.graceSec);
    const request: any = {
      nextUrl: url,
      url: url.toString(),
      headers: {
        get(name: string) {
          if (name.toLowerCase() === 'authorization') return c.authorization ?? null;
          if (name.toLowerCase() === 'x-admin-secret') return c.adminHeader ?? null;
          return null;
        },
      },
    };

    try {
      const { GET } = require(routePath);
      const response = await GET(request);
      return {
        status: response.status,
        body: await response.json(),
        adminCalls,
        dbCalls,
        venueCalls: venue.calls.length,
      };
    } finally {
      delete require.cache[routePath];
      if (oldRouteModule) require.cache[routePath] = oldRouteModule;
      if (oldAdminModule) require.cache[adminPath] = oldAdminModule;
      else delete require.cache[adminPath];
      if (oldCron === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = oldCron;
      if (oldAdmin === undefined) delete process.env.ADMIN_SECRET;
      else process.env.ADMIN_SECRET = oldAdmin;
      restoreVenue();
    }
  }

  const cases: AuthCase[] = [
    { label: 'valid query secret alone must be 401', configured: true,
      querySecret: SECRET, expectedStatus: 401, expectedDb: false },
    { label: 'blank authorization + valid query secret must be 401', configured: true,
      authorization: '', querySecret: SECRET, expectedStatus: 401, expectedDb: false },
    { label: 'invalid bearer cannot be rescued by valid query secret', configured: true,
      authorization: 'Bearer invalid', querySecret: SECRET, expectedStatus: 401, expectedDb: false },
    { label: 'valid bearer still authenticates', configured: true,
      authorization: 'Bearer ' + SECRET, expectedStatus: 200, expectedDb: true },
    { label: 'valid x-admin-secret still authenticates', configured: true,
      adminHeader: SECRET, expectedStatus: 200, expectedDb: true },
    { label: 'valid bearer with invalid query still authenticates', configured: true,
      authorization: 'Bearer ' + SECRET, querySecret: 'invalid',
      expectedStatus: 200, expectedDb: true },
    { label: 'missing both configured secrets fails closed', configured: false,
      authorization: 'Bearer ' + SECRET, querySecret: SECRET,
      expectedStatus: 503, expectedDb: false },
  ];

  // Sequential: each scenario temporarily replaces the same module cache and fetch.
  for (const c of cases) {
    const got = await hit(c);
    test('#509 ' + c.label, () => {
      eq(got.status, c.expectedStatus, 'unexpected reconcile cron auth verdict');
      eq(got.adminCalls, c.expectedDb ? 1 : 0,
        'unauthenticated request reached Supabase admin boundary');
      eq(got.dbCalls, c.expectedDb ? 1 : 0,
        'unauthenticated request queried DB');
      eq(got.venueCalls, 0, 'auth test must not contact an exchange');
      assert(!JSON.stringify(got.body).includes(SECRET), 'secret leaked in response');
      if (!c.expectedDb) {
        eq(got.body.error, c.expectedStatus === 503 ? 'not_configured' : 'unauthorized');
      } else {
        eq(got.body.ok, true, 'valid header must still reach empty-result success');
        eq(got.body.targets, 0);
      }
    });
  }

  // ── #456: graceSec를 안 주면 90초가 아니라 0초였다 ──
  //
  //   `Number(searchParams.get('graceSec'))`는 파라미터가 없을 때
  //   `Number(null) === 0`이다. 그래서 **기본 호출**이 유예 0초로 돌았고,
  //   5초 전에 나간 UNKNOWN 주문까지 방문 대상이 됐다 — 진행 중인 요청을
  //   앞질러 "거래소에 없음"으로 확정할 수 있는 자리다.
  //   dry=1이라 실제 대조·거래소 호출은 없다. 계획(targets)만 본다.
  console.log('[통합 — reconcile 크론 기본 유예 90초 (#456)]');
  const AUTH = 'Bearer ' + SECRET;
  const rowAged = (ageMs: number) => [{
    id: 'o1', user_id: 'u1', connection_id: 'c1', status: 'UNKNOWN',
    created_at: new Date(Date.now() - ageMs).toISOString(), symbol: 'BTCUSDT',
  }];
  type GraceCase = { label: string; ageMs: number; graceSec?: string; targets: number };
  const graceCases: GraceCase[] = [
    { label: 'graceSec 없음 + 5초 전 UNKNOWN → 대상 아님 (기본 90초)', ageMs: 5_000, targets: 0 },
    { label: 'graceSec 없음 + 60초 전 UNKNOWN → 대상 아님', ageMs: 60_000, targets: 0 },
    { label: 'graceSec 없음 + 120초 전 UNKNOWN → 대상', ageMs: 120_000, targets: 1 },
    { label: 'graceSec= (빈 값) → 기본 90초', ageMs: 5_000, graceSec: '', targets: 0 },
    { label: 'graceSec=abc → 기본 90초', ageMs: 5_000, graceSec: 'abc', targets: 0 },
    { label: 'graceSec=-1 → 기본 90초', ageMs: 5_000, graceSec: '-1', targets: 0 },
    { label: '명시적 graceSec=0 → 즉시 대상', ageMs: 5_000, graceSec: '0', targets: 1 },
    { label: 'graceSec=3 → 5초 전 주문은 대상', ageMs: 5_000, graceSec: '3', targets: 1 },
  ];
  for (const g of graceCases) {
    const got = await hit({
      label: g.label, configured: true, authorization: AUTH,
      expectedStatus: 200, expectedDb: true, rows: rowAged(g.ageMs), graceSec: g.graceSec,
    });
    test('#456 ' + g.label, () => {
      eq(got.status, 200, 'dry-run must succeed');
      eq(got.body.ok, true);
      eq(got.body.targets, g.targets, 'reconcile grace window misread');
      eq(got.venueCalls, 0, 'dry-run must not contact an exchange');
    });
  }
}
