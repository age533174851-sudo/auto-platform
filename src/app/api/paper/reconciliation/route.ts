// GET /api/paper/reconciliation — default PAPER ledger observations; never repairs or orders.
import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/admin';
import { resolvePaperScope, paperScopeFailed } from '@/lib/engine/paperScope';
import { readPaperLedgerComparison } from '@/lib/portfolio/paperLedgerRead';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'no-store' };

export async function GET(req: NextRequest) {
  try {
    const userId = await resolveUserId(req.headers.get('authorization'),
      req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
    if (!userId) return NextResponse.json({ ok: false, error: 'auth_required' }, { status: 401, headers });
    // Do not silently compare the default account when a different ledger was requested.
    if (req.nextUrl.searchParams.has('challengeId') || req.nextUrl.searchParams.has('paperAccountId')) {
      return NextResponse.json({ ok: false, error: 'default_account_only' }, { status: 400, headers });
    }
    const sb = getSupabaseAdmin();
    const scope = await resolvePaperScope(sb, userId);
    if (paperScopeFailed(scope)) {
      return NextResponse.json({ ok: false, status: 'UNKNOWN', reason: scope.code, comparison: null },
        { status: scope.code === 'NO_ACCOUNT' ? 404 : 503, headers });
    }
    const result = await readPaperLedgerComparison(sb, userId, scope.accountId);
    // ok refers only to readable evidence; DIFFERENCE_OBSERVED is not a healthy ledger verdict.
    return NextResponse.json(result, { status: result.ok ? 200 : 503, headers });
  } catch {
    return NextResponse.json({ ok: false, status: 'UNKNOWN', reason: 'LEDGER_READ_FAILED', comparison: null },
      { status: 503, headers });
  }
}
