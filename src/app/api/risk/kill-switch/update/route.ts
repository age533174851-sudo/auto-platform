// POST /api/risk/kill-switch/update
// { connectionId, enabled?, dailyLimitPct?, weeklyLimitPct?, monthlyLimitPct?, absLimitUsdt?, actionMode? }

import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, resolveUserId } from '@/lib/supabase/admin';
import { loadKillSwitch, saveKillSwitch } from '@/lib/risk/killSwitch';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'invalid_json' }, { status: 400 }); }
  const uid = await resolveUserId(req.headers.get('authorization'), req.headers.get('x-user-id'), req.headers.get('x-dev-token'));
  if (!uid) return NextResponse.json({ error: 'auth_required' }, { status: 401 });
  const sb = getSupabaseAdmin();
  if (!sb) return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });

  const { connectionId } = body;
  if (!connectionId) return NextResponse.json({ error: 'missing_connectionId' }, { status: 400 });

  const { data: conn } = await (sb.from('exchange_connections') as any)
    .select('id').eq('id', connectionId).eq('user_id', uid).single();
  if (!conn) return NextResponse.json({ error: 'connection_not_found' }, { status: 404 });

  const s = await loadKillSwitch(sb, uid, connectionId);
  if (s.noTable) return NextResponse.json({ error: 'table_missing', message: 'kill_switch_state 테이블이 없습니다. SQL 마이그레이션을 먼저 실행하세요.' }, { status: 503 });

  // ── 한도는 정본 하나로 읽는다 (`positionAmountOrNull`) ──
  //
  // 예전에는 `Math.max(0, Number(v))` 였다. `Number('abc')` 는 NaN 이고
  // `Math.max(0, NaN)` 도 NaN 이다. NaN 은 JSON 에서 null 이 되어 저장되고,
  // 다음에 읽을 때 `rowToState` 가 기본값으로 채운다 — 절대 손실 한도는
  // **0(꺼짐)**, 일일 한도는 사용자가 둔 값 대신 **5%** 가 된 채
  // `{ ok: true }` 로 답했다. `true`·`''`·`[3]`·`'0x10'` 도 1·0.1·3·16 으로
  // 저장됐다. 한 칸이라도 못 읽으면 **아무것도 저장하지 않는다.**
  // 하한(0.1% · 0)과 기본값은 그대로다.
  const LIMIT_KEYS = ['dailyLimitPct', 'weeklyLimitPct', 'monthlyLimitPct', 'absLimitUsdt'] as const;
  const limits: Partial<Record<(typeof LIMIT_KEYS)[number], number>> = {};
  for (const k of LIMIT_KEYS) {
    if (body[k] == null) continue;
    const v = positionAmountOrNull(body[k]);
    if (v == null) {
      return NextResponse.json({ error: 'limit_unreadable',
        message: `${k} 를 수로 읽지 못했습니다 — 저장하지 않았습니다 (기존 한도 유지)` }, { status: 400 });
    }
    limits[k] = v;
  }

  if (typeof body.enabled === 'boolean') s.enabled = body.enabled;
  if (limits.dailyLimitPct != null)   s.dailyLimitPct   = Math.max(0.1, limits.dailyLimitPct);
  if (limits.weeklyLimitPct != null)  s.weeklyLimitPct  = Math.max(0.1, limits.weeklyLimitPct);
  if (limits.monthlyLimitPct != null) s.monthlyLimitPct = Math.max(0.1, limits.monthlyLimitPct);
  if (limits.absLimitUsdt != null)    s.absLimitUsdt    = Math.max(0, limits.absLimitUsdt);
  if (typeof body.actionMode === 'string') s.actionMode = body.actionMode.toUpperCase().replace(/[^ABCD]/g, '') || 'BC';

  const ok = await saveKillSwitch(sb, uid, connectionId, s);
  if (!ok) return NextResponse.json({ error: 'save_failed' }, { status: 500 });
  return NextResponse.json({ ok: true, config: { enabled: s.enabled, dailyLimitPct: s.dailyLimitPct, weeklyLimitPct: s.weeklyLimitPct, monthlyLimitPct: s.monthlyLimitPct, absLimitUsdt: s.absLimitUsdt, actionMode: s.actionMode } });
}
