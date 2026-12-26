import { NextRequest } from 'next/server';
import { feedbackId, feedbackStaffContext, staffJson, staffReport, saveStaffReply } from '@/lib/feedback/staffService';
import { readPublicThread } from '@/lib/feedback/thread';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const ctx = await feedbackStaffContext(req.headers.get('authorization'));
  if (ctx instanceof Response) return ctx;
  const id = feedbackId(params.id);
  if (!id) return staffJson({ ok: false, message: '문의 번호를 확인해 주세요' }, 400);
  const ticket = await staffReport(ctx.sb, id);
  if (ticket instanceof Response) return ticket;
  // 사용자 화면과 같은 대화 창 — 판정은 `lib/feedback/thread` 한 곳에 있다.
  const r = await readPublicThread(ctx.sb, id);
  if (!r.ok) return staffJson({ ok: false, message: '대화를 확인하지 못했습니다' }, 503);
  return staffJson({ ok: true, ticket, messages: r.messages, limit: r.limit });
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
