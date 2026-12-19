// src/lib/engine/paperSymbols.test.ts
//
// **모의 봇 종목 목록이 네 곳에 있었고 둘이 갈라져 있었다.**
//
// 실제 PostgreSQL 16 에서 재현한 고장 (099 의 CHECK 를 그대로 만든 표):
//
//     BTCUSDT  ○ 들어감
//     ETHUSDT  ○ 들어감
//     SOLUSDT  ✗ ERROR: new row for relation "paper_automation_settings"
//                violates check constraint "paper_automation_settings_symbol_check"
//
// 화면과 앱 검증은 SOL 을 받는데 표가 거절한다. 그래서 사용자는 409
// "기본 모의 계좌를 먼저 시작하세요"를 본다 — 계좌 문제가 아닌데.
//
// 이 시험이 지키는 것은 "SOL 이 된다"가 아니라 **"코드와 표가 같은 말을
// 한다"** 이다. 한쪽만 바뀌면 빨개진다.
import { test, eq, assert } from '../../test/harness';
import {
  PAPER_BOT_SYMBOLS, PAPER_BOT_SYMBOL_SHAPE, isPaperBotSymbol, paperBotSymbolLabel,
} from './paperSymbols';
import { parsePaperAutomationControl } from './paperAutomation';

// SQL 과의 대조는 여기서 못 한다 — 이 하네스는 `src` 만 임시 폴더로
// 복사하므로 `supabase/migrations` 가 보이지 않는다. 그 대조는
// 저장소 루트에서 도는 `scripts/test-paper-symbol-contract.mjs` 가 한다.

export function runPaperSymbolsTests() {
  console.log('[모의 봇 종목 — 코드와 표가 같은 말을 하는가]');



  test('★ 허용 종목이 전부 모양 검사를 통과한다', () => {
    // 이걸 안 지키면 고장이 **반대 방향으로** 재현된다 — 코드는 받는데
    // 표가 거절한다.
    for (const s of PAPER_BOT_SYMBOLS) {
      assert(PAPER_BOT_SYMBOL_SHAPE.test(s), `${s} 가 표의 모양 검사에 걸린다`);
    }
  });

  test('★ 모양 검사는 쓰레기를 여전히 막는다 (대조군)', () => {
    // PostgreSQL 에서 직접 확인한 것과 같은 입력들.
    for (const bad of ['sol usdt', '', '   ', 'btcusdt', 'SOL-USDT', 'A', 'X'.repeat(21), "'; drop table"]) {
      assert(!PAPER_BOT_SYMBOL_SHAPE.test(bad), `'${bad}' 가 통과했다`);
    }
  });

  test('모르는 종목을 기본값으로 바꿔 주지 않는다', () => {
    eq(isPaperBotSymbol('BTCUSDT'), true);
    eq(isPaperBotSymbol('SOLUSDT'), true);
    eq(isPaperBotSymbol('XRPUSDT'), false);   // 아직 목록에 없다
    eq(isPaperBotSymbol('btcusdt'), false);   // 소문자는 다른 값이다
    eq(isPaperBotSymbol(null), false);
    eq(isPaperBotSymbol(undefined), false);
    eq(isPaperBotSymbol(123), false);
    eq(isPaperBotSymbol(['BTCUSDT']), false);
  });

  test('★ 봇 켜기 검증이 목록을 그대로 쓴다 (사본을 들고 있지 않다)', () => {
    const base = { action: 'start', botId: 'btcusdt-trend-follow', interval: 60 };
    for (const sym of PAPER_BOT_SYMBOLS) {
      const r = parsePaperAutomationControl({ ...base, symbol: sym } as any);
      assert(r != null, `${sym} 가 거절됐다 — 목록이 또 갈라졌다`);
      eq(r!.symbol, sym);
    }
    // 목록 밖은 거절한다. 조용히 BTC 로 바꾸지 않는다.
    eq(parsePaperAutomationControl({ ...base, symbol: 'XRPUSDT' } as any), null);
    eq(parsePaperAutomationControl({ ...base, symbol: 'btcusdt' } as any), null);
  });

  test('화면 이름은 종목에서 만든다 — 손으로 적지 않는다', () => {
    eq(paperBotSymbolLabel('BTCUSDT'), 'BTC / USDT');
    eq(paperBotSymbolLabel('SOLUSDT'), 'SOL / USDT');
    // USDT 로 끝나지 않으면 그대로 둔다 — 지어내지 않는다.
    eq(paperBotSymbolLabel('BTCFDUSD'), 'BTCFDUSD');
    eq(paperBotSymbolLabel('USDT'), 'USDT');
  });

  test('목록에 중복이 없고 전부 대문자다', () => {
    eq(new Set(PAPER_BOT_SYMBOLS).size, PAPER_BOT_SYMBOLS.length);
    for (const s of PAPER_BOT_SYMBOLS) eq(s, s.toUpperCase());
  });
}
