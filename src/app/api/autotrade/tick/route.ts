// /api/autotrade/tick
// 입력: { asset, market, timeframe, conditions[] }
// 출력: { snapshot, evaluation: { allPass, details, passCount,
//                                 unsupported[], dataMissing[], neverPasses } }
//
// `neverPasses` 가 참이면 **이 전략은 기다려도 안 걸린다.** 엔진이 모르는
// 지표나 연산자가 섞여 있다는 뜻이다. 예전에는 그것이 "조건 불충족"과
// 똑같이 보여서, 사용자가 영원히 안 걸릴 전략을 켜 두고 기다렸다.
//
// 실제 체결은 클라이언트에서 (paper 모드만), 이 API는 평가만.
// live 모드 체결은 [3] 거래소 연결 라운드에서 추가.

import { NextRequest, NextResponse } from 'next/server';
import { snapshotFromCandles, evaluateAll } from '@/lib/autotrade/engine';
import { conditionShape } from '@/lib/strategies/conditionShape';
import { fetchCandles, isCandleError } from '@/lib/marketCandles';
import type { StrategyCondition } from '@/lib/strategies/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// 타임프레임 → Binance interval
const TF_MAP: Record<string, string> = {
  '1m':  '1m',
  '5m':  '5m',
  '15m': '15m',
  '30m': '30m',
  '1h':  '1h',
  '4h':  '4h',
  '1d':  '1d',
};

// 자산 → Binance symbol (crypto만 직접 지원, 나머지는 미지원 반환)
function toBinanceSymbol(asset: string, market: string): string | null {
  if (market !== 'crypto') return null;
  const a = asset.toUpperCase();
  // 일반적인 USDT 페어
  return `${a}USDT`;
}

interface KlineRow { closes: number[]; volumes: number[]; }

async function fetchKlines(symbol: string, interval: string, limit = 150): Promise<KlineRow | null> {
  try {
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const data = await r.json();
    if (!Array.isArray(data)) return null;
    const closes:  number[] = [];
    const volumes: number[] = [];
    for (const k of data) {
      if (Array.isArray(k) && k.length >= 6) {
        const c = parseFloat(k[4]);
        const v = parseFloat(k[5]);
        if (Number.isFinite(c)) closes.push(c);
        if (Number.isFinite(v)) volumes.push(v);
      }
    }
    if (closes.length === 0) return null;
    return { closes, volumes };
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  let body: {
    asset?:     string;
    market?:    string;
    timeframe?: string;
    conditions?: StrategyCondition[];
  };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  const asset      = String(body.asset || '').trim().toUpperCase();
  const market     = String(body.market || 'crypto');
  const timeframe  = String(body.timeframe || '1h');
  const conditions = Array.isArray(body.conditions) ? body.conditions : [];

  if (!asset || conditions.length === 0) {
    return NextResponse.json({ error: 'missing_asset_or_conditions' }, { status: 400 });
  }

  if (!TF_MAP[timeframe]) {
    return NextResponse.json({ error: 'unsupported_timeframe' }, { status: 400 });
  }

  // ★ 조건 줄의 **모양**을 평가기보다 먼저 본다.
  //
  // `conditions` 는 요청 본문이다. `[null]` 한 줄이면 `evaluateAll` 이
  // 예외를 던지고 이 라우트는 **500** 이 된다 — 화면에는 "평가 실패
  // (status 500)" 만 남아 무엇이 잘못됐는지 알 수 없다
  // (`conditionShape.ts` 에 실행값이 있다).
  //
  // 봉을 받아오기 **전에** 본다. 읽을 수 없는 본문으로 거래소를 부르지
  // 않는다. 판정은 봇 경로(`userStrategySignal`)와 **같은 함수**다 —
  // 두 벌이면 화면과 봇이 다른 답을 낸다.
  const shape = conditionShape(conditions);
  if (!shape.readOk) {
    return NextResponse.json(
      { error: 'unreadable_condition', message: shape.why, unreadableAt: shape.unreadableAt },
      { status: 400 },
    );
  }

  // 조건 평가도 종가만 있으면 되므로 시장을 가리지 않는다.
  const klines = await fetchCandles(asset, market, timeframe, 150);
  if (isCandleError(klines)) {
    const status = klines.error === 'fetch_failed' ? 502 : 400;
    return NextResponse.json({ error: klines.error, message: klines.message }, { status });
  }

  // 봉 묶음을 **통째로** 넘긴다. 예전에는 종가·거래량만 손으로 꺼내
  // 넘겼고, 같이 받아 둔 고가·저가는 여기서 버려졌다 — 그래서 ATR 이
  // 종가 근사였고 스토캐스틱은 아예 안 돌았다. 통째로 넘기면 뺄 것이 없다.
  const snapshot = snapshotFromCandles(klines);
  const evaluation = evaluateAll(conditions, snapshot);

  return NextResponse.json({
    asset,
    timeframe,
    snapshot,
    evaluation,
    timestamp: Date.now(),
  }, { headers: { 'Cache-Control': 'no-store' } });
}
