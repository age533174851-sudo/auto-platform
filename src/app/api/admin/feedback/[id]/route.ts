import { NextRequest } from 'next/server';
import { feedbackId, feedbackStaffContext, staffJson, staffReport, saveStaffReply } from '@/lib/feedback/staffService';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const ctx = await feedbackStaffContext(req.headers.get('authorization'));
  if (ctx instanceof Response) return ctx;
  const id = feedbackId(params.id);
  if (!id) return staffJson({ ok: false, message: '문의 번호를 확인해 주세요' }, 400);
  const ticket = await staffReport(ctx.sb, id);
  if (ticket instanceof Response) return ticket;
  const r = await ctx.sb.from('feedback_comments').select('id,author,body,created_at')
    .eq('report_id', id).eq('internal', false).order('created_at', { ascending: false }).limit(200);
  if (r.error || !Array.isArray(r.data)) return staffJson({ ok: false, message: '대화를 확인하지 못했습니다' }, 503);
  return staffJson({ ok: true, ticket, messages: [...r.data].reverse(), limit: 200 });
}

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const ctx = await feedbackStaffContext(req.headers.get('authorization'));
  if (ctx instanceof Response) return ctx;
  const id = feedbackId(params.id);
  if (!id) return staffJson({ ok: false, message: '문의 번호를 확인해 주세요' }, 400);
  let raw: unknown;
  try { raw = await req.json(); } catch { raw = null; }
  return saveStaffReply(ctx.sb, id, raw);
}
