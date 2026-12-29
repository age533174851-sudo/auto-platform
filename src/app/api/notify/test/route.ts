// /api/notify/test — 텔레그램 설정 확인 + 테스트 발송 (관리자 전용)
//
// **이 라우트는 GET 한 번마다 운영 텔레그램 방으로 실제 메시지를 보낸다.**
// 예전에는 확인하는 코드가 없어서, 주소만 알면 누구든(링크 미리보기·
// 크롤러까지) 운영자 휴대폰을 울리고 봇의 전송 한도를 태울 수 있었다.
// 그 봇은 진입·청산·손절 알림과 [전량청산] 버튼을 보내는 **같은 봇**이라,
// 한도가 막히면 정작 필요한 알림이 늦는다. 설정 여부(hasToken·hasChat)도
// 누구에게나 응답으로 나갔다.
//
// 저장소의 관리자 관문 정본(`requireAdmin`)을 그대로 쓴다 — 역할은 DB의
// `profiles.role`에서만 오고, 토큰이 없거나 위조됐거나 조회가 실패하면
// 전부 거부다. 새 판정을 여기 적지 않는다.
import { NextRequest, NextResponse } from 'next/server';
import { sendTelegram } from '@/lib/notify/telegram';
import { requireAdmin } from '@/lib/auth/isAdmin';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  // **관문을 먼저 통과해야 설정을 보고 전송한다.**
  const guard = await requireAdmin(req.headers.get('authorization'));
  if (guard instanceof Response) return guard;

  const hasToken = !!process.env.TELEGRAM_BOT_TOKEN;
  const hasChat = !!process.env.TELEGRAM_CHAT_ID;
  if (!hasToken || !hasChat) {
    return NextResponse.json({
      configured: false, hasToken, hasChat,
      message: '❌ 텔레그램 미설정 — TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID 추가 후 Redeploy',
    });
  }
  const r = await sendTelegram('🔔 TRAIGO 텔레그램 연결 테스트 — 정상 작동합니다!');
  return NextResponse.json({
    configured: true,
    sent: r.ok,
    message: r.ok ? '✅ 텔레그램 전송 성공 — 폰을 확인하세요' : `⚠️ 전송 실패: ${r.error}`,
  });
}
