// src/lib/risk/killTargets.ts
//
// **줄일 대상을 만드는 자리. 라우트 안에 있으면 테스트가 못 본다.**
//
// 실제로 이렇게 틀렸다
// ────────────────────
// 라우트가 거래소 포지션을 읽어 놓고 수량을 이렇게 꺼냈다:
//
//     qty: Math.abs(Number(p.qty ?? p.positionAmt ?? 0))
//
// 그런데 `futuresListPositions()`가 돌려주는 `ExecPosition`의 수량 칸은
// **`amount`**다. `qty`도 `positionAmt`도 없다. 그래서 **포지션이 둘
// 있어도 전부 0으로 떨어져 걸러지고**, `live = []` → 대상 0건 →
// `VERIFIED_EMPTY` → "줄일 포지션 없음(거래소 확인)" → 완료.
//
// **읽기는 성공했는데 아무것도 안 줄이고 성공이라고 답한다.**
// REDUCE_RISK에서 이건 "절반으로 줄였다"는 말이 통째로 거짓이 되는 것이다.
//
// 순수 판정 테스트(`discoveryVerdict({ targetCount: 2 })`)는 이걸 못 잡는다.
// 숫자를 손으로 넣기 때문이다. **거래소가 실제로 주는 모양**으로
// 시작해서 대상까지 만들어 봐야 잡힌다 — 그래서 이 파일이 있다.
import type { LevelSpec } from './emergencyLevel';
import { closeTargets } from './emergencyLevel';
import { discoveryVerdict, type DiscoveryVerdict } from './killSwitchTruth';
import { toGateContract } from '@/lib/exchanges/gatePlan';

/**
 * **같은 종목인지 가리는 열쇠.** 표기만 다른 이름을 같은 열쇠로 접는다.
 *
 * `futuresListPositions()`는 Gate 줄의 symbol에 계약 이름(`BTC_USDT`)을
 * 그대로 싣고, 장부(`live_orders.symbol`)에는 주문 계획의 심볼(`BTCUSDT`)이
 * 적힌다. 문자열로 비교하면 **봇이 연 Gate 포지션이 하나도 안 잡혀**
 * CLOSE_AUTOMATED가 아무것도 안 닫고 "자동매매가 연 열린 포지션이
 * 없었습니다"로 끝났다.
 *
 * 이름 변환 규칙은 `toGateContract` 한 곳에만 있다 — 여기서 `_`를 직접
 * 지우지 않는다. 비교에만 쓰고, 닫기에는 거래소가 준 이름을 그대로 넘긴다.
 */
const symbolKey = (s: string): string => toGateContract(s);

/** `futuresListPositions()`가 주는 모양 중 여기서 쓰는 것만 */
export interface PositionLike {
  symbol: string;
  /** **기초자산 수량(절대값).** ExecPosition의 칸 이름이 이것이다 */
  amount: number | null;
  side?: 'LONG' | 'SHORT';
}

export interface LivePosition { symbol: string; qty: number }

/**
 * 거래소 포지션 → 대상 후보.
 *
 * **`amount`만 읽는다.** 다른 이름으로 넘어오면 그건 다른 모양이고,
 * 조용히 0으로 만들지 않고 그냥 안 잡힌다 — 그리고 그 사실은 개수로
 * 드러난다(`positionsRead`는 true인데 후보가 0이면 이상한 것이다).
 */
export function liveFromPositions(positions: PositionLike[] | null | undefined): LivePosition[] {
  if (!Array.isArray(positions)) return [];
  const out: LivePosition[] = [];
  for (const p of positions) {
    const symbol = String(p?.symbol || '').toUpperCase();
    if (!symbol) continue;
    const n = Number(p?.amount);
    if (!Number.isFinite(n)) continue;
    const qty = Math.abs(n);
    if (qty <= 0) continue;
    out.push({ symbol, qty });
  }
  return out;
}

/**
 * 줄은 있는데 **수량을 못 읽은** 포지션의 심볼.
 *
 * `futuresListPositions()`의 줄은 전부 0이 아닌 포지션이다 — Gate는
 * size 0을 거르고, Binance도 0을 거르되 못 읽은 positionAmt는 일부러
 * 줄로 남긴다. 그래서 `amount`가 null·NaN인 줄은 "포지션 아님"이 아니라
 * **"수량을 모르는 열린 포지션"**이다. `liveFromPositions`는 그것을
 * 대상에서 빼므로(수량 없이 줄일 수 없다), 뺀 사실을 여기서 센다.
 */
