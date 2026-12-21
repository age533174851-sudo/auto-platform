// src/app/api/logs/route.ts
// 최근 로그 조회 (관리자/디버깅용). 링버퍼 기반.
//
// **「관리자용」이라고 적어 두는 것으로는 아무것도 막지 못한다.**
//
// 이 버퍼에는 운영 로그가 그대로 들어간다 — `webhook/tradingview`는
// 주문 실행을 `{ symbol, side, mode, clientOrderId, status }`로 적고,
// 실패하면 `{ symbol, connectionId, mode }`를 적는다. `telegram/callback`은
// 전량청산·일시정지를 `{ connectionId, detail }`로 적고, `orderExecutor`는
// `clientOrderId`와 사유를 적는다. 머리글에는 "관리자/디버깅용"이라고
// 적혀 있었지만 **확인하는 코드가 없어서**, 인증 없는 GET 한 번이면
// 연결 id·주문 번호·종목·방향·모드가 최대 300건 그대로 나갔다.
//
// 그래서 저장소의 관리자 관문 정본(`requireAdmin`)을 그대로 쓴다. 여기에
// 새 판정을 적지 않는다 — 역할은 DB의 `profiles.role`에서만 오고, 토큰이
// 없거나 위조됐거나 조회가 실패하면 전부 거부다(`isAdmin.ts`가 그렇게 적혀
// 있다). 같은 판정을 두 곳에 두면 언젠가 갈린다.
import { NextRequest, NextResponse } from 'next/server';
import { getRecentLogs, type LogLevel } from '@/lib/log/logger';
import { requireAdmin } from '@/lib/auth/isAdmin';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  // **관문을 먼저 통과해야 버퍼를 읽는다.** 읽고 나서 거르면 그 사이에
  // 예외가 하나만 나도 내용이 응답에 실린다.
  const guard = await requireAdmin(req.headers.get('authorization'));
  if (guard instanceof Response) return guard;

  const { searchParams } = new URL(req.url);
  const level = (searchParams.get('level') || undefined) as LogLevel | undefined;
  const limit = Math.min(300, Number(searchParams.get('limit')) || 100);
  const logs = getRecentLogs(level, limit);
  const counts = { debug: 0, info: 0, warn: 0, error: 0, fatal: 0 } as Record<string, number>;
  for (const l of getRecentLogs(undefined, 300)) counts[l.level] = (counts[l.level] || 0) + 1;
  return NextResponse.json({ count: logs.length, counts, logs });
}
