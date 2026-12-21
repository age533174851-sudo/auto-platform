// Bybit API Adapter (server-side only)
// Docs: https://bybit-exchange.github.io/docs/v5/
import { createHmac } from 'crypto';
import { parseLossless } from './losslessJson';
import { exchangeBalanceIsConfirmedEmpty, exchangeBalanceTotal } from './types';
import type { TestResult, ExchangeBalance } from './types';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

const BASE = 'https://api.bybit.com';

function sign(payload: string, secret: string, ts: string, recvWindow: string): string {
  return createHmac('sha256', secret).update(ts + payload + recvWindow).digest('hex');
}

async function bbFetch(path: string, key: string, secret: string, params: Record<string,string> = {}) {
  const ts  = Date.now().toString();
  const rw  = '5000';
  const qs  = new URLSearchParams(params).toString();
  const sig = sign(qs, secret, ts, rw);

  const r = await fetch(`${BASE}${path}?${qs}`, {
    headers: {
      'X-BAPI-API-KEY':     key,
      'X-BAPI-TIMESTAMP':   ts,
      'X-BAPI-RECV-WINDOW': rw,
      'X-BAPI-SIGN':        sig,
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = parseLossless(await r.text());
  if (data.retCode !== 0) throw new Error(data.retMsg || 'Bybit error');
  return data.result;
}

export async function testBybit(key: string, secret: string): Promise<TestResult> {
  const t0 = Date.now();
  try {
    const result = await bbFetch('/v5/account/wallet-balance', key, secret, { accountType: 'UNIFIED' });
    const list = result?.list?.[0]?.coin || [];
    const balances: ExchangeBalance[] = list
      .map(rowOf)
      .filter((b: ExchangeBalance) => !exchangeBalanceIsConfirmedEmpty(b))
      .slice(0, 20);
    return { success: true, message: `연결 성공 · ${balances.length}개 자산`, balances,
      permissions: { read: true, trading: false, withdrawal: false }, latencyMs: Date.now()-t0 };
  } catch (e: any) {
    return { success: false, message: e.message || 'Bybit 연결 실패' };
  }
}

/**
 * 잔고 한 줄을 읽는 **정본**. 연결 시험과 잔고 조회가 같은 응답을
 * 같게 읽어야 한다 — 예전에는 `testBybit`이 `availableToWithdraw`를
 * 못 읽으면 `availableToBorrow`로 넘어갔고 `getBalancesBybit`은
 * 그냥 `'0'`을 썼다. **같은 응답에서 「사용 가능 1200」과
 * 「사용 가능 0」이 둘 다 나왔다.**
 *
 * UNIFIED 계좌는 `availableToWithdraw`를 빈 문자열로 보낼 수 있다.
 * 빈 칸은 「0」이 아니라 「모른다」다.
 */
function rowOf(c: any): ExchangeBalance {
  const free = positionAmountOrNull(c?.availableToWithdraw) ?? positionAmountOrNull(c?.availableToBorrow);
  const locked = positionAmountOrNull(c?.locked);
  // equity가 잔고 합계다. 없으면 합계를 모르는 것이지 0이 아니다.
  const total = positionAmountOrNull(c?.equity) ?? exchangeBalanceTotal(free, locked);
  return { currency: String(c?.coin ?? ''), free, locked, total };
}

export async function getBalancesBybit(key: string, secret: string): Promise<ExchangeBalance[]> {
  const result = await bbFetch('/v5/account/wallet-balance', key, secret, { accountType: 'UNIFIED' });
  return (result?.list?.[0]?.coin || [])
    .map(rowOf)
    .filter((b: ExchangeBalance) => !exchangeBalanceIsConfirmedEmpty(b));
}
