// GET /api/ai/providers/status
//
// 어떤 AI 공급자를 쓸 수 있는지. **키 값은 절대 내보내지 않는다.**
//
// 이 화면이 필요한 이유
// ─────────────────────
// 키가 없어서 분석이 안 나오는 것과, 키는 있는데 모델이 실패하는 것은
// 완전히 다른 문제인데 화면에서는 둘 다 "분석 없음"으로 보인다.
// 여기서 그 둘을 갈라 준다.
//
// **그 약속을 지키지 못하고 있었다.** `configured`는 키가 있는지만 보는데
// `message`에는 "사용 가능"이라고 적었다. 2026-12-02 운영 실측: 이 엔드
// 포인트는 `openai: configured true · "OPENAI_API_KEY로 직접 연결"` ·
// `"… 사용 가능"`을 돌려주는데, 같은 키로 `/api/strategies/parse`를 부르면
// `openai_status_401`이다. 가짜 키 `'fixture-not-a-real-key'` 하나만 넣고
// 이 라우트를 돌려도 "사용 가능"이라고 적는다.
//
// 이 라우트는 제공자를 **부르지 않는다** — 화면을 열 때마다 유료 호출이
// 나가면 안 된다. 그래서 아는 것만 적는다: 키가 있는지. 호출이 되는지는
// **모른다(UNKNOWN)**고 적는다. 0이나 "없음"이 아니다.
import { NextRequest, NextResponse } from 'next/server';
import {
  availableProviders, providerRoutes, ALL_PROVIDERS, PROVIDER_LABEL,
  providerAvailability, availabilityMessage,
  type AiProvider,
} from '@/lib/ai/providers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(_req: NextRequest) {
  const avail = availableProviders();
  const all = ALL_PROVIDERS;
  const routes = providerRoutes();

  // 기본 공급자가 실제로 쓸 수 있는지도 본다. 환경변수에 이름만 적어 두고
  // 키를 안 넣은 경우가 흔한데, 그러면 조용히 다른 공급자로 넘어가서
  // 왜 다른 모델이 답했는지 알 수 없다.
  const wanted = String(process.env.AI_DEFAULT_PROVIDER || '').trim().toLowerCase();
  const defaultProvider = (all as string[]).includes(wanted) ? wanted as AiProvider : null;
  const defaultUsable = defaultProvider ? avail.includes(defaultProvider) : false;

  const relayConfigured = !!(process.env.OPENROUTER_API_KEY || '').trim();
  // 판정은 routing.ts 한 곳에 있다 — 화면·집계·이 라우트가 같은 함수를 본다.
  const avails = routes.map(r => providerAvailability(r, relayConfigured));
  const availOf = (p: AiProvider) => avails.find(a => a.provider === p)!;

  const fallbacks = String(process.env.AI_FALLBACK_PROVIDERS || '')
    .split(',').map(s => s.trim().toLowerCase())
    .filter(s => (all as string[]).includes(s)) as AiProvider[];

  return NextResponse.json({
    ok: true,
    // 하나도 없으면 그 사실을 맨 앞에 둔다
    anyConfigured: avail.length > 0,
    // 부른 적이 없으므로 "되는 것이 있는가"는 모른다. false 로 적지 않는다.
    anyVerified: null,
    verifiedNote: '이 엔드포인트는 제공자를 부르지 않습니다 — 호출이 되는지는 '
                + '확인하지 않았습니다(UNKNOWN). 유료 호출이 화면을 열 때마다 '
                + '나가지 않게 하려는 것입니다.',
    providers: all.map(p => {
      const route = routes.find(r => r.provider === p);
      const a = availOf(p);
      return {
        id: p,
        label: PROVIDER_LABEL[p],
        /** @deprecated 키가 있는지일 뿐이다. `keyPresent`·`readiness`를 보라 */
        configured: avail.includes(p),
        keyPresent: a.keyPresent,
        readiness: a.readiness,
        readinessLabel: a.readinessLabel,
        directBlocksRelay: a.directBlocksRelay,
        note: a.note,
        // 직접 연결인지 OpenRouter 경유인지. 같은 '사용 가능'이라도 비용과
        // 장애 원인이 다르다 — 중계가 죽으면 경유하는 것만 전부 죽는다.
        via: route?.via ?? 'none',
        model: route?.model ?? null,
        envVar: route?.keyEnv ?? null,
        reason: route?.reason ?? '',
        isDefault: defaultProvider === p,
      };
    }),
    // OpenRouter가 켜져 있는가. 켜져 있으면 자기 키가 없는 제공자도 돈다.
    openrouter: {
      configured: !!(process.env.OPENROUTER_API_KEY || '').trim(),
      routed: routes.filter(r => r.via === 'openrouter').map(r => r.provider),
      note: 'OpenRouter는 중계입니다. 자기 키가 있는 제공자는 직접 연결이 우선입니다 '
          + '(수수료가 없고, 중계가 죽어도 살아 있습니다).',
    },
    defaultProvider,
    defaultUsable,
    defaultWarning: defaultProvider && !defaultUsable
      ? `AI_DEFAULT_PROVIDER가 ${PROVIDER_LABEL[defaultProvider]}인데 키가 없습니다. 다른 공급자로 넘어갑니다.`
      : null,
    fallbacks,
    message: availabilityMessage(avails),
  }, { headers: { 'Cache-Control': 'no-store' } });
}
