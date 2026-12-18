// src/lib/engine/riskContext.ts
// Risk Manager에 넘길 실계좌 상태를 모은다.
// 계좌 자산 / 가용 증거금 / 오늘 손익 / 사용자 한도 / 현재 열린 위험.
// 조회 실패 시에도 안전한 기본값으로 폴백하되, 그 사실을 notes에 남긴다.
import type { RiskConfig } from './riskManager';
import { defaultPaperAccountId } from './paperScope';

export interface RiskContext {
  config: RiskConfig;
  /**
   * 현재 열린 위험의 합 ($). **못 읽었으면 null이다 — 0이 아니다.**
   * 0은 '열린 위험 없음'으로 읽혀 전체 위험 한도가 언제나 통과한다.
   */
  currentOpenRisk: number | null;
  consecutiveLosses: number;   // Veto의 CONSECUTIVE_LOSSES 판정용    // 현재 열린 포지션들의 합산 위험액 ($)
  source: 'exchange' | 'paper' | 'fallback';
  warnings: string[];
}

// 한도 기본값 — 사용자가 risk_limits에 설정하지 않았을 때
//
// maxLeverage는 "절대 상한"이지 "적용 배율"이 아니다. 실제 배율은 이 값이
// 아니라 아래 세 단계가 순서대로 깎아서 정한다:
//   1) Expansion Mode — 시장 조건 점수와 과거 MAE로 상한을 낮춘다.
//      평가 근거(일봉·거래량 등)가 없으면 일반 모드 상한(기본 10배)까지만.
//   2) Risk Manager — 허용 손실액 ÷ 손절 거리로 포지션 크기를 정하고
//      거기서 배율을 역산한다. 배율은 입력이 아니라 결과다.
//   3) 청산 거리가 손절 거리의 1.3배 이하면 주문 자체를 거부한다.
//
// 이 값이 5였을 때는 Expansion이 43배를 허용해도 min(5, 43)=5가 되어
// Expansion Mode가 아무 역할도 하지 못했다. 상한을 열어 두고 위 세 단계가
// 실제 제한을 담당하게 한다.
const DEFAULTS = {
  maxLeverage: 100,
  riskPerTradePct: undefined as number | undefined,  // undefined면 전략군 기본 사용
  maxAccountRiskPct: 5,
  maxDailyLossPct: 3,
  maxNotionalPct: 300,
  feeRatePct: 0.1,
  slippagePct: 0.05,
};

// 계좌 조회 실패 시 쓰는 보수적 기본 자산 (실주문 전 단계이므로 시뮬 값)
const FALLBACK_EQUITY = 10000;

