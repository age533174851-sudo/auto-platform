// src/lib/markets/spotOrderInput.ts
//
// **현물 주문판이 적은 글자를 수로 읽는 일 — 정본 하나를 쓴다.**
//
// `SpotOrderPanel` 은 이렇게 읽었다:
//
//   const px  = Number(price) || mid || 0;
//   const amt = Number(amount) || 0;
//
// 그래서 (실행 확인):
//
//   지정가 'abc'   → px = mid      ← 적은 적 없는 가격의 지정가 주문
//   지정가 '0x10'  → px = 16       ← 본문 {"price":16}
//   지정가 '-5'    → px = -5       ← 본문 {"price":-5}
//   수량   '0x10'  → amt = 16      ← 본문 {"quantity":16}
//   수량   '0b1010'→ amt = 10
//
// 서버의 읽기 정본(`positionAmountOrNull`)은 진법 글자를 막는다. 막지
// 못하는 이유는 **본문에 이미 평범한 숫자가 들어 있기 때문**이다 —
// 관문이 둘인데 앞의 것이 뒤의 것이 볼 증거를 지웠다. #1042(주식) ·
// #1044(COIN-M) · #1045(선물)와 같은 결함군의 현물 쪽이다.
//
// 그리고 시장가에서는 가격 칸이 화면에 없는데도 그 칸에 남은 글자
// (호가 클릭으로 채워진 예전 지정가)가 금액→수량 환산 기준가가 됐다.
// 시장가의 기준가는 현재가다.
//
// 상대 경로다 — worker tsconfig 는 `@/` 별칭을 모른다.
import { positionAmountOrNull } from '../engine/closeEvidence';

export type SpotNumRead =
  | { kind: 'OK'; value: number }
  /** 안 적었다 */
  | { kind: 'BLANK' }
  /** 적었는데 수로 읽지 못했다 — 0 이나 현재가로 대신하지 않는다 */
  | { kind: 'UNREADABLE' }
  | { kind: 'NOT_POSITIVE'; value: number };

export function readSpotNumber(raw: unknown): SpotNumRead {
  if (raw == null || (typeof raw === 'string' && raw.trim() === '')) return { kind: 'BLANK' };
  const n = positionAmountOrNull(raw);
  if (n == null) return { kind: 'UNREADABLE' };
  if (!(n > 0)) return { kind: 'NOT_POSITIVE', value: n };
  return { kind: 'OK', value: n };
}

export interface SpotOrderInput {
  orderType: 'MARKET' | 'LIMIT';
  /** 'QUOTE' = USDT 금액, 'BASE' = 코인 수량 */
  unit: 'QUOTE' | 'BASE';
  amountRaw: unknown;
  priceRaw: unknown;
  /** 현재가. **못 받았으면 null** */
  mid: number | null | undefined;
}

export interface SpotOrderRead {
  /** 적은 금액·수량. 못 읽으면 null */
  amt: number | null;
  /** 환산·지정가 기준가. 못 정하면 null */
  px: number | null;
  /** 거래소로 나갈 코인 수량. 못 구하면 null */
  qty: number | null;
  /** 주문 금액(USDT). 못 구하면 null */
  costUsd: number | null;
  /** 주문을 막아야 하는 이유. 막을 것이 없으면 빈 문자열 */
  blockReason: string;
}

export function readSpotOrder(i: SpotOrderInput): SpotOrderRead {
  const midN = positionAmountOrNull(i.mid);
  const mid = midN != null && midN > 0 ? midN : null;

  // ── 기준가 ──
  // 시장가: 현재가. 가격 칸은 화면에 없으므로 읽지 않는다.
  // 지정가: 적은 값. **안 적었을 때만** 현재가(칸의 안내 글자가 그 값이다).
  //         적었는데 못 읽은 것은 현재가로 바꾸지 않는다.
  let px: number | null = mid;
  let priceReason = '';
  if (i.orderType === 'LIMIT') {
    const p = readSpotNumber(i.priceRaw);
    if (p.kind === 'OK') px = p.value;
    else if (p.kind === 'UNREADABLE') {
      px = null;
      priceReason = '지정가를 수로 읽지 못했습니다 — 현재가로 대신 내지 않습니다. 70000 처럼 십진수로 적어 주세요';
    } else if (p.kind === 'NOT_POSITIVE') {
      px = null;
      priceReason = `지정가는 0보다 커야 합니다 (받은 값: ${p.value})`;
    } else if (px == null) {
      // 안 적었고 현재가도 못 받았다 — 가격 0 의 지정가를 만들지 않는다
      priceReason = '현재가를 받지 못해 지정가를 정할 수 없습니다 — 가격을 직접 적어 주세요';
    }
  }

  // ── 금액·수량 ──
  const a = readSpotNumber(i.amountRaw);
  const amt = a.kind === 'OK' ? a.value : null;
  const what = i.unit === 'QUOTE' ? '금액' : '수량';
  const amountReason =
    a.kind === 'BLANK' ? `${what}을 입력하세요`
    : a.kind === 'UNREADABLE' ? `${what}을 수로 읽지 못했습니다 — 0으로 대신 내지 않습니다. 십진수로 적어 주세요`
    : a.kind === 'NOT_POSITIVE' ? `${what}은 0보다 커야 합니다 (받은 값: ${a.value})`
    : '';

  const qty = amt == null ? null
    : i.unit === 'QUOTE' ? (px != null ? amt / px : null)
    : amt;
  const costUsd = amt == null ? null
    : i.unit === 'QUOTE' ? amt
    : (px != null ? amt * px : null);

  return { amt, px, qty, costUsd, blockReason: priceReason || amountReason };
}
