// Bithumb API Adapter (server-side only)
// Docs: https://apidocs.bithumb.com/
import { createHmac } from 'crypto';
import { parseLossless } from './losslessJson';
import { exchangeBalanceIsConfirmedEmpty, exchangeBalanceTotal } from './types';
import type { TestResult, ExchangeBalance } from './types';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

const BASE = 'https://api.bithumb.com';

function signBithumb(endpoint: string, params: string, secret: string, nonce: string): string {
  const str = endpoint + '\0' + params + '\0' + nonce;
  const hmac = createHmac('sha512', secret);
  return Buffer.from(hmac.update(str).digest('hex')).toString('base64');
}

async function bithumbFetch(path: string, key: string, secret: string) {
  const nonce  = Date.now().toString();
  const params = '';
  const sig    = signBithumb(path, params, secret, nonce);

  const r = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'Api-Key':   key,
      'Api-Sign':  sig,
      'Api-Nonce': nonce,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params,
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = parseLossless(await r.text());
  if (data.status !== '0000') throw new Error(data.message || '빗썸 오류');
  return data.data;
}

export async function testBithumb(key: string, secret: string): Promise<TestResult> {
  const t0 = Date.now();
  try {
    const data = await bithumbFetch('/info/balance', key, secret);
    const balances: ExchangeBalance[] = [];
    const row = rowOf(data);
    if (row) balances.push(row);
    return { success: true, message: `연결 성공 · KRW 잔고 확인`, balances,
      permissions: { read: true, trading: false, withdrawal: false }, latencyMs: Date.now()-t0 };
  } catch (e: any) {
    return { success: false, message: e.message || '빗썸 연결 실패' };
  }
}

/**
 * KRW 잔고 한 줄을 읽는 **정본**. 연결 시험과 잔고 조회가 같은 응답을
 * 같게 읽는다.
 *
 * `in_use_krw`를 `|| '0'`으로 메우면 수가 아닌 칸이 「잠금 0」이 되고,
 * `total_krw || available_krw`는 합계를 못 읽었을 때 **가용 잔고를
 * 합계로 적는다** — 잠긴 돈이 사라진 금액이 화면에 적힌다.
 *
 * 응답에 칸 자체가 하나도 없으면 줄을 만들지 않는다(연결은 됐지만 잔고
 * 정보가 없는 것). 칸이 있는데 못 읽은 것은 `null`로 남긴다.
 */
function rowOf(data: any): ExchangeBalance | null {
  if (data?.available_krw === undefined || data?.available_krw === null) return null;
  const free = positionAmountOrNull(data.available_krw);
  const locked = positionAmountOrNull(data.in_use_krw);
  const total = positionAmountOrNull(data.total_krw) ?? exchangeBalanceTotal(free, locked);
  const row: ExchangeBalance = { currency: 'KRW', free, locked, total };
  return exchangeBalanceIsConfirmedEmpty(row) ? null : row;
}

export async function getBalancesBithumb(key: string, secret: string): Promise<ExchangeBalance[]> {
  const data = await bithumbFetch('/info/balance', key, secret);
  const row = rowOf(data);
  return row ? [row] : [];
}
