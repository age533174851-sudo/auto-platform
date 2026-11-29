import { requireAdmin } from '@/lib/auth/isAdmin';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import { BODY_MAX, redactedOverflow, redactedOverflowMessage, TICKET_REPORT_COLUMNS } from './ticket';
import { redact, redactionNotice } from './redact';

export const staffJson = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store' },
});
// PostgreSQL uuid output is canonical lowercase. Normalize accepted UUIDs once
// so a retried public request compares equal to its committed row.
export const feedbackId = (id: unknown): string | null => typeof id === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : null;

export async function feedbackStaffContext(auth: string | null) {
  const guard = await requireAdmin(auth);
  if (guard instanceof Response) return guard;
  // Feedback 106 is deployed but absent from the generated client table union,
  // as in the existing user feedback routes. Runtime columns are shared above.
  const sb: any = getSupabaseAdmin();
  return sb ? { sb, actorId: guard.userId }
    : staffJson({ ok: false, message: '문의 저장소를 확인하지 못했습니다' }, 503);
}

export async function staffReport(sb: any, id: string) {
  const r = await sb.from('feedback_reports').select(`${TICKET_REPORT_COLUMNS},updated_at`)
    .eq('id', id).maybeSingle();
  if (r.error) return staffJson({ ok: false, message: '문의를 확인하지 못했습니다' }, 503);
  return r.data ?? staffJson({ ok: false, message: '문의를 찾을 수 없습니다' }, 404);
}

const MESSAGE_COLUMNS = 'id,report_id,author,internal,body,created_at';

/** A stable request ID is the existing comment primary key, not a new ledger. */
export async function saveStaffReply(sb: any, id: string, raw: unknown) {
  const input = raw as { requestId?: unknown; body?: unknown } | null;
  const requestId = feedbackId(input?.requestId);
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(k => k !== 'requestId' && k !== 'body')
    || !requestId || typeof input.body !== 'string'
    || !input.body.trim() || input.body.trim().length > BODY_MAX) {
    return staffJson({ ok: false, message: '답변 내용과 전송 번호를 확인해 주세요' }, 400);
  }
  const redacted = redact(input.body.trim());
  const over = redactedOverflow({ body: redacted.text });
  if (over) return staffJson({ ok: false, message: redactedOverflowMessage(over) }, 400);
  const report = await staffReport(sb, id);
  if (report instanceof Response) return report;
  const existing = async () => sb.from('feedback_comments').select(MESSAGE_COLUMNS)
    .eq('id', requestId).maybeSingle();
  const replay = (row: any) => row.report_id === id && row.author === 'STAFF'
    && row.internal === false && row.body === redacted.text
    ? staffJson({ ok: true, message: row, replayed: true,
      redactionNotice: redactionNotice(redacted.hits) })
    : staffJson({ ok: false, message: '이미 사용한 전송 번호입니다. 내용을 다시 확인해 주세요' }, 409);
  const old = await existing();
  if (old.error) return staffJson({ ok: false, message: '이전 전송 결과를 확인하지 못했습니다' }, 503);
  if (old.data) return replay(old.data);
  if (report.status === 'CLOSED') return staffJson({ ok: false, message: '종료된 문의입니다' }, 409);
  const saved = await sb.from('feedback_comments').insert({
    id: requestId, report_id: id, author: 'STAFF', internal: false,
    body: redacted.text, redactions: redacted.hits,
  }).select(MESSAGE_COLUMNS).maybeSingle();
  if (saved.error?.code === '23505') {
    const raced = await existing();
    if (!raced.error && raced.data) return replay(raced.data);
  }
  if (saved.error || !saved.data) return staffJson({ ok: false,
    message: '답변 저장 결과를 확인하지 못했습니다. 같은 전송 번호로 다시 확인할 수 있습니다' }, 503);
  return staffJson({ ok: true, message: saved.data, replayed: false,
    redactionNotice: redactionNotice(redacted.hits) }, 201);
}
