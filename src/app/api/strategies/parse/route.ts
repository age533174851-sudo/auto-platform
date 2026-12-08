// /api/strategies/parse
// 입력: { prompt: string }
// 출력: { strategy: Partial<UserStrategy>, warnings: string[], confidence: number, source: 'openai'|'fallback' }
//
// 자연어 → 전략 JSON. 모델(OpenAI)이 있으면 모델을, 없거나 실패하면
// 결정적 정규식 파서를 쓴다.
//
// **판단은 이 파일에 없다.** 두 경로 모두 `src/lib/strategies/promptParse.ts`
// 를 지나간다 — 모델 경로는 `reconcileParsed()`, 그 밖은
// `parseStrategyPrompt()`. 예전에는 파싱이 이 라우트 안에 export 없이
// 묻혀 있어서 시험을 붙일 수 없었고, 모델 경로에는 검증이 한 줄도 없었다.
// 그래서 다음이 전부 **경고 없이** 돌았다 (2026-12-02 실측, main 5c29f5d2):
// 15분봉→5m · "하락하면 매수"→매도 · "과매도"→매도 · "익절 없이 손절 3%"→
// 익절 3% · "1,000만원"→10만원 · "0.5만원"→5만원.
//
// 안전: 반환된 전략은 항상 enabled: false (사용자가 확인 후 활성화).

import { NextRequest, NextResponse } from 'next/server';
import { parseStrategyPrompt, reconcileParsed, type ParseResult } from '@/lib/strategies/promptParse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_PROMPT = 800;

/** 서버만 정하는 필드 — 모델이 무엇을 보내도 여기서 덮는다. */
function withServerFields(r: ParseResult, prompt: string, source: 'openai' | 'fallback') {
  return {
    strategy: {
      ...r.strategy,
      mode:    'paper' as const,   // 기본 모의투자
      enabled: false,              // 안전: 사용자 확인 후 활성화
      source:  'ai' as const,
      prompt,
    },
    warnings:   r.warnings,
    confidence: r.confidence,
    source,
  };
}

async function openaiParse(prompt: string, key: string): Promise<ParseResult> {
  const sys = `당신은 트레이딩 전략 변환기입니다. 한국어/영어 자연어를 다음 JSON 스키마로 변환합니다:
{
  "name": "전략 이름",
  "asset": "BTC|ETH|TSLA|005930 등",
  "market": "crypto|stock|etf|forex|futures",
  "timeframe": "1m|5m|15m|30m|1h|4h|1d",
  "action": "buy|sell",
  "conditions": [
    { "indicator": "RSI|MACD|EMA|SMA|BB|Volume|PriceChange|FundingRate|MA_Cross|Ichimoku|Stochastic|ATR",
      "operator": "<=|<|>=|>|==|cross_above|cross_below|golden_cross|dead_cross|breakout_above|break_below|streak_up|streak_down|volume_surge|volatility_spike",
      "value": 30, "period": 14 }
  ],
  "order": { "type": "market|limit", "amount": 100000, "currency": "KRW|USD" },
  "risk": { "takeProfitPct": 5, "stopLossPct": 2, "maxDailyLossPct": 10 }
}
규칙:
- enabled, mode, source, prompt 필드는 출력하지 마세요. 서버가 채웁니다.
- indicator·operator·timeframe·market은 **위 목록에 있는 값만** 쓰세요. 목록에 없는 값은 서버가 버립니다.
- conditions는 비워 두지 마세요 — 조건이 없는 전략은 발동하지 않습니다.
- 값을 모르면 합리적 기본값. 자산은 한국어→티커 변환(예: 비트코인→BTC, 삼성전자→005930).
- 금액 단위: 만원→×10000, 억원→×100000000.
- 출력은 오직 JSON. 설명 텍스트 금지.`;

  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      max_tokens: 500,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: sys },
        { role: 'user',   content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`openai_status_${r.status}`);
  const d = await r.json();
  const raw = d?.choices?.[0]?.message?.content;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('openai_empty_content');

  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('openai_invalid_json'); }

  // 모델이 준 것을 그대로 믿지 않는다 — 이 엔진의 어휘로 맞추고, 버린 것을 경고에 적는다.
  return reconcileParsed(parsed, prompt);
}

export async function POST(req: NextRequest) {
  let body: { prompt?: string };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }
  const prompt = (body?.prompt || '').trim().slice(0, MAX_PROMPT);
  if (!prompt) {
    return NextResponse.json({ error: 'empty_prompt' }, { status: 400 });
  }

  const key = process.env.OPENAI_API_KEY || '';
  if (key) {
    try {
      return NextResponse.json(withServerFields(await openaiParse(prompt, key), prompt, 'openai'));
    } catch (e) {
      // 모델이 실패했으면 결정적 경로로 내려간다 — 실패를 경고에 남긴다.
      const r = parseStrategyPrompt(prompt);
      const why = e instanceof Error ? e.message : 'unknown';
      return NextResponse.json(withServerFields(
        { ...r, warnings: [...r.warnings, `AI 변환 실패(${why}) — 규칙 기반으로 읽었습니다`] },
        prompt, 'fallback',
      ));
    }
  }

  return NextResponse.json(withServerFields(parseStrategyPrompt(prompt), prompt, 'fallback'));
}
