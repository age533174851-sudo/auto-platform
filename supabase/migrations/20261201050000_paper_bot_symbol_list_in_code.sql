-- 20261201050000 — 모의 봇 종목 목록을 코드로 옮긴다
-- ════════════════════════════════════════════════════════════
--
-- **지금 고장 나 있다.** 모의 봇 화면에서 SOL 을 고르면 저장되지 않는다.
--
--   화면 드롭다운            BTC · ETH · SOL     (PaperAutomationControl)
--   앱 검증                  BTC · ETH · SOL     (paperAutomation.ts:179)
--   이 표의 CHECK            BTC · ETH           (099)
--
-- #658 이 화면과 앱 검증에 SOL 을 더했는데 CHECK 는 그대로였다. 그래서
-- `paper_auto_control` RPC 가 CHECK 위반으로 실패하고, 라우트는 409 로
-- "기본 모의 계좌를 먼저 시작하고 다시 시도하세요" 라고 답한다 —
-- 계좌 문제가 아닌데 계좌를 고치라고 한다.
--
-- 실제 PostgreSQL 16 에서 재현한 오류:
--
--   ERROR:  new row for relation "paper_automation_settings" violates
--           check constraint "paper_automation_settings_symbol_check"
--
-- 왜 값 목록을 지우는가
-- ─────────────────────
-- 값 목록을 CHECK 에 박아 두면 종목 하나를 더하는 데 마이그레이션이
-- 필요하다. 코드는 배포로, CHECK 는 마이그레이션으로 바뀌니 **둘은 다른
-- 시계로 움직이고 언젠가 갈린다.** 실제로 갈렸다.
--
-- 그래서 어떤 종목을 다룰지는 `src/lib/engine/paperSymbols.ts` 하나가
-- 정하고, 표에는 **모양 검사만** 남긴다. 쓰레기는 여전히 막는다:
--
--   'SOLUSDT'   들어감        'sol usdt'  거절
--   'XRPUSDT'   들어감        ''          거절
--
-- 이 변경은 종목을 늘리지 않는다. **DB 가 코드와 다르게 말하던 것을
-- 멈출 뿐이다.** 늘리는 것은 이제 코드 한 줄이다.
--
-- 되돌리기: 이 파일의 ADD 를 지우고 099 의 값 CHECK 를 다시 넣으면 된다.
-- 그러면 SOL 봇을 쓰던 줄이 **남아 있는 채로** 규칙만 어긋나므로,
-- 되돌릴 때는 그 줄부터 확인해야 한다.

ALTER TABLE public.paper_automation_settings
  DROP CONSTRAINT IF EXISTS paper_automation_settings_symbol_check;

ALTER TABLE public.paper_automation_settings
  DROP CONSTRAINT IF EXISTS paper_automation_settings_symbol_shape;

ALTER TABLE public.paper_automation_settings
  ADD CONSTRAINT paper_automation_settings_symbol_shape
  CHECK (symbol ~ '^[A-Z0-9]{2,20}$');
