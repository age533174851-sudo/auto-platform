'use client';
// src/components/hooks/useSymbolCloses.ts
//
// 화면이 **종목의 실제 종가**를 읽는 한 곳.
//
// 왜 훅으로 두나
// ──────────────
// 자동매매 화면의 패널 여덟 개가 각자 `demoPrices(symbol)` — 종목 이름의
// 글자 코드로 만든 사인파 — 를 "시장" 으로 쓰고 있었다. 패널마다 따로
// 봉을 받게 하면 "못 받았을 때 무엇을 적나" 가 여덟 벌로 갈린다. 실제로
// 갈려 있었고, 여덟 곳 전부 **못 받았다는 사실 자체를 몰랐다.**
//
// 그래서 받는 것도, 못 받았을 때 `null` 을 돌려주는 것도 여기 한 곳이다.
// 패널은 `closes` 가 `null` 이면 숫자를 적지 않는다.
import { useEffect, useState } from 'react';
import { closesFromCandles } from '@/lib/markets/candleCloses';

export interface SymbolClosesRead {
  /** 지표를 계산할 종가, 오래된 것부터. **못 읽었으면 `null`**(빈 배열이 아니다) */
  closes: number[] | null;
  /** 못 읽은 이유. 읽었으면 `''` */
  reason: string;
}

/** 지표가 설 만큼의 봉. 모자라면 숫자를 내지 않는다 */
export const DEFAULT_MIN_BARS = 40;

/**
 * 종목의 실제 종가를 읽는다. `symbol` 은 기준 자산(`'BTC'`)이고, 여기서
 * USDT 무기한 종목으로 바꿔 부른다.
 *
 * 종목이 바뀌면 **이전 종목의 봉을 먼저 지운다.** 안 지우면 BTC 를
 * 골랐는데 ETH 의 수치가 잠깐 보이고, 그 사이에 사용자가 읽는다.
 */
export function useSymbolCloses(
  symbol: string,
  opts?: { min?: number; interval?: string; limit?: number },
): SymbolClosesRead {
  const min = opts?.min ?? DEFAULT_MIN_BARS;
  const interval = opts?.interval ?? '1h';
  const limit = opts?.limit ?? 300;
  const [closes, setCloses] = useState<number[] | null>(null);
  const [reason, setReason] = useState('봉을 불러오는 중입니다');

  useEffect(() => {
    let alive = true;
    setCloses(null);
    setReason('봉을 불러오는 중입니다');
    (async () => {
      try {
        const r = await fetch(
          `/api/market/candles?symbol=${encodeURIComponent(String(symbol || '').toUpperCase())}USDT`
          + `&interval=${encodeURIComponent(interval)}&market=USDM&limit=${limit}`,
          { cache: 'no-store' });
        const j = await r.json().catch(() => null);
        if (!alive) return;
        const read = closesFromCandles(j, { min });
        setCloses(read.closes);
        setReason(read.reason);
      } catch (e: any) {
        if (!alive) return;
        setCloses(null);
        setReason(`봉을 받지 못했습니다 — ${String(e?.message || e).slice(0, 120)}`);
      }
    })();
    return () => { alive = false; };
  }, [symbol, min, interval, limit]);

  return { closes, reason };
}
