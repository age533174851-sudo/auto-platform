// src/lib/strategies/userStrategyPlan.ts
//
// **사용자가 전략 빌더에서 만든 전략 하나를, 모의 장부에서 실행할지
// 정한다.** 주문은 내지 않는다 — 무엇을 할지만 답한다.
//
// 왜 이 파일이 따로 있는가
// ────────────────────────
// 지금 사용자 전략을 돌리는 것은 브라우저뿐이다(`AutoTradeEngine.tsx`).
// 탭을 닫으면 멈춘다. 서버가 대신 돌리려면 "이 전략을 지금 넣을 것인가"를
// 판정하는 자리가 필요한데, 그 판정을 라우트 안에 적으면 화면과 서버가
// 각자 판단하게 되고 **언젠가 갈린다**(`CLAUDE.md` 의 자주 나는 고장 ②).
//
// 그래서 순수 함수로 한 곳에 둔다. 네트워크도 DB 도 보지 않는다.
//
// 이 파일이 지키는 것
// ───────────────────
//  · **못 읽은 값을 0 으로 쓰지 않는다.** 잔고를 못 읽었으면 진입하지 않는다
//  · **사용자가 적은 손절·익절·배율을 자동으로 낮추지 않는다**
//  · **장부 단위가 다른 금액을 환산해서 쓰지 않는다** (아래 참조)
//  · `mode` 가 paper 가 아니면 **여기서는 아무것도 하지 않는다**
import type { EvaluateAllResult } from '../autotrade/engine';

/** 모의 장부의 단위. 가정하지 않고 부르는 쪽이 넘긴다 */
export type LedgerCurrency = 'USDT';

export type UserPlanKind = 'OPEN' | 'SKIP' | 'BLOCKED';

/**
 * 왜 그렇게 정했는가. **짧은 코드**로 남겨 로그에서 셀 수 있게 한다.
 *
 * `SKIP` 은 "지금은 아니다"(다음에 될 수 있다), `BLOCKED` 는 "이 설정으로는
 * 안 된다"(사람이 고쳐야 한다)이다. 둘을 섞으면 화면에서 구분이 안 되고,
 * 사용자는 고치면 되는 것을 기다리며 앉아 있게 된다.
 */
export type UserPlanCode =
  | 'OPEN'
  | 'DISABLED' | 'CONDITIONS_NOT_MET' | 'MAX_OPEN' | 'ALREADY_OPEN'
  | 'NOT_PAPER' | 'UNSUPPORTED_CONDITION' | 'NO_CONDITION'
  | 'PRICE_UNKNOWN' | 'EQUITY_UNKNOWN' | 'OPEN_COUNT_UNKNOWN'
  | 'NO_STOP' | 'CURRENCY_MISMATCH' | 'AMOUNT_INVALID' | 'QTY_ZERO'
  | 'UNKNOWN_ACTION' | 'LEVERAGE_OVER_OWN_CAP';

export interface UserStrategyPlan {
  kind: UserPlanKind;
  code: UserPlanCode;
  reason: string;
  side?: 'LONG' | 'SHORT';
  quantity?: number;
  stopPrice?: number;
  takeProfit?: number;
  leverage?: number;
  /** 명목 금액(장부 단위). 사람이 "얼마짜리가 나갔나"를 볼 자리 */
  notionalUsd?: number;
}

/** `user_strategies` 한 줄에서 실행에 필요한 것만. jsonb 라 전부 unknown 으로 받는다 */
export interface UserStrategyRow {
  id?: unknown;
  name?: unknown;
  enabled?: unknown;
  mode?: unknown;
  action?: unknown;
  order?: { type?: unknown; amount?: unknown; currency?: unknown } | null;
  risk?: {
    takeProfitPct?: unknown; stopLossPct?: unknown; leverage?: unknown;
    useFixedRisk?: unknown; riskPerTradePct?: unknown; maxLeverage?: unknown;
  } | null;
}

