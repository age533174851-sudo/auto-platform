// src/lib/engine/paperSymbols.ts
//
// **모의 자동매매 봇이 다룰 수 있는 종목 — 한 곳에서 정한다.**
//
// 같은 목록이 네 벌이었고 둘이 갈라져 있었다
// ────────────────────────────────────────────
//   supabase/migrations/099   CHECK (symbol IN ('BTCUSDT','ETHUSDT'))      2개
//   paperAutomation.ts:179    ['BTCUSDT','ETHUSDT','SOLUSDT']              3개
//   PaperAutomationControl    새 봇 드롭다운                                3개
//   PaperAutomationControl    옛(단일 봇) 드롭다운                           2개
//
// `paperAutomation.ts` 의 주석이 그 역사를 적어 뒀다 — "#658에서 화면
// 드롭다운에 SOLUSDT를 넣었는데 이 목록에 없어서 400으로 거절됐다".
// 그때 **코드는 고쳤는데 DB 는 안 고쳤다.** 그래서 지금도:
//
//   SOL 선택 → 검증 통과 → `paper_auto_control` RPC → CHECK 위반 →
//   라우트가 409 "설정을 저장하지 못했습니다. 기본 모의 계좌를 먼저
//   시작하고 다시 시도하세요"
//
// 계좌 문제가 아닌데 계좌를 고치라고 말한다. 실제 PostgreSQL 에서 재현한
// 오류:
//
//   ERROR: new row for relation "paper_automation_settings" violates
//          check constraint "paper_automation_settings_symbol_check"
//
// 왜 목록을 DB 가 아니라 코드에 두는가
// ────────────────────────────────────
// 값 목록을 CHECK 로 박아 두면 **종목 하나를 더하는 데 마이그레이션이
// 필요하다.** 코드는 배포로 바뀌고 CHECK 는 마이그레이션으로 바뀌니,
// 둘은 다른 시계로 움직이고 언젠가 갈린다 — 실제로 갈렸다.
//
// 그래서 DB 에는 **모양 검사만** 남기고(쓰레기는 여전히 막는다) 어떤
// 종목을 다룰지는 이 파일이 정한다. `CLAUDE.md`: "로직을 복제하지 말고
// 같은 파일을 컴파일해서 쓴다."

/**
 * 모의 봇이 다룰 수 있는 종목.
 *
 * **여기에 한 줄 더하면 끝이다** — 마이그레이션도, DB 변경도 필요 없다.
 * 그것이 이 파일을 만든 이유다.
 *
 * 지금 값은 이미 코드가 허용하던 것과 같다(BTC·ETH·SOL). 이 변경은
 * 종목을 늘리는 것이 아니라 **DB 가 코드와 다르게 말하던 것을 멈추는**
 * 것이다. 늘리는 것은 그다음 결정이다.
 */
export const PAPER_BOT_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;

export type PaperBotSymbol = typeof PAPER_BOT_SYMBOLS[number];

/** 화면에 적을 이름. `BTCUSDT` → `BTC / USDT` */
export function paperBotSymbolLabel(symbol: string): string {
  const s = String(symbol ?? '').toUpperCase();
  return s.endsWith('USDT') && s.length > 4 ? `${s.slice(0, -4)} / USDT` : s;
}

/**
 * 봇이 다룰 수 있는 종목인가.
 *
 * **모르는 값을 기본값으로 바꾸지 않는다.** 조용히 BTC 로 바꿔 주면
 * 사용자는 SOL 봇을 켰다고 생각하는데 BTC 가 돈다.
 */
export function isPaperBotSymbol(v: unknown): v is PaperBotSymbol {
  return typeof v === 'string'
    && (PAPER_BOT_SYMBOLS as readonly string[]).includes(v);
}

/**
 * DB 가 아직 지키는 **모양** 규칙과 같은 식.
 *
 * 마이그레이션의 `CHECK (symbol ~ '^[A-Z0-9]{2,20}$')` 와 같은 뜻이다.
 * 두 곳에 적는 것이 아니라, 시험이 이 둘을 **대조한다**
 * (`paperSymbols.test.ts`) — 한쪽만 바뀌면 빨개진다.
 */
export const PAPER_BOT_SYMBOL_SHAPE = /^[A-Z0-9]{2,20}$/;
