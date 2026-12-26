// /api/auth/session-log
// GET    — 현재 사용자의 세션 기록 목록 (Authorization: Bearer)
// POST   — 새 세션 기록 또는 기존 갱신 (로그인/세션 확인 시 호출)
// DELETE ?id=xxx — 세션 종료 (revoked=true)
//
// 안전:
// - 모든 요청 JWT 검증 → 본인 row만 조작 가능 (RLS + service_role)
// - 세션 토큰은 클라이언트가 만들어 보냄 (UUID), 서버는 user_id로 격리

import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { existingSessionVerdict, currentSessionNote, revokeOthersVerdict } from '@/lib/auth/sessionLogVerdict';
import { parseUserAgent } from '@/lib/auth/parseUA';
import { resolveGeoIP } from '@/lib/auth/geoip';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// JWT에서 user 추출하는 헬퍼
async function resolveUser(req: NextRequest) {
  const auth = req.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) return { user: null, sb: null, error: 'no_token' };
  const sb = getSupabaseAdmin();
  if (!sb) return { user: null, sb: null, error: 'supabase_not_configured' };
  const { data, error } = await sb.auth.getUser(auth.slice(7));
  if (error || !data?.user) return { user: null, sb: null, error: 'invalid_token' };
  return { user: data.user, sb, error: null };
}

function getClientIP(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for') || '';
  if (fwd) return fwd.split(',')[0].trim();
  return req.headers.get('x-real-ip') || '';
}

// ─── GET ─────────────────────────────────────────────────────────────────
export async function GET(req: NextRequest) {
  const { user, sb, error } = await resolveUser(req);
  if (!user || !sb) return NextResponse.json({ sessions: [], error }, { status: 401 });

  const { data, error: queryErr } = await (sb.from('user_login_sessions') as any)
    .select('id, device_name, device_type, browser, os, ip_address, country, city, is_current, revoked, last_seen_at, created_at, session_token')
    .eq('user_id', user.id)
    .eq('revoked', false)
    .order('last_seen_at', { ascending: false })
    .limit(20);

  if (queryErr) return NextResponse.json({ sessions: [], error: queryErr.message }, { status: 500 });

  // ── 토큰의 **일부도** 내보내지 않는다 ──
  //
  //   예전에는 `session_token.slice(0, 8) + '…'`이었다. 이 토큰은
  //   세션 행을 찾는 열쇠(`.eq('session_token', token)`)이므로 일부라도
  //   흘리면 대조·식별에 쓸 수 있다. 화면이 세션을 지목하는 데는 `id`가
  //   있고, "이 기기인가"는 `is_current`가 답한다 — 토큰 자체를 보낼
  //   이유가 없다. 구별이 필요하면 지문으로 한다.
  const { fingerprintOf } = await import('@/lib/system/fingerprint');
  const sessions = (data || []).map((s: any) => {
    const { session_token, ...rest } = s;
    return { ...rest, session_fingerprint: fingerprintOf(session_token) };
  });

  return NextResponse.json({ sessions }, { headers: { 'Cache-Control': 'no-store' } });
}

// ─── POST ────────────────────────────────────────────────────────────────
// body: { sessionToken: string }   (클라이언트가 생성한 UUID)
// UA / IP는 서버가 헤더에서 추출
export async function POST(req: NextRequest) {
  const { user, sb, error } = await resolveUser(req);
  if (!user || !sb) return NextResponse.json({ error }, { status: 401 });

  let body: { sessionToken?: string };
  try { body = await req.json(); } catch { body = {}; }
  const token = (body.sessionToken || '').trim().slice(0, 100);
  if (!token) return NextResponse.json({ error: 'missing_token' }, { status: 400 });

  const ua = req.headers.get('user-agent') || '';
  const parsed = parseUserAgent(ua);
  const ip = getClientIP(req);
  // GeoIP 조회 (Vercel 헤더 우선, 없으면 ipwho.is)
  const geo = await resolveGeoIP(req, ip);

  // 같은 (user_id, session_token)이 있으면 last_seen_at 갱신만, 없으면 insert
  //
  // **못 읽은 것을 "없음"으로 읽지 않는다.** 이 표에는 `(user_id, token)`
  // 유일 제약이 없어서(003_login_sessions.sql) 조회 실패를 "없음"으로 읽고
  // insert하면 **중복 행이 조용히 생긴다.** 판정은 sessionLogVerdict 한 곳이다.
  const existRes = await (sb.from('user_login_sessions') as any)
    .select('id')
    .eq('user_id', user.id)
    .eq('session_token', token)
    .maybeSingle();
  const existing = existRes?.data as { id?: string } | null;
  const verdict = existingSessionVerdict({ row: existing, failed: !!existRes?.error });
  if (verdict === 'UNREADABLE') {
    return NextResponse.json({
      error: 'session_read_failed',
      message: '세션 기록을 확인하지 못했습니다 — 중복 기록을 만들지 않기 위해 멈췄습니다',
    }, { status: 503 });
  }

  const now = new Date().toISOString();

  if (verdict === 'UPDATE' && existing?.id) {
    // 기존 세션 갱신 — country/city는 변경되면 덮어쓰기
    const updateFields: any = {
      last_seen_at: now,
      is_current:   true,
      ip_address:   ip || null,
    };
    if (geo.country) updateFields.country = geo.country;
    if (geo.city)    updateFields.city    = geo.city;
    const { error: updErr } = await (sb.from('user_login_sessions') as any)
      .update(updateFields)
      .eq('id', existing.id);
    if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });
    // 같은 user의 다른 세션은 is_current=false로
    //
    // 실패해도 이 세션 갱신은 이미 됐다. 그래도 **조용히 넘기지 않는다** —
    // 안 걸리면 「현재 세션」이 여러 개로 보인다.
    const { error: othErr } = await (sb.from('user_login_sessions') as any)
      .update({ is_current: false })
      .eq('user_id', user.id)
      .neq('id', existing.id);
    return NextResponse.json({
      ok: true, id: existing.id, updated: true,
      othersMarked: !othErr,
      ...(othErr ? { othersError: String(othErr.message || othErr) } : {}),
    });
  }

  // 신규 세션
  const insertRow: Record<string, unknown> = {
    user_id:       user.id,
    email:         user.email || `${user.id}@unknown.local`,
    session_token: token,
    device_name:   parsed.deviceName,
    device_type:   parsed.deviceType,
    browser:       parsed.browser,
    os:            parsed.os,
    ip_address:    ip || null,
    country:       geo.country,
    city:          geo.city,
    user_agent:    ua.slice(0, 500),
    is_current:    true,
    revoked:       false,
    last_seen_at:  now,
  };

  const { data: inserted, error: insErr } = await (sb.from('user_login_sessions') as any)
    .insert(insertRow)
    .select('id')
    .single();

  if (insErr) return NextResponse.json({ error: insErr.message }, { status: 500 });

  // 같은 user의 다른 세션은 is_current=false로 (위와 같은 이유로 결과를 본다)
  const { error: othErr2 } = await (sb.from('user_login_sessions') as any)
    .update({ is_current: false })
    .eq('user_id', user.id)
    .neq('id', inserted.id);

  return NextResponse.json({
    ok: true, id: inserted.id, created: true,
    othersMarked: !othErr2,
    ...(othErr2 ? { othersError: String(othErr2.message || othErr2) } : {}),
  });
}