export interface UserStrategyPlanInput {
  strategy: UserStrategyRow;
  /** `evaluateAll` 의 결과. 조건 판정을 여기서 다시 하지 않는다 */
  evaluation: Pick<EvaluateAllResult,
    'allPass' | 'passCount' | 'neverPasses' | 'unsupported' | 'dataMissing' | 'details'>;
  markPrice: unknown;
  /** 가용 잔고(장부 단위). **못 읽었으면 `null`** — 0 으로 넘기지 않는다 */
  availableUsd: unknown;
  /** 지금 열려 있는 포지션 수. **못 셌으면 `null`** */
  openCount: unknown;
  /** 같은 종목이 이미 열려 있는가. **모르면 `null`** */
  sameSymbolOpen: unknown;
  maxOpenPositions: unknown;
  ledgerCurrency: LedgerCurrency;
}

/** 유한한 양수만 숫자로 친다. `null`·`''`·`NaN`·음수는 "모름"이다 */
function pos(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
/** 유한한 수(0 허용) */
function fin(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const skip = (code: UserPlanCode, reason: string): UserStrategyPlan =>
  ({ kind: 'SKIP', code, reason });
const block = (code: UserPlanCode, reason: string): UserStrategyPlan =>
  ({ kind: 'BLOCKED', code, reason });

/**
 * 넣을 것인가.
 *
 * 순서가 중요하다. **막는 이유를 먼저** 본다 — 조건이 맞았는데 잔고를
 * 못 읽은 것과, 조건이 안 맞은 것은 전혀 다른 상태다.
 */
export function planUserStrategyEntry(i: UserStrategyPlanInput): UserStrategyPlan {
  const s = i.strategy ?? {};
  const name = String(s.name ?? s.id ?? '이름 없는 전략');

  // ── 1. 켜져 있는가 ───────────────────────────────────────────
  if (s.enabled !== true) {
    return skip('DISABLED', `'${name}' 은 꺼져 있습니다`);
  }

  // ── 2. 모의 장부 전략인가 ────────────────────────────────────
  //
  // **여기서 실거래를 열지 않는다.** `mode` 가 paper 가 아닌 전략은 이
  // 경로가 다루지 않는다 — 조용히 모의로 바꿔 돌리지도 않는다.
  const mode = String(s.mode ?? '').toLowerCase();
  if (mode !== 'paper') {
    return block('NOT_PAPER',
      `'${name}' 의 모드가 '${mode || '(비어 있음)'}' 입니다 — 이 경로는 모의(paper) 전략만 실행합니다`);
  }

  // ── 3. 조건 판정 ─────────────────────────────────────────────
  const ev = i.evaluation;
  if (!ev || !Array.isArray(ev.details)) {
    return block('NO_CONDITION', `'${name}' 의 조건 판정 결과가 없습니다`);
  }
  if (ev.details.length === 0) {
    return block('NO_CONDITION', `'${name}' 에 조건이 하나도 없습니다 — 영원히 걸리지 않습니다`);
  }
  // 엔진이 모르는 조건이 섞여 있으면 **기다려도 안 걸린다.** 사람이 고쳐야 한다.
  const unsupported = ev.unsupported ?? [];
  if (ev.neverPasses && unsupported.length > 0) {
    return block('UNSUPPORTED_CONDITION',
      `'${name}' 은 지금 설정으로는 걸리지 않습니다 — 평가기가 모르는 조건: ${unsupported.join(', ')}`);
  }
  if (!ev.allPass) {
    const miss = ev.dataMissing ?? [];
    return skip('CONDITIONS_NOT_MET',
      `조건 ${ev.passCount}/${ev.details.length} 통과`
      + (miss.length ? ` · 봉 부족으로 못 본 지표: ${miss.join(', ')}` : ''));
  }

  // ── 4. 자리가 있는가 ─────────────────────────────────────────
  //
  // **못 센 것을 0 으로 쓰지 않는다.** `Number(null) === 0` 이라, 조회가
  // 실패했는데 "0개 열려 있음"으로 읽히면 자리가 꽉 찬 계좌에 또 넣는다.
  const openCount = fin(i.openCount);
  if (openCount == null || openCount < 0) {
    return block('OPEN_COUNT_UNKNOWN',
      '지금 열려 있는 포지션 수를 확인하지 못했습니다 — 모르는 채로 넣지 않습니다');
  }
  const maxOpen = pos(i.maxOpenPositions);
  if (maxOpen == null) {
    return block('OPEN_COUNT_UNKNOWN', '동시 보유 한도를 확인하지 못했습니다');
  }
  if (openCount >= maxOpen) {
    return skip('MAX_OPEN', `이미 ${openCount}개 열려 있습니다 (최대 ${maxOpen})`);
  }
  // 같은 종목 중복도 모르면 넣지 않는다.
  if (i.sameSymbolOpen == null) {
    return block('OPEN_COUNT_UNKNOWN', '같은 종목이 이미 열려 있는지 확인하지 못했습니다');
  }
  if (i.sameSymbolOpen === true) {
    return skip('ALREADY_OPEN', '같은 종목이 이미 열려 있습니다');
  }

  // ── 5. 값을 읽었는가 ─────────────────────────────────────────
  const price = pos(i.markPrice);
  if (price == null) {
    return block('PRICE_UNKNOWN', '시세를 확인하지 못했습니다 — 지어낸 가격으로 체결하지 않습니다');
  }
  const avail = pos(i.availableUsd);
  if (avail == null) {
    return block('EQUITY_UNKNOWN',
      `가용 잔고를 확인하지 못했습니다 — 0 으로 보지 않고 넣지 않습니다`);
  }

  // ── 6. 손절이 있는가 ─────────────────────────────────────────
  //
  // 모의 장부도 손절 필수다(`/api/paper/order`). 사용자가 안 적었으면
  // **대신 정해 주지 않는다** — 그건 그 사람의 전략을 바꾸는 것이다.
  const risk = s.risk ?? {};
  const stopPct = pos(risk.stopLossPct);
  if (stopPct == null) {
    return block('NO_STOP',
      `'${name}' 에 손절(%)이 없습니다 — 모의 주문도 손절이 필수입니다. 대신 정해 주지 않습니다`);
  }
  const tpPct = pos(risk.takeProfitPct);

  // ── 7. 방향 ──────────────────────────────────────────────────
  const action = String(s.action ?? '').toLowerCase();
  const side: 'LONG' | 'SHORT' | null =
    action === 'buy' ? 'LONG' : action === 'sell' ? 'SHORT' : null;
  if (!side) {
    return block('UNKNOWN_ACTION', `'${name}' 의 매매 방향이 '${action || '(비어 있음)'}' 입니다`);
  }

  // ── 8. 배율 — 사용자가 적은 값을 낮추지 않는다 ───────────────
  const leverage = pos(risk.leverage) ?? 1;
  const ownCap = pos(risk.maxLeverage);
  if (ownCap != null && leverage > ownCap) {
    // 사용자가 **스스로 적은** 상한을 넘는다. 조용히 깎지 않고 말한다 —
    // 어느 쪽이 그 사람의 뜻인지는 그 사람만 안다.
    return block('LEVERAGE_OVER_OWN_CAP',
      `'${name}' 의 배율 ${leverage}배가 직접 적어 둔 상한 ${ownCap}배를 넘습니다`
      + ' — 임의로 낮추지 않습니다. 둘 중 하나를 고쳐 주세요');
  }

  // ── 9. 수량 ──────────────────────────────────────────────────
  const stopDist = price * (stopPct / 100);
  if (!(stopDist > 0)) {
    return block('NO_STOP', '손절 폭이 0 입니다');
  }

  let quantity: number;
  let sizing: string;

  const useFixedRisk = risk.useFixedRisk === true;
  const riskPct = pos(risk.riskPerTradePct);
  if (useFixedRisk) {
    if (riskPct == null) {
      return block('AMOUNT_INVALID',
        `'${name}' 이 고정 리스크 방식인데 1회 위험(%)이 없습니다`);
    }
    // 걸 돈 ÷ 손절까지의 거리. 배율로 곱해 최대치를 잡지 않는다.
    quantity = (avail * (riskPct / 100)) / stopDist;
    sizing = `위험 ${riskPct}% · 손절 ${stopPct}%`;
  } else {
    // ★ 통화가 다르면 환산하지 않는다
    // ──────────────────────────────
    // 전략 빌더의 기본 주문 금액은 `{ amount: 100000, currency: 'KRW' }`
    // 이고, 모의 장부(`paper_accounts`·`paper_positions`)의 단위는
    // **USDT** 다. 100000 을 그대로 명목금액으로 쓰면 1,300배쯤 큰
    // 포지션이 열린다.
    //
    // 환율을 여기서 지어내지 않는다. `CLAUDE.md`:
    // "MOCK / TESTNET / LIVE의 장부와 자산을 절대 합산하지 않는다."
    const ord = s.order ?? {};
    const cur = String(ord.currency ?? '').toUpperCase();
    const amount = pos(ord.amount);
    if (amount == null) {
      return block('AMOUNT_INVALID', `'${name}' 의 주문 금액이 유효하지 않습니다 (${String(ord.amount)})`);
    }
    const ledger = String(i.ledgerCurrency ?? '').toUpperCase();
    // USDT 장부에 USD 로 적은 금액은 같은 단위로 본다 — 둘 다 달러다.
    const sameUnit = cur === ledger || (ledger === 'USDT' && cur === 'USD');
    if (!sameUnit) {
      return block('CURRENCY_MISMATCH',
        `'${name}' 의 주문 금액이 ${amount.toLocaleString()} ${cur || '(단위 없음)'} 인데`
        + ` 모의 장부의 단위는 ${ledger} 입니다 — 환율을 임의로 적용하지 않습니다.`
        + ` 주문 금액을 ${ledger} 로 적거나 '고정 리스크' 방식을 켜 주세요`);
    }
    quantity = amount / price;
    sizing = `주문 금액 ${amount} ${ledger}`;
  }

  // 증거금 상한도 지킨다 — 위험 기준 수량이 잔고로 감당 못 하면 줄인다.
  const maxQtyByMargin = (avail * leverage) / price;
  let capped = false;
  if (quantity > maxQtyByMargin) { quantity = maxQtyByMargin; capped = true; }

  quantity = Number(quantity.toFixed(6));
  if (!(quantity > 0)) {
    return block('QTY_ZERO',
      `주문 수량이 0 입니다 (가용 ${avail.toFixed(2)} · 시세 ${price})`);
  }

  // ── 10. 손절·익절 가격 ───────────────────────────────────────
  const stopPrice = side === 'LONG'
    ? price * (1 - stopPct / 100)
    : price * (1 + stopPct / 100);
  const takeProfit = tpPct == null ? undefined
    : (side === 'LONG' ? price * (1 + tpPct / 100) : price * (1 - tpPct / 100));

  return {
    kind: 'OPEN',
    code: 'OPEN',
    side,
    quantity,
    stopPrice: Number(stopPrice.toFixed(8)),
    takeProfit: takeProfit == null ? undefined : Number(takeProfit.toFixed(8)),
    leverage,
    notionalUsd: Number((quantity * price).toFixed(2)),
    reason: `'${name}' 조건 ${ev.passCount}/${ev.details.length} 충족 — ${side} 진입`
          + ` (${sizing}${capped ? ' · 증거금 상한으로 수량 축소' : ''})`,
  };
}
