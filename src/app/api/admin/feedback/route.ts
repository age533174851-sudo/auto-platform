import { NextRequest } from 'next/server';
import { feedbackStaffContext, staffJson } from '@/lib/feedback/staffService';
import { TICKET_REPORT_COLUMNS } from '@/lib/feedback/ticket';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const ctx = await feedbackStaffContext(req.headers.get('authorization'));
  if (ctx instanceof Response) return ctx;
  const r = await ctx.sb.from('feedback_reports').select(`${TICKET_REPORT_COLUMNS},updated_at`)
    .order('created_at', { ascending: false }).limit(50);
  if (r.error || !Array.isArray(r.data)) return staffJson({ ok: false,
    message: '문의 목록을 확인하지 못했습니다' }, 503);
  return staffJson({ ok: true, tickets: r.data, limit: 50 });
}
