// src/lib/ai/runtime.ts
// AI 게이트웨이 실행 계층 — 할당량 확인 → 캐시 조회 → 키 선택 → 호출 → 사용량 기록.
// 모든 AI 호출은 이 계층을 거쳐야 비용이 통제된다.
import { decideTier, checkQuota, creditOf, sharedCacheKey, TIERS, type AiTier, type PlanType, type EscalationInput } from './gateway';

export interface AiRequestContext {
  userId?: string | null;
  plan?: PlanType;
  subject: string;            // 캐시 키에 쓰일 대상 (뉴스 제목, 심볼 등)
  escalation: EscalationInput;
}

export interface AiGateDecision {
  proceed: boolean;           // AI를 호출해도 되는가
  tier: AiTier;
  tierLabel: string;
  reason: string;
  downgraded: boolean;
  creditsNeeded: number;
  /**
   * 남은 크레딧. **`-1` 은 무제한이고 `null` 은 「확인하지 못했다」다.**
   * 둘을 같은 값으로 적으면 조회가 실패한 날이 무제한으로 읽힌다.
   */
  creditsRemaining: number | null;
  useOwnKey: boolean;
  provider?: string;
  cacheKey?: string;
  cached?: any;               // 캐시 적중 시 결과
  userMessage?: string;       // 사용자에게 보여줄 안내
}

/**
 * 오늘 사용한 크레딧. **못 읽었으면 `null` 이다 — 0 이 아니다.**
 *
 * 0 은 "오늘 안 썼다"는 확인된 사실이고 `null` 은 "모른다"다. 둘을 같은
 * 값으로 적으면 조회가 실패한 날 `checkQuota` 가 한도를 가득 남은 것으로
 * 읽어 AI 호출이 그대로 통과한다 — **실제 돈이 나가는 쪽의 fail-open** 이다.
 *
 * 시험이 이 함수의 「모름」 경로를 직접 볼 수 있어야 하므로 내보낸다.
 * 관문에는 시험을 붙인다.
 */
export async function getUsedCredits(sb: any, userId: string): Promise<number | null> {
  try {
    const today = new Date().toISOString().slice(0, 10);
    // **`error` 를 받아 본다.** Supabase 는 실패를 던지지 않고 이 칸으로
    // 돌려준다 — 버리면 빈 결과가 되어 "안 썼다"로 적힌다.
    const { data, error } = await sb.from('ai_usage')
      .select('credits').eq('user_id', userId).eq('usage_date', today).eq('used_own_key', false);
    if (error) return null;
    if (!Array.isArray(data)) return null;
    let sum = 0;
    for (const r of data) {
      const v = creditOf((r as any)?.credits);
      // **한 줄이라도 못 읽으면 합계를 모른다.** 그 줄만 건너뛰면 나머지
      // 합이 진짜 사용량인 척한다.
      if (v == null) return null;
      sum += v;
    }
    return sum;
  } catch { return null; }
}

// 개인 키 조회 (있으면 그 키로 호출 → 사용자 계정에서 결제)
async function getOwnKey(sb: any, userId: string): Promise<{ provider: string; key: string } | null> {
  try {
    const { data } = await sb.from('ai_keys')
      .select('provider, key_enc').eq('user_id', userId).eq('active', true).limit(1).maybeSingle();
    if (!data?.key_enc) return null;
    const { decryptSecret } = await import('@/lib/exchanges/crypto');
    return { provider: data.provider, key: decryptSecret(data.key_enc) };
  } catch { return null; }
}

// 공유 캐시 조회
async function getCached(sb: any, cacheKey: string): Promise<any | null> {
  try {
    const { data } = await sb.from('ai_cache')
      .select('result, expires_at').eq('cache_key', cacheKey).maybeSingle();
    if (!data) return null;
    if (new Date(data.expires_at).getTime() < Date.now()) return null;
    // 적중 카운트 증가 (실패해도 무시)
    try { await sb.rpc('increment_cache_hit', { k: cacheKey }); } catch {}
    return data.result;
  } catch { return null; }
}

export async function saveCached(sb: any, cacheKey: string, kind: string, tier: AiTier, result: any, ttlSec: number) {
  try {
    await sb.from('ai_cache').upsert({
      cache_key: cacheKey, kind, tier, result,
      expires_at: new Date(Date.now() + ttlSec * 1000).toISOString(),
    });
  } catch {}
}

