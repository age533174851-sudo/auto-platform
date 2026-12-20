// src/lib/ui/adminAuditLogs.ts
//
// 관리자 화면이 `/api/admin?action=audit_logs` 응답을 읽는 **정본 하나**.
//
// 예전에는 두 화면(`/admin` · 앱 안의 관리자 탭)이 응답 상태를 보지 않고
// `d.logs ?? []` · `d.logs || []` 로 읽었다. 조회가 실패하면 `logs` 칸이
// 없으므로 빈 목록이 되고, 화면은 「로그 없음」 · 「최근 0건」을 그렸다.
// **감사 로그의 0건은 「아무 일도 없었다」로 읽힌다** — 확인하지 못한 것은
// 통과가 아니다 (`CLAUDE.md`).
//
// 실패면 목록을 주지 않고 이유만 준다. 화면은 그 이유를 그린다.

export type AuditLogsRead =
  | { ok: true; logs: any[] }
  | { ok: false; reason: string };

/**
 * @param httpOk `Response.ok` — 상태가 실패면 몸통에 무엇이 있든 실패다
 * @param body   응답 JSON (못 읽었으면 null)
 */
export function readAuditLogsResponse(httpOk: boolean, body: unknown): AuditLogsRead {
  const b = (body && typeof body === 'object') ? body as Record<string, unknown> : null;
  if (httpOk && b && b.ok !== false && Array.isArray(b.logs)) return { ok: true, logs: b.logs };
  const said = b && typeof b.message === 'string' && b.message.trim()
    ? b.message
    : b && typeof b.error === 'string' && b.error.trim() ? b.error : '';
  return {
    ok: false,
    reason: `감사 로그를 읽지 못했습니다${said ? ` (${said.slice(0, 160)})` : ''}`
          + ' — 기록이 없다는 뜻이 아닙니다',
  };
}

/**
 * 못 읽었는가. 이 저장소는 `strictNullChecks` 없이 컴파일되어 `v.ok` 만으로는
 * 갈래가 좁혀지지 않는다 — 다른 정본들(`holdingScopeFailed` 등)과 같은 모양.
 */
export function auditLogsFailed(v: AuditLogsRead): v is { ok: false; reason: string } {
  return v.ok === false;
}
