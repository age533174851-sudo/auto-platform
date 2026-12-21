// src/lib/engine/paperHoldingRow.ts
//
// **모의 현물 보유 한 줄을 읽었는가 — 판정은 여기서만 한다.**
//
// 무엇이 고장이었나
// ─────────────────
// `paper_holdings`(088)는 lot을 `SUM()`으로 묶는다. 그래서 집계 칸이
// **NULL로 나올 수 있다**:
//
//   · `remaining_entry_fee_basis`는 088이 나중에 더한 칸이다
//     (`ADD COLUMN ... NUMERIC` — DEFAULT도 NOT NULL도 없다).
//     088의 backfill을 지나지 않은 줄은 이 칸이 비어 있다.
//   · 그 묶음의 lot이 전부 비어 있으면 `SUM()`이 NULL이다.
//   · 한 lot만 비어 있으면 `SUM()`은 **그 lot을 빼고 더한다** —
//     합계는 나오지만 전체가 아니다.
//
// `/api/paper/holdings`는 이 칸들을 `Number(...)`로 읽었다. `Number(null)`은
// **0**이다. 그래서 "수수료 귀속을 모른다"가 화면에서 **"수수료 귀속 0원"**이
// 됐고, 보유 수량을 못 읽으면 **"보유 없음"**이 됐다.
//
// 왜 이것이 「경로가 둘인데 한쪽만 고침」인가
// ──────────────────────────────────────────
// 같은 칸을 보는 **쓰기 경로는 이미 fail-closed다.** 088의
// `paper_sell_holding`은 그 줄을 팔지 않고 `UNREADABLE_LOT`을 돌려주며,
// 이유를 스스로 적어 뒀다:
//
//   "남은 원가 귀속을 모르는 줄은 **팔지 않는다.** 0으로 읽으면 수수료가
//    귀속되지 않은 채 손익이 부풀어 나온다."
//
// 읽기 경로만 그 규칙을 몰랐다. 그래서 화면은 매도 버튼을 열어 두고,
// 누르면 DB가 `UNREADABLE_LOT`으로 거부한다 — 사용자는 왜 거부됐는지
// 모른다. 이 파일이 그 규칙을 **읽기 경로에도 한 벌로** 둔다.
//
// 여기서 하지 않는 것
// ───────────────────
// **값을 메우지 않는다.** 못 읽은 칸은 `null`이고, 어느 칸을 못 읽었는지
// 이름으로 남긴다. 평균가(`avgPrice`)는 **예외가 아니라 원래 그런 칸**이다 —
// 088이 `CASE WHEN SUM(quantity) > 0 THEN ... END`로 쓰므로 보유가 0이면
// NULL이 정상이고, 라우트 주석이 이미 "null이면 모르는 것이지 0이 아니다"로
// 못박아 뒀다. 그래서 평균가는 **못 읽은 칸으로 세지 않는다.**

/** 집계 칸을 숫자로 읽는다. 읽지 못하면 `null` — **0으로 적지 않는다** */
export function holdingMoneyOrNull(v: unknown): number | null {
  // `Number(true)`는 1이다. 참/거짓이 금액 칸에 오면 그것은 **값이 아니다**.
  if (typeof v === 'boolean') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // NUMERIC은 드라이버가 문자열로 준다 — 그래서 문자열을 받는다.
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** lot 수. `COUNT(*)::INT`라 정수다. 읽지 못하면 `null` */
export function holdingLotsOrNull(v: unknown): number | null {
  const n = holdingMoneyOrNull(v);
  if (n === null || !Number.isInteger(n) || n < 0) return null;
  return n;
}

/**
 * 종목·시장 칸. **`String(null)`은 `"null"`이라는 종목이 된다** — 그 문자열은
 * 어느 거래소에도 없는데 화면에는 종목처럼 보인다. 그래서 여기서 멈춘다.
 */
export function holdingTextOrNull(v: unknown): string | null {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

/** 못 읽은 칸의 이름. 화면 문구를 만들 때 쓴다 */
export const HOLDING_FIELD_LABEL: Readonly<Record<string, string>> = {
  symbol: '종목',
  market: '시장',
  quantity: '보유 수량',
  totalNotional: '취득 명목',
  entryFeeBasis: '수수료 귀속',
  lots: 'lot 수',
};

export interface PaperHoldingRow {
  symbol: string | null;
  market: string | null;
  quantity: number | null;
  totalNotional: number | null;
  entryFeeBasis: number | null;
  /** 수수료 **제외** 체결평균가. 보유가 0이면 088이 NULL을 준다 — 정상이다 */
  avgPrice: number | null;
  lots: number | null;
  /** 못 읽은 칸 이름. 빈 배열이면 전부 읽었다 */
  unreadable: readonly string[];
}

/** 집계 한 줄 → 판정된 한 줄. **값을 지어내지 않는다** */
export function paperHoldingRow(raw: unknown): PaperHoldingRow {
  const r: any = raw && typeof raw === 'object' ? raw : {};
  const row = {
    symbol: holdingTextOrNull(r.h_symbol),
    market: holdingTextOrNull(r.h_market),
    quantity: holdingMoneyOrNull(r.h_quantity),
    totalNotional: holdingMoneyOrNull(r.h_notional),
    entryFeeBasis: holdingMoneyOrNull(r.h_fee_basis),
    avgPrice: holdingMoneyOrNull(r.h_avg_price),
    lots: holdingLotsOrNull(r.h_lots),
  };
  const unreadable: string[] = [];
  // ★ `avgPrice`는 넣지 않는다 — 위 주석의 이유로 NULL이 정상인 칸이다.
  for (const k of ['symbol', 'market', 'quantity', 'totalNotional', 'entryFeeBasis', 'lots']) {
    if ((row as any)[k] === null) unreadable.push(k);
  }
  return { ...row, unreadable };
}

/** 이 줄의 **신원**을 읽었는가. 못 읽으면 어느 종목의 보유인지 알 수 없다 */
export function holdingIdentityUnreadable(row: PaperHoldingRow): boolean {
  return row.symbol === null || row.market === null;
}

/**
 * 이 줄로 매도 판단을 해도 되는가. **라우트와 매도 관문이 같은 함수를 부른다** —
 * 판정이 두 곳에 있으면 언젠가 갈린다.
 */
export function holdingUnreadable(
  row: { unreadable?: readonly string[] | null } | null | undefined,
): boolean {
  if (!row) return false;
  return Array.isArray(row.unreadable) && row.unreadable.length > 0;
}

/** 화면에 그대로 적는 한 줄. **"보유가 없다"고 적지 않는다** */
export function holdingUnreadableReason(
  row: { unreadable?: readonly string[] | null } | null | undefined,
): string | null {
  if (!holdingUnreadable(row)) return null;
  const names = (row!.unreadable as readonly string[])
    .map((k) => HOLDING_FIELD_LABEL[k] || k);
  return `${names.join(' · ')}을 읽지 못했습니다 — 보유가 없다는 뜻이 아닙니다`;
}