// 사용량 기록
export async function recordUsage(
  sb: any,
  args: { userId?: string | null; tier: AiTier; kind?: string; usedOwnKey: boolean; cacheHit: boolean; inputTokens?: number; outputTokens?: number }
) {
  try {
    await sb.from('ai_usage').insert({
      user_id: args.userId || null,
      tier: args.tier,
      kind: args.kind || null,
      credits: args.cacheHit ? 0 : TIERS[args.tier].costWeight,
      used_own_key: args.usedOwnKey,
      cache_hit: args.cacheHit,
      input_tokens: args.inputTokens ?? null,
      output_tokens: args.outputTokens ?? null,
    });
  } catch {}
}

// ── 메인: AI 호출 전에 반드시 통과해야 하는 관문 ──
export async function gateAiRequest(sb: any, ctx: AiRequestContext): Promise<AiGateDecision> {
  const esc = decideTier(ctx.escalation);

  // L0는 AI를 부르지 않는다 — 즉시 반환
  if (esc.tier === 'L0_RULES') {
    return {
      proceed: false, tier: 'L0_RULES', tierLabel: TIERS.L0_RULES.label,
      reason: esc.reason, downgraded: false, creditsNeeded: 0, creditsRemaining: -1,
      useOwnKey: false,
      userMessage: '규칙 엔진으로 처리했어요 (AI 호출 없음)',
    };
  }

  // 캐시 먼저 확인 (비용 0)
  let cacheKey: string | undefined;
  if (esc.cacheable && sb) {
    cacheKey = sharedCacheKey(ctx.escalation.kind, ctx.subject, esc.tier);
    const cached = await getCached(sb, cacheKey);
    if (cached) {
      await recordUsage(sb, { userId: ctx.userId, tier: esc.tier, kind: ctx.escalation.kind, usedOwnKey: false, cacheHit: true });
      return {
        proceed: false, tier: esc.tier, tierLabel: TIERS[esc.tier].label,
        reason: '기존 분석 재사용 (캐시 적중)', downgraded: false,
        creditsNeeded: 0, creditsRemaining: -1, useOwnKey: false,
        cacheKey, cached,
        userMessage: '최근 분석 결과를 재사용했어요',
      };
    }
  }

  // 개인 키 확인
  let ownKey: { provider: string; key: string } | null = null;
  if (sb && ctx.userId) ownKey = await getOwnKey(sb, ctx.userId);

  // 할당량
  const used = sb && ctx.userId && !ownKey ? await getUsedCredits(sb, ctx.userId) : 0;

  // **오늘 쓴 양을 모르면 부르지 않는다.**
  //
  // 여기서 `0` 으로 넘기면 `checkQuota` 가 한도를 가득 남은 것으로 읽고
  // 호출을 통과시킨다. 조회가 실패하는 날이 곧 **한도가 없는 날**이 되고,
  // 그 비용은 실제로 청구된다. 확인하지 못한 것은 통과가 아니다.
  if (used == null) {
    return {
      proceed: false, tier: esc.tier, tierLabel: TIERS[esc.tier].label,
      reason: `${esc.reason} → 오늘 사용량을 확인하지 못해 호출하지 않습니다`,
      downgraded: false,
      creditsNeeded: TIERS[esc.tier].costWeight,
      creditsRemaining: null,   // 무제한(-1)이 아니다 — 모른다
      useOwnKey: false,
      cacheKey,
      userMessage: '사용량을 확인하지 못해 이번에는 AI를 부르지 않았어요 (잠시 후 다시 시도해 주세요)',
    };
  }

  const q = checkQuota(esc.tier, ctx.plan || 'free', used, !!ownKey);

  return {
    proceed: q.allowed && q.effectiveTier !== 'L0_RULES',
    tier: q.effectiveTier,
    tierLabel: TIERS[q.effectiveTier].label,
    reason: q.downgraded ? `${esc.reason} → ${q.reason}` : esc.reason,
    downgraded: q.downgraded,
    creditsNeeded: q.creditsNeeded,
    creditsRemaining: q.creditsRemaining,
    useOwnKey: !!ownKey,
    provider: ownKey?.provider,
    cacheKey,
    userMessage: !q.allowed ? q.reason : (q.downgraded ? q.reason : undefined),
  };
}
