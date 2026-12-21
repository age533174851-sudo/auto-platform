// Upbit API Adapter (server-side only)
// Docs: https://docs.upbit.com/
import { createHmac, createHash, randomUUID } from 'crypto';
import { parseLossless, parseErrorBody } from './losslessJson';
import { exchangeBalanceIsConfirmedEmpty, exchangeBalanceTotal } from './types';
import type { TestResult, ExchangeBalance } from './types';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

const BASE = 'https://api.upbit.com';

function makeJWT(key: string, secret: string): string {
  // Build JWT manually (no external dep)
  const header  = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    access_key: key,
    nonce: randomUUID(),
  })).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

async function upbitFetch(path: string, key: string, secret: string) {
  const token = makeJWT(key, secret);
  const r = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) {
    const err = parseErrorBody(await r.text());
    throw new Error(err.error?.message || `HTTP ${r.status}`);
  }
  return parseLossless(await r.text());
}

export async function testUpbit(key: string, secret: string): Promise<TestResult> {
  const t0 = Date.now();
  try {
    const data = await upbitFetch('/v1/accounts', key, secret);
    const balances: ExchangeBalance[] = (Array.isArray(data) ? data : [])
      .map(rowOf)
      .filter((b: ExchangeBalance) => !exchangeBalanceIsConfirmedEmpty(b))
      .slice(0, 20);
    return {
      success: true, message: `연결 성공 · ${balances.length}개 자산`, balances,
      permissions: { read: true, trading: false, withdrawal: false },
      latencyMs: Date.now()-t0,
    };
  } catch (e: any) {
    return { success: false, message: e.message || '업비트 연결 실패' };
  }
}

/**
 * 잔고 한 줄을 읽는 **정본**. 연결 시험과 잔고 조회가 같은 응답을
 * 같게 읽는다.
 *
 * 예전에는 `parseFloat(b.balance)+parseFloat(b.locked)>0`으로 걸렀다.
 * 한 칸만 수가 아니어도 합이 `NaN`이라 비교가 거짓이 되어 **보유 중인
 * 자산이 목록에서 통째로 사라졌다.** 0.5 BTC를 들고 있어도 `locked`가
 * 수가 아니면 화면에 그 줄이 없었다.
 *
 * 평가액도 **양쪽을 다 읽었을 때만** 적는다 — 매수평균가를 못 읽었는데
 * `|| '0'`으로 메우면 ₩0이 「0원짜리 자산」으로 보인다.
 */
function rowOf(b: any): ExchangeBalance {
  const free = positionAmountOrNull(b?.balance);
  const locked = positionAmountOrNull(b?.locked);
  const total = exchangeBalanceTotal(free, locked);
  const avg = positionAmountOrNull(b?.avg_buy_price);
  return {
    currency: String(b?.currency ?? ''),
    free, locked, total,
    valueKRW: avg != null && total != null ? avg * total : undefined,
  };
}

export async function getBalancesUpbit(key: string, secret: string): Promise<ExchangeBalance[]> {
  const data = await upbitFetch('/v1/accounts', key, secret);
  return (Array.isArray(data) ? data : [])
    .map(rowOf)
    .filter((b: ExchangeBalance) => !exchangeBalanceIsConfirmedEmpty(b));
}