export async function buildRiskContext(
  sb: any,
  opts: {
    userId?: string | null; connectionId?: string | null; mode?: string;
    /**
     * 이 실행에만 적용하는 상한. 자동매매 예약 줄(`autotrade_schedules`)의
     * `leverage_cap`이 여기로 들어온다.
     *
     * **없으면(null/undefined) 안 건드린다** — 0으로 읽으면 배율 상한이 0이
     * 되어 주문이 통째로 막힌다. '정하지 않음'과 '0으로 정함'은 다르다.
     */
    leverageCap?: number | null;
    /** 1회 위험 비율(%). 예약 줄의 `risk_pct`. */
    riskPct?: number | null;
    /**
     * 1회 증거금 비율(%). 예약 줄의 `margin_pct`.
     *
     * **이 값이 없어서 100배가 안 나왔다.** 배율은 명목가 ÷ 증거금 예산으로
     * 역산되는데, 예산이 '가용 전액'이면 배율이 낮게 떨어진다. 계좌의 10%만
     * 증거금으로 묶으면 같은 명목가에서 배율이 열 배가 된다 —
     * 그게 "100배로 10%씩 10번"의 뜻이다.
     */
    marginPct?: number | null;
  }
): Promise<RiskContext> {
  const warnings: string[] = [];
  let accountEquity = FALLBACK_EQUITY;
  let availableMargin: number | undefined;
  let source: RiskContext['source'] = 'fallback';

  // ── 1) 사용자 한도 ──
  let limits = { ...DEFAULTS };
  /**
   * 명목가 상한을 **사용자가 직접 정했는가.**
   *
   * 기본값 300%와 사용자가 고른 300%는 다르다. 전자는 아무도 안 정한
   * 값이라 예약 설정과 어긋나면 예약 쪽을 따라야 하고, 후자는 사용자가
   * 그어 둔 선이라 함부로 올리면 안 된다.
   */
  let notionalPctFromUser = false;
  if (sb && opts.userId) {
    try {
      const { data } = await sb.from('risk_limits').select('*').eq('user_id', opts.userId).maybeSingle();
      if (data) {
        limits = {
          maxLeverage: Number(data.max_leverage) || DEFAULTS.maxLeverage,
          riskPerTradePct: data.risk_per_trade_pct != null ? Number(data.risk_per_trade_pct) : undefined,
          maxAccountRiskPct: Number(data.max_account_risk_pct) || DEFAULTS.maxAccountRiskPct,
          maxDailyLossPct: Number(data.max_daily_loss_pct) || DEFAULTS.maxDailyLossPct,
          maxNotionalPct: Number(data.max_notional_pct) || DEFAULTS.maxNotionalPct,
          feeRatePct: data.fee_rate_pct != null ? Number(data.fee_rate_pct) : DEFAULTS.feeRatePct,
          slippagePct: data.slippage_pct != null ? Number(data.slippage_pct) : DEFAULTS.slippagePct,
        };
        notionalPctFromUser = Number(data.max_notional_pct) > 0;
      } else {
        warnings.push('사용자 위험 한도 미설정 — 기본값 사용 (최대 5배, 일일 -3%)');
      }
    } catch {
      warnings.push('위험 한도 조회 실패 — 기본값 사용');
    }
  } else {
    warnings.push('사용자 미지정 — 기본 한도 사용');
  }

  // ── 1.5) 이 실행에만 적용하는 값 ──
  //
  // 화면(자동매매 카드)에서 '배율 상한'·'1회 위험'을 입력받아 예약 줄에
  // 저장한다. **그 값을 여기서 읽지 않으면 화면이 거짓말을 한다** — 100을
  // 넣고 저장까지 됐는데 엔진은 기본값으로 돈다. 실제로 그 상태였다.
  //
  // 못 읽는 값은 무시한다. NaN·0·음수를 그대로 넣으면 상한 0(주문 전면
  // 차단) 또는 위험 0%(수량 0)가 된다. 모르는 것을 유리하게도, 불리하게도
  // 읽지 않는다 — 안 건드리는 것이 맞다.
  // 사용자가 배율 상한을 명시했으면 **그것이 상한이다.**
  //
  // riskManager는 Expansion 평가가 없으면 일반 모드 상한(기본 10배)으로
  // 한 번 더 자른다. 안전한 기본값이지만, 화면에 100을 적었는데 10배가
  // 나가면 화면이 거짓말을 하는 것이다. 명시한 값을 그대로 상한으로 쓴다 —
  // 실제 배율은 여전히 손절 거리에서 역산되므로, 이건 '100배로 나간다'가
  // 아니라 '100배까지 허용한다'이다.
  let normalMaxLeverage: number | undefined;

  const capIn = opts.leverageCap;
  if (capIn != null) {
    const cap = Number(capIn);
    if (Number.isFinite(cap) && cap >= 1 && cap <= 125) {
      limits.maxLeverage = cap;
      normalMaxLeverage = cap;
      // 상한이지 적용 배율이 아니다. 실제 배율은 손절 거리에서 역산되고
      // 이 값에서 잘린다 — 화면에도 같은 말이 적혀 있다.
      warnings.push(`예약 설정의 배율 상한 ${cap}배 적용 (실제 배율은 손절 거리에서 역산)`);
    } else {
      warnings.push(`예약 설정의 배율 상한(${capIn})을 쓰지 못했습니다 — 1~125 범위가 아닙니다. 기본 상한 ${limits.maxLeverage}배로 돕니다`);
    }
  }
  const riskIn = opts.riskPct;
  if (riskIn != null) {
    const rp = Number(riskIn);
    if (Number.isFinite(rp) && rp > 0 && rp <= 100) {
      limits.riskPerTradePct = rp;
      warnings.push(`예약 설정의 1회 위험 ${rp}% 적용`);
    } else {
      warnings.push(`예약 설정의 1회 위험(${riskIn})을 쓰지 못했습니다 — 0 초과 100 이하가 아닙니다`);
    }
  }

  // ── 2) 계좌 자산 ──
  //
  // **모의는 모의 장부에서 읽는다.** 거래소 분기보다 먼저 갈라낸다 —
  // 뒤에 두면 연결이 우연히 붙어 있는 순간 모의 크기가 거래소 잔고에서
  // 나온다. 다른 장부의 사실로 이 장부의 주문을 만드는 것이다.
  //
  // 못 읽으면 폴백으로 채우지 않는다. 폴백 $10,000으로 크기를 정하면
  // 위험 한도가 전부 그 가짜 숫자의 비율이 된다.
  const isPaper = String(opts.mode || '').toUpperCase() === 'PAPER';
  /** 모의 자산을 실제로 확인했는가. 모의가 아니면 null */
  let paperEquityKnown: boolean | null = null;

  if (isPaper) {
    const { readPaperCapacity } = await import('./paperCapacity');
    const cap = await readPaperCapacity(sb, opts.userId);
    if (cap.known === true) {
      // 잔고 0도 확인된 사실이다 — 폴백으로 바꾸지 않는다.
      accountEquity = cap.balance;
      // 열린 포지션이 물고 있는 증거금을 예산에서 뺀다. `planPosition`이
      // `availableMargin ?? accountEquity`를 예산으로 쓰므로, 여기만 제대로
      // 넣으면 크기 공식을 새로 만들 필요가 없다.
      availableMargin = cap.available;
      source = 'paper';
      paperEquityKnown = true;
      warnings.push(
        `모의 계좌 자산 $${cap.balance.toFixed(2)} · 사용 중 증거금 $${cap.usedMargin.toFixed(2)}`
        + ` · 가용 $${cap.available.toFixed(2)}`);
    } else {
      paperEquityKnown = false;
      warnings.push(`${cap.reason} — 확인되지 않은 자산으로 포지션 크기를 정하지 않습니다`);
    }
  }

  // ── 실계좌 잔고 (연결이 있을 때만) ──
  if (!isPaper && sb && opts.connectionId) {
    try {
      const testnet = String(opts.mode || 'TESTNET').toUpperCase() !== 'LIVE';
      // 예전에는 여기서 `exchange`·`encrypted_secret` 칸을 골랐다. 둘 다
      // 존재하지 않는 칸이라 질의가 통째로 실패했고, error를 안 봤기 때문에
      // conn이 조용히 null이 됐다. 그래서 **연결이 멀쩡해도 잔고를 한 번도
      // 못 읽었고, 계좌 자산이 언제나 폴백 $10,000이었다** — 포지션 크기가
      // 전부 가짜 자산 기준으로 계산됐다는 뜻이다. 경고조차 없었다.
      const { loadConnection } = await import('../exchanges/connection');
      const { conn, error: connErr } = await loadConnection(sb, opts.connectionId, opts.userId);

      if (!conn) {
        warnings.push(`계좌 조회 불가 — ${connErr} (기본 자산 $${FALLBACK_EQUITY} 가정)`);
      } else {
        const key = conn.apiKey;
        const secret = conn.apiSecret;

        if (conn.exchange === 'binance') {
          const { getFuturesBalance } = await import('@/lib/exchanges/binanceFutures');
          const r: any = await getFuturesBalance(key, secret, testnet);
          // 이 함수는 실패를 던지지 않고 { success:false, message }로 돌려준다.
          // 성공 여부를 안 보면 '키가 틀렸다'와 '잔고가 0이다'가 똑같이
          // 폴백 $10,000으로 흘러간다.
          if (!r?.success) {
            warnings.push(`잔고 조회 실패 — ${r?.message || '이유 미상'} (기본 자산 $${FALLBACK_EQUITY} 가정)`);
          } else {
            const usdt = r.balances?.find((b: any) => b.asset === 'USDT');
            if (usdt) {
              accountEquity = Number(usdt.balance) || FALLBACK_EQUITY;
              availableMargin = Number(usdt.availableBalance);
              source = 'exchange';
            } else {
              // getFuturesBalance는 잔고 0인 자산을 목록에서 뺀다. 즉 여기는
              // **USDT 잔고가 0이라는 뜻**이다. 그걸 $10,000으로 읽으면 돈이
              // 없는 계좌로 포지션 크기를 계산하게 된다.
              warnings.push(`USDT 잔고가 0입니다 — 입금 전에는 진입할 수 없습니다 (기본 자산 $${FALLBACK_EQUITY} 가정)`);
            }
          }
        } else if (conn.exchange === 'gate') {
          const { getAccountGateFutures } = await import('@/lib/exchanges/gateFutures');
          const a: any = await getAccountGateFutures(key, secret, testnet);
          const total = Number(a?.total);
          // total을 못 읽었는데 source를 'exchange'로 적으면, 폴백
          // $10,000을 **거래소가 알려준 잔고**라고 말하는 것이 된다.
          if (Number.isFinite(total) && total > 0) {
            accountEquity = total;
            availableMargin = Number(a?.available);
            source = 'exchange';
          } else {
            warnings.push(`Gate 잔고를 읽지 못했습니다 — 기본 자산 $${FALLBACK_EQUITY} 가정`);
          }
        } else {
          warnings.push(`${conn.exchange} 연결로는 선물 잔고를 읽지 않습니다 — 기본 자산 $${FALLBACK_EQUITY} 가정`);
        }
      }
    } catch (e: any) {
      warnings.push(`계좌 조회 실패 — 기본 자산 $${FALLBACK_EQUITY} 가정 (${e?.message || e})`);
    }
  }

  // ── 3) 오늘 실현손익 (일일 손실 한도 판정용) ──
  //
  // **이 값이 틀리면 일일 손실 한도가 통째로 없는 것과 같다.**
  //
  // 여기는 원래 `orders` 표를 읽고 있었다. 그런 표는 없다 — 실주문은
  // `live_orders`, 청산 손익은 `daily_slot_uses`와 `paper_positions`에
  // 있다. supabase-js는 없는 표에 대해 던지지 않고 { data:null, error }를
  // 돌려주는데, 이 코드는 error를 안 봤다. 그래서 dailyPnl이 **언제나
  // 0**이었고, "오늘 -3% 넘으면 신규 진입 중단"이 한 번도 걸린 적이 없다.
  //
  // 0은 '오늘 안 잃었다'로 읽힌다. 못 읽은 것을 안 잃은 것으로 세면
  // 한도는 있는 척만 하는 장치가 된다.
  let dailyPnl = 0;
  // **못 읽었으면 0이 아니라 '모른다'다.** riskManager가 이 값을 보고
  // 한도를 평가할 수 있는지 없는지를 가른다.
  let dailyPnlKnown = false;
  if (sb && opts.userId) {
    const since = new Date(); since.setUTCHours(0, 0, 0, 0);
    const sinceIso = since.toISOString();
    const failed: string[] = [];
    let sum = 0;

    // 두 경로에서 온다. 실전·사다리는 슬롯 표, 모의는 모의 포지션 표.
    // 어느 한쪽이라도 못 읽으면 합계를 모르는 것이다 — 읽힌 쪽만 더해서
    // 아는 척하면 실제보다 손실이 작게 잡히고, 그건 한도를 느슨하게
    // 만드는 방향으로 틀린다.
    // ── **모의 손익을 실전 한도에 섞지 않는다** ──
    //
    // 처음엔 두 표를 항상 합쳤다. 그런데 모의는 연습이다 — 연습에서
    // 잃었다고 실전 진입이 막히면, 연습을 할수록 실전을 못 하게 된다.
    // 반대로 실전 손실이 모의 한도에 잡히면 연습조차 막힌다.
    //
    // 한도는 **그 돈이 실제로 오간 장부**에서만 계산한다.
    //   · 모의(PAPER)  → paper_positions
    //   · 그 외(실전·테스트넷) → daily_slot_uses
    const isPaperMode = String(opts.mode || '').toUpperCase() === 'PAPER';
    const sources: Array<{ table: string; column: string; timeCol: string }> = isPaperMode
      ? [{ table: 'paper_positions', column: 'realized_pnl', timeCol: 'closed_at' }]
      : [{ table: 'daily_slot_uses', column: 'realized_pnl', timeCol: 'closed_at' }];
    for (const s of sources) {
      try {
        const { data, error } = await sb
          .from(s.table)
          .select(s.column)
          .eq('user_id', opts.userId)
          .eq('status', 'closed')
          .gte(s.timeCol, sinceIso);
        if (error) { failed.push(`${s.table}: ${error.message}`); continue; }
        if (!Array.isArray(data)) { failed.push(`${s.table}: 응답이 배열이 아닙니다`); continue; }
        for (const r of data) {
          const v = Number((r as any)[s.column]);
          // 청산됐는데 손익이 비어 있으면 그 줄은 못 읽은 것이다.
          // 0으로 세면 손실 하나가 통째로 사라진다.
          if (!Number.isFinite(v)) { failed.push(`${s.table}: 손익이 비어 있는 줄이 있습니다`); break; }
          sum += v;
        }
      } catch (e: any) {
        failed.push(`${s.table}: ${e?.message || e}`);
      }
    }

    if (failed.length === 0) {
      dailyPnl = sum;
      dailyPnlKnown = true;
    } else {
      warnings.push(`오늘 실현손익을 확인하지 못했습니다 — 일일 손실 한도를 평가할 수 없습니다 (${failed.join(' / ')})`);
    }
  } else {
    warnings.push('사용자 미지정 — 오늘 실현손익을 확인할 수 없습니다');
  }

  // ── 4) 현재 열린 위험 (승인된 계획 중 아직 청산 안 된 것) ──
  //
  // **못 읽었으면 0이 아니라 null이다.** 예전에는 조회의 `error`를 안 보고
  // `Number(r.risk_amount) || 0`으로 더했다. 조회가 실패하거나 줄 하나가
  // 깨져도 열린 위험이 0(또는 덜 센 값)이 되어 `보유 + 신규 ≤ 한도`가
  // 통과했다 — 오늘 실현손익(위 3)과 같은 모양의 구멍이다.
  // riskManager.planPosition이 null을 받으면 OPEN_RISK_UNKNOWN으로 막는다.
  //
  // 사용자가 없으면 물어볼 장부가 없다 — 그때는 예전대로 0이다(그 경우
  // 일일 손실을 확인하지 못해 어차피 진입이 막힌다).
  let currentOpenRisk: number | null = 0;
  if (sb && opts.userId) {
    let why: string | null = null;
    try {
      const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const { data, error } = await sb
        .from('position_plans')
        .select('risk_amount')
        .eq('user_id', opts.userId)
        .eq('approved', true)
        .gte('created_at', since);
      if (error) why = `position_plans: ${error.message || '조회 오류'}`;
      else if (!Array.isArray(data)) why = 'position_plans: 응답이 배열이 아닙니다';
      else {
        let sum = 0;
        for (const r of data) {
          // 승인된 계획에는 riskManager가 언제나 risk_amount를 적는다.
          // 비어 있거나 수가 아니면 그 줄은 못 읽은 것이다.
          const raw = (r as any)?.risk_amount;
          const v = typeof raw === 'number' ? raw
            : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
          if (!Number.isFinite(v)) { why = 'position_plans: risk_amount를 읽지 못한 줄이 있습니다'; break; }
          sum += v;
        }
        if (why === null) currentOpenRisk = sum;
      }
    } catch (e: any) {
      why = `position_plans: ${e?.message || e}`;
    }
    if (why !== null) {
      currentOpenRisk = null;
      warnings.push(`현재 열린 위험을 확인하지 못했습니다 — 전체 위험 한도를 평가할 수 없습니다 (${why})`);
    }
  }

  // ── 연속 손실 (Veto 입력) ──
  let consecutiveLosses = 0;
  if (sb && opts.userId) {
    try {
      // **기본 계좌만** — 전용 계좌 손익이 연속손실 판정에 섞이면 안 된다.
      // 계좌를 못 정하면 질의하지 않는다(아래 `data`가 undefined로 남아
      // 0으로 세지 않는다).
      const acct = await defaultPaperAccountId(sb, opts.userId);
      const { data } = acct == null ? { data: null } : await sb.from('paper_positions')
        .select('realized_pnl').eq('user_id', opts.userId)
        .eq('paper_account_id', acct).eq('status', 'closed')
        .order('closed_at', { ascending: false }).limit(20);
      if (Array.isArray(data)) {
        for (const r of data) {
          if (Number(r.realized_pnl) < 0) consecutiveLosses++;
          else break;
        }
      }
    } catch { /* 없으면 0 */ }
  }

  /**
   * 이 모드의 **정본 자산을 실제로 확인했는가.**
   *
   * 모의는 모의 장부, 거래소 연결은 거래소가 정본이다. 연결도 모의도
   * 아니면(백테스트·시뮬레이터) 자기 자산을 자기가 아는 경우라 참이다 —
   * **확인할 대상이 없는 것과 확인에 실패한 것은 다르다.**
   */
  const equityConfirmed = isPaper
    ? paperEquityKnown === true
    : (opts.connectionId ? source === 'exchange' : true);

  // ── 1회 증거금 상한 ──
  //
  // 비율을 금액으로 바꾼다. **자산을 읽은 뒤에** 해야 한다 — 폴백
  // $10,000으로 계산하면 실제 계좌와 다른 금액이 상한이 된다.
  let maxMargin: number | undefined;
  const mIn = opts.marginPct;
  if (mIn != null) {
    const mp = Number(mIn);
    if (Number.isFinite(mp) && mp > 0 && mp <= 100) {
      maxMargin = accountEquity * (mp / 100);
      warnings.push(`1회 증거금 ${mp}% ($${maxMargin.toFixed(2)}) 적용 — 배율은 이 예산에서 역산됩니다`);
      // ── 성공 여부는 '거래소인가'가 아니라 '이 모드의 정본을 읽었는가'다 ──
      //
      // 예전에는 `source !== 'exchange'`로 봤다. 모의 자산을 정확히 읽어도
      // "거래소에서 읽지 못했다"고 적혔다 — 모의 계좌의 정본은 거래소가
      // 아니다.
      if (!equityConfirmed) {
        // 자산을 못 읽었으면 이 금액도 가짜다. 조용히 쓰면 실제 계좌와
        // 다른 크기로 주문이 나간다.
        warnings.push('계좌 자산을 확인하지 못해 위 증거금 금액은 가정값입니다');
      }
    } else {
      warnings.push(`예약 설정의 1회 증거금(${mIn})을 쓰지 못했습니다 — 0 초과 100 이하가 아닙니다`);
    }
  }

  // ── 명목가 상한과 배율 상한을 맞춘다 ──
  //
  // **여기서 100배가 30배로 잘리고 있었다.**
  //
  // 배율은 명목가 ÷ 증거금 예산으로 역산된다. 그런데 명목가에는 따로
  // 상한이 있고(기본 자산의 300%), 그게 증거금 상한보다 먼저 걸린다.
  //
  //   증거금 10% · 배율 상한 100배 → 필요한 명목가 = 자산의 1000%
  //   그런데 명목가 상한이 300% → 명목가가 잘림 → 역산 배율 30배
  //
  // 화면에는 100이 적혀 있고, 저장도 됐고, 에러도 안 난다. 그냥 30배가
  // 나간다. 이 저장소에서 제일 자주 나온 모양이다 — 된 줄 아는 것.
  //
  // 두 상한은 같은 것을 서로 다른 단위로 말한다. 어긋나면 맞춰야 한다.
  const capForNotional = Number(limits.maxLeverage);
  const mpOk = Number(opts.marginPct);
  if (Number.isFinite(mpOk) && mpOk > 0 && mpOk <= 100
      && Number.isFinite(capForNotional) && capForNotional > 0) {
    const needed = mpOk * capForNotional;          // 증거금 % × 배율 = 명목가 %
    if (needed > limits.maxNotionalPct) {
      if (notionalPctFromUser) {
        // **사용자가 그어 둔 선은 올리지 않는다.** 대신 그 선 때문에
        // 배율이 얼마까지만 나오는지 정확히 말한다.
        const effective = Math.floor(limits.maxNotionalPct / mpOk);
        warnings.push(
          `명목가 상한 ${limits.maxNotionalPct}%(직접 설정)이 배율보다 먼저 걸립니다 — `
          + `증거금 ${mpOk}%에서는 최대 ${effective}배까지만 나갑니다. `
          + `${capForNotional}배를 쓰려면 명목가 상한이 ${needed}% 이상이어야 합니다.`);
      } else {
        warnings.push(
          `명목가 상한을 ${limits.maxNotionalPct}% → ${needed}%로 올렸습니다 `
          + `(증거금 ${mpOk}% × 배율 상한 ${capForNotional}배). `
          + '기본값이 배율보다 먼저 걸려 있었습니다.');
        limits.maxNotionalPct = needed;
      }
    }
  }

  return {
    config: {
      accountEquity,
      availableMargin,
      maxMargin,
      normalMaxLeverage,
      dailyPnl,
      dailyPnlKnown,
      maxLeverage: limits.maxLeverage,
      riskPerTradePct: limits.riskPerTradePct,
      maxAccountRiskPct: limits.maxAccountRiskPct,
      maxDailyLossPct: limits.maxDailyLossPct,
      maxNotionalPct: limits.maxNotionalPct,
      // ── 계좌 자산을 실제로 읽었는가 ──
      //
      // planPosition이 false면 주문을 거부한다. 폴백 $10,000으로 포지션
      // 크기를 정하면 **위험 한도가 전부 틀린 값이 된다** — 일일 손실
      // 한도도, 명목가 상한도, 계좌 위험 상한도 전부 이 숫자의 비율이다.
      //
      // **연결이 없으면 막지 않는다.** 모의매매·백테스트는 거래소에 물어볼
      // 곳이 없고 자기 자산을 자기가 안다. 여기서 같이 막으면 실계좌를
      // 지키려다 연습 화면을 죽인다 — 확인할 대상이 없는 것과 확인에
      // 실패한 것은 다르다.
      equityKnown: equityConfirmed,
      feeRatePct: limits.feeRatePct,
      slippagePct: limits.slippagePct,
    },
    currentOpenRisk,
    consecutiveLosses,
    source,
    warnings,
  };
}