export function unreadableSymbols(positions: PositionLike[] | null | undefined): string[] {
  if (!Array.isArray(positions)) return [];
  const out: string[] = [];
  for (const p of positions) {
    const symbol = String(p?.symbol || '').toUpperCase();
    if (!symbol) continue;
    const a = p?.amount;
    if (a == null || !Number.isFinite(Number(a))) out.push(symbol);
  }
  return out;
}

export interface TargetPlan {
  live: LivePosition[];
  targets: Array<{ symbol: string; qty: number | null; reason: string }>;
  discovery: DiscoveryVerdict;
  note: string;
}

/**
 * 대상을 만든다. **거래소 포지션에서 시작한다.**
 *
 * 장부(`live_orders`)는 "어느 것이 봇의 것인가"를 가릴 때만 쓴다 —
 * 무엇이 열려 있는지는 거래소가 답할 일이다. 예전에는 후보 자체를
 * 장부에서 만들어서, 장부에 줄이 없으면 거래소에 포지션이 있어도
 * 아무것도 줄이지 않았다.
 */
export function targetPlan(i: {
  spec: LevelSpec | null | undefined;
  positions: PositionLike[] | null;
  /** 거래소 포지션 목록을 읽었는가 */
  positionsRead: boolean;
  /** live_orders를 읽었는가 */
  ledgerRead: boolean;
  /** 봇이 연 심볼 */
  autoSymbols: Set<string>;
}): TargetPlan {
  const live = liveFromPositions(i.positions);
  // 장부 심볼을 열쇠로 접고, 그 열쇠에 맞는 **거래소 줄의 이름**으로
  // 봇 집합을 다시 만든다. `closeTargets`는 그 이름 그대로 비교한다.
  const autoKeys = new Set([...(i.autoSymbols ?? [])].map(symbolKey));
  const isAuto = (s: string) => autoKeys.has(symbolKey(s));
  const autoLive = new Set(live.map(l => l.symbol).filter(isAuto));
  const plan = closeTargets(i.spec as any, live as any, autoLive);
  const targets = (plan.targets || []) as TargetPlan['targets'];
  // 자동매매 것만 닫는 단계면 손매매 줄은 원래 대상이 아니다.
  const unreadable = unreadableSymbols(i.positions)
    .filter(s => !i.spec?.automatedOnly || isAuto(s));
  return {
    live,
    targets,
    note: plan.note || '',
    discovery: discoveryVerdict({
      spec: i.spec ? { closePct: i.spec.closePct, automatedOnly: i.spec.automatedOnly } : null,
      positionsRead: i.positionsRead,
      ledgerRead: i.ledgerRead,
      targetCount: targets.length,
      unreadableCount: unreadable.length,
    }),
  };
}

export interface ClosedRecord {
  symbol: string; ok: boolean; message: string;
  before: number | null; after: number | null; closePct: number;
}

/**
 * 대상마다 실제로 닫고 **다시 읽어 확인한다.**
 *
 * 접수는 체결이 아니다. `r.success`만 모으면 "주문을 넣었다"까지이고,
 * 실제로 줄었는지는 포지션을 다시 읽어야 안다.
 *
 * 라우트에 있던 루프를 그대로 옮겼다 — **닫기가 몇 번 불렸는지**를
 * 테스트가 셀 수 있어야 하기 때문이다.
 */
export async function runTargetedCloses(i: {
  targets: Array<{ symbol: string }>;
  live: LivePosition[];
  closePct: number;
  close: (symbol: string, pct: number) => Promise<{ success: boolean; message: string }>;
  readBack: (symbol: string) => Promise<number | null>;
}): Promise<ClosedRecord[]> {
  const out: ClosedRecord[] = [];
  for (const t of i.targets) {
    const before = i.live.find(l => l.symbol === t.symbol)?.qty ?? null;
    const r = await i.close(t.symbol, i.closePct);
    // 못 읽으면 null이다 — 0으로 적으면 "닫혔다"가 사실이 된다.
    let after: number | null = null;
    if (r.success) {
      try {
        const a = await i.readBack(t.symbol);
        after = a == null || !Number.isFinite(Number(a)) ? null : Math.abs(Number(a));
      } catch { after = null; }
    }
    out.push({
      symbol: t.symbol, ok: !!r.success, message: r.message,
      before, after, closePct: i.closePct,
    });
  }
  return out;
}
