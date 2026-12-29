// src/lib/markets/stockQuote.ts
//
// **실시세라고 적은 줄에 예시 값을 섞지 않는다.**
//
// `/api/stocks` 의 세 공급자 갈래가 각자 `usd || m.p` · `ch || m.c` ·
// `todaysChangePerc ?? m.c` 로 읽었다. 그래서
//
//   · 변화율을 못 읽은 줄이 **예시 변화율을 단 채 live** 로 나갔고
//   · EODHD 의 실제 0% 는 `||` 에 걸려 예시 변화율로 바뀌었고
//   · Polygon 의 장 시작 전 `day.c = 0` 은 가격 0 인 live 줄이 됐고
//   · 줄이 전부 mock 이어도 응답 전체는 공급자 이름만 보고 live 였다.
//
// 판정은 여기 한 곳에 둔다. 세 갈래가 따로 적으면 언젠가 갈린다.
// 수 읽기는 화면 정본(`numOrNull`)을 쓴다 — `'NA'`·공백·진법 글자는 null.

import { numOrNull } from '@/lib/ui/display';

export interface StockMeta { id: string; nameKr: string; nameEn: string; logo: string }

export interface StockQuoteRow extends StockMeta {
  price: number;
  priceUsd: number;
  change24h: number;
  category: 'stock';
  status: 'live' | 'mock';
}

/** 0보다 큰 가격만 가격이다. 후보를 앞에서부터 본다 */
export function firstPositivePrice(...candidates: unknown[]): number | null {
  for (const c of candidates) {
    const n = numOrNull(c);
    if (n != null && n > 0) return n;
  }
  return null;
}

/** 예시 줄. 가격·변화율 **둘 다** 예시다 — 실시세 한 칸만 남기지 않는다 */
export function mockStockRow(
  stock: StockMeta, mock: { p: number; c: number }, krw: number,
): StockQuoteRow {
  return { ...stock, price: Math.round(mock.p * krw), priceUsd: mock.p, change24h: mock.c,
    category: 'stock', status: 'mock' };
}

/**
 * 공급자가 준 가격·변화율로 한 줄을 만든다.
 *
 * 가격(0보다 큰 수)과 변화율(0 포함 유한한 수)을 **둘 다** 읽었을 때만
 * live 다. 하나라도 못 읽으면 줄 전체가 예시(mock)다.
 */
export function stockQuoteRow(
  stock: StockMeta, usdRaw: unknown, changeRaw: unknown,
  mock: { p: number; c: number }, krw: number,
): StockQuoteRow {
  const usd = firstPositivePrice(usdRaw);
  const ch = numOrNull(changeRaw);
  if (usd == null || ch == null) return mockStockRow(stock, mock, krw);
  return { ...stock, price: Math.round(usd * krw), priceUsd: +usd.toFixed(2),
    change24h: +ch.toFixed(2), category: 'stock', status: 'live' };
}

/**
 * 응답 전체의 상태. **실시세 줄이 하나도 없으면 live 라고 적지 않는다.**
 * 일부만 실시세인 경우는 줄마다의 `status` 가 말한다.
 */
export function stockFeedStatus(rows: { status: string }[]): 'live' | 'mock' {
  return rows.length > 0 && rows.some(r => r.status === 'live') ? 'live' : 'mock';
}