// ─── DELETE ─────────────────────────────────────────────────────────────
// ?id=xxx          → 특정 세션 revoked=true (DB 레벨)
// ?all_others=1    → 호출 토큰 외 모든 세션 실제 무효화 (Supabase Auth API)
//
// 정직: Supabase Auth API는 특정 refresh_token 하나만 무효화 못 함.
// scope='others'로 호출 토큰 외 전부 무효화만 가능.
// 따라서 "이 기기 외 모두 로그아웃"은 진짜 무효화, 개별 세션 종료는 DB 표시만.
export async function DELETE(req: NextRequest) {
  const { user, sb, error } = await resolveUser(req);
  if (!user || !sb) return NextResponse.json({ error }, { status: 401 });

  const id = req.nextUrl.searchParams.get('id');
  const allOthers = req.nextUrl.searchParams.get('all_others') === '1';

  // ── 모든 다른 세션 실제 무효화 ────────────────────────
  if (allOthers) {
    const auth = req.headers.get('authorization');
    const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) return NextResponse.json({ error: 'missing_token' }, { status: 400 });

    // Supabase Auth API: 호출 토큰 제외 모든 세션 종료
    // signOut(jwt, 'others') — 다른 모든 디바이스의 refresh_token 폐기
    //
    // **반환값을 본다.** supabase-js는 거절을 던지지 않고 `{ error }`로
    // 돌려준다. 예전에는 그것을 버리고 DB에 revoked를 적어 `ok:true`를
    // 답했다 — 살아 있는 세션이 "끊겼다"며 목록에서 사라졌다.
    // 판정은 sessionLogVerdict 한 곳이다.
    const adm: any = (sb as any).auth?.admin;
    const available = typeof adm?.signOut === 'function';
    let threw = false;
    let result: unknown = undefined;
    if (available) {
      try { result = await adm.signOut(token, 'others'); }
      catch { threw = true; }
    }
    const revoke = revokeOthersVerdict({ available, threw, result });
    if (!revoke.revoked) {
      // **DB에도 적지 않는다.** 적으면 아직 살아 있는 세션이 목록에서 사라진다.
      return NextResponse.json({
        ok: false, error: 'revoke_failed', message: revoke.reason,
      }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }

    // 폐기가 확인된 뒤에만 DB에 revoked 표시 (is_current인 것만 남기고 나머지)
    const { error: updErr } = await (sb.from('user_login_sessions') as any)
      .update({ revoked: true, is_current: false })
      .eq('user_id', user.id)
      .eq('is_current', false);   // 현재 세션은 유지
    if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });

    return NextResponse.json({ ok: true, all_others: true });
  }

  // ── 단일 세션 종료 (DB 마킹만) ────────────────────────
  if (!id) return NextResponse.json({ error: 'missing_id' }, { status: 400 });

  // 현재 세션인지 확인 — 현재 세션 종료는 별도 안내
  //
  // **못 읽은 것을 "현재 아님"으로 단정하지 않는다.** 단정하면 자기 현재
  // 세션을 끊은 사용자가 「다른 기기는 자동으로 로그아웃됩니다」를 받고
  // 로그아웃을 안 한다. 판정과 안내는 sessionLogVerdict 한 곳이다.
  const targetRes = await (sb.from('user_login_sessions') as any)
    .select('is_current')
    .eq('id', id)
    .eq('user_id', user.id)
    .maybeSingle();

  const verdictNote = currentSessionNote({
    row: targetRes?.data as { is_current?: boolean } | null,
    failed: !!targetRes?.error,
  });

  const { error: updErr } = await (sb.from('user_login_sessions') as any)
    .update({ revoked: true, is_current: false })
    .eq('id', id)
    .eq('user_id', user.id);   // 본인 것만

  if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });

  return NextResponse.json({
    ok: true,
    is_current: verdictNote.isCurrent,
    note: verdictNote.note,
  });
}
