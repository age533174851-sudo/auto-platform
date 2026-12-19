// OKX API Adapter (server-side only)
// Docs: https://www.okx.com/docs-v5/en/
import { createHmac } from 'crypto';
import { parseLossless } from './losslessJson';
import { exchangeBalanceIsConfirmedEmpty, exchangeBalanceTotal } from './types';
import type { TestResult, ExchangeBalance } from './types';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

const BASE = 'https://www.okx.com';

function signOKX(ts: string, method: string, path: string, body: string, secret: string): string {
  return createHmac('sha256', secret).update(ts + method + path + body).digest('base64');
}

async function okxFetch(path: string, key: string, secret: string, passphrase: string) {
  const ts  = new Date().toISOString();
  const sig = signOKX(ts, 'GET', path, '', secret);

  const r = await fetch(`${BASE}${path}`, {
    headers: {
      'OK-ACCESS-KEY':        key,
      'OK-ACCESS-SIGN':       sig,
      'OK-ACCESS-TIMESTAMP':  ts,
      'OK-ACCESS-PASSPHRASE': passphrase,
      'x-simulated-trading':  '0',
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = parseLossless(await r.text());
  if (data.code !== '0') throw new Error(data.msg || 'OKX error');
  return data.data;
}

export async function testOKX(key: string, secret: string, passphrase: string): Promise<TestResult> {
  const t0 = Date.now();
  try {
    const data = await okxFetch('/api/v5/account/balance', key, secret, passphrase);
    const details = data?.[0]?.details || [];
    const balances: ExchangeBalance[] = details
      .map(rowOf)
      .filter((b: ExchangeBalance) => !exchangeBalanceIsConfirmedEmpty(b))
      .slice(0, 20);
    return { success: true, message: `연결 성공 · ${balances.length}개 자산`, balances,
      permissions: { read: true, trading: false, withdrawal: false }, latencyMs: Date.now()-t0 };
  } catch (e: any) {
    return { success: false, message: e.message || 'OKX 연결 실패' };
  }
}

/**
 * 잔고 한 줄을 읽는 **정본**. 연결 시험과 잔고 조회가 같은 응답을
 * 같게 읽는다. 못 읽은 칸은 `null`이다 — `|| '0'`으로 메우면
 * `availBal`이 빠진 응답에서 화면이 「사용 가능 0」을 적는다.
 */
function rowOf(d: any): ExchangeBalance {
  const free = positionAmountOrNull(d?.availBal);
  const locked = positionAmountOrNull(d?.frozenBal);
  const total = positionAmountOrNull(d?.eq) ?? exchangeBalanceTotal(free, locked);
  return { currency: String(d?.ccy ?? ''), free, locked, total };
}

export async function getBalancesOKX(key: string, secret: string, passphrase: string): Promise<ExchangeBalance[]> {
  const data = await okxFetch('/api/v5/account/balance', key, secret, passphrase);
  return (data?.[0]?.details || [])
    .map(rowOf)
    .filter((b: ExchangeBalance) => !exchangeBalanceIsConfirmedEmpty(b));
}
