#!/usr/bin/env node
/**
 * 킬스위치 취소 — **재조회에 남아 있는 주문을 "취소 성공"으로 적지 않는다**
 *
 * 무엇을 지키는 시험인가
 * ──────────────────────
 * `executeKillActions`는 취소를 `venuePositionOps.cancelExact`에 맡긴다.
 * `cancelExact`는 요청 응답을 믿지 않고 **목록을 다시 읽어** `leftover`로
 * 돌려준다 — 최대 3회 지우고도 남아 있으면 그 번호가 `leftover`에 그대로
 * 들어 있다.
 *
 * 그런데 킬스위치 쪽은 `r.leftover == null`(못 읽음)만 실패로 봤다.
 * **읽었는데 아직 남아 있는** 경우는 성공으로 세고 `count`에도 더했다.
 * 그 결과가 `cancel.success: true` → `killCompletion`의 "미체결 취소" 완료
 * 표시로 이어진다. 급할 때 누른 사람은 정리됐다고 믿고 손을 떼는데,
 * 거래소에는 진입 대기 주문이 그대로 남아 새 노출을 열 수 있다.
 *
 * 판정은 여기서 다시 만들지 않는다 — 정본 `protectionLedger.cancelLedger`를
 * 실제로 돌린다. 이 시험은 실제 `killSwitch.ts`(C 단계·D 단계)와 실제
 * `killClosePlan`·`killCloseRun`·`killSwitchTruth`를 쓰고, **거래소 입출력
 * 모듈만** 가짜로 바꾼다. 네트워크·DB·자격증명은 쓰지 않는다.
 *
 * 실행: node --test scripts/test-kill-cancel-leftover.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

/**
 * 시나리오 하나를 별도 프로세스에서 돌린다.
 *
 * @param s.mode       'C' | 'CD'
 * @param s.leftover   cancelExact가 돌려줄 재조회 목록. 'ECHO' = 요청한 번호가 그대로 남음
 */
function run(s) {
  const out = execFileSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const Module = require('node:module');
    const ts = require('typescript');
    require.extensions['.ts'] = (mod, filename) => mod._compile(ts.transpileModule(
      fs.readFileSync(filename, 'utf8'), { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      } }).outputText, filename);
    globalThis.fetch = async () => { throw Error('fixture forbids network'); };

    const S = ${JSON.stringify(s)};
    const cancels = [];
    let sent = 0;
    // D 단계에서는 종료 주문이 나간 뒤 포지션이 0으로 읽힌다.
    const positionsNow = () => (S.positions && sent === 0) ? S.positions : [];

    const originalLoad = Module._load;
    Module._load = function(request, parent, ...rest) {
      if (request === '@/lib/exchanges/futuresAdapter') return {
        futuresOpenOrdersAll: async () => ({ ok: true, error: null, orders: S.orders }),
        futuresFindByClientId: async () => ({ ok: true, found: false }),
      };
      if (request === '@/lib/exchanges/futuresExec') return {
        futuresListPositions: async () => ({ ok: true, error: null, positions: positionsNow() }),
      };
      if (request === '@/lib/engine/venuePositionOps') return {
        accountCloseModeGate: async () => ({ ok: true, code: 'ONE_WAY', mode: 'ONE_WAY', message: '' }),
        cancelExact: async (_c, _symbol, ids) => {
          cancels.push(...ids);
          const leftover = S.leftover === 'ECHO' ? ids.map(id => ({ orderId: id }))
            : S.leftover === null ? null : S.leftover;
          return { attempts: ids.map(id => ({ id, requested: true, httpOk: true,
            response: '취소 접수', tries: 3 })), leftover, rounds: 3 };
        },
        prepareSymbolClose: async (_c, symbol, side, idOf) => ({ code: 'READY',
          message: '', prepared: { symbol, side, clientOrderId: idOf() } }),
        sendSymbolClose: async () => { sent += 1; return { ok: true, ambiguous: false, error: null }; },
      };
      if (request.startsWith('@/')) request = process.cwd() + '/src/' + request.slice(2);
      return originalLoad.call(this, request, parent, ...rest);
    };

    const { executeKillActions } = require('./src/lib/risk/killSwitch.ts');
    const { killCompletion } = require('./src/lib/risk/killSwitchTruth.ts');
    const sb = { from: () => ({ insert: async () => ({ error: null }) }) };
    (async () => {
      const r = await executeKillActions(sb, 'u1', 'conn-1', {
        key: 'k', secret: 's', testnet: true, exchange: 'binance', actionMode: S.mode,
      });
      let completion = null;
      try {
        completion = killCompletion({ actionMode: S.mode, exec: { ran: true, ...r },
          leftover: { code: 'CLEAR' } });
      } catch (e) { completion = { error: String(e && e.message || e) }; }
      process.stdout.write(JSON.stringify({ cancel: r.cancel, close: r.close, cancels, completion }));
    })().catch(e => { process.stdout.write(JSON.stringify({ crash: String(e && e.stack || e) })); });
  `], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const j = JSON.parse(out);
  assert.equal(j.crash, undefined, j.crash);
  return j;
}

// C 단계: 포지션 없음 · SOLUSDT 진입 대기 주문 1건
const C = { mode: 'C', positions: null, orders: [{ id: '111', symbol: 'SOLUSDT' }] };
// D 단계: BTCUSDT 롱 + 같은 심볼 주문 1건 (종료 전에 지울 대상)
const D = { mode: 'CD',
  positions: [{ symbol: 'BTCUSDT', amount: 0.01, side: 'LONG' }],
  orders: [{ id: '222', symbol: 'BTCUSDT' }] };

// ── RED가 되어야 하는 자리 ──

test('★ C 단계: 취소 뒤 재조회에 주문이 남아 있으면 cancel.success는 false다', () => {
  const r = run({ ...C, leftover: 'ECHO' });
  assert.deepEqual(r.cancels, ['111'], '취소 요청 자체는 그 번호로 나가야 한다');
  assert.equal(r.cancel.ran, true);
  assert.equal(r.cancel.success, false,
    '재조회에 남아 있는 주문을 "취소 성공"으로 적었다 — 거래소에는 진입 대기 주문이 그대로다');
});

test('★ C 단계: 남은 주문이 있으면 killCompletion이 "미체결 취소"를 완료로 세지 않는다', () => {
  const r = run({ ...C, leftover: 'ECHO' });
  assert.ok(r.completion && !r.completion.error, JSON.stringify(r.completion));
  assert.equal(r.completion.complete, false, JSON.stringify(r.completion));
  assert.ok(r.completion.missing.includes('미체결 취소'), JSON.stringify(r.completion));
});

test('★ D 단계: 취소 뒤 재조회에 주문이 남아 있으면 cancel.success는 false · count에 넣지 않는다', () => {
  const r = run({ ...D, leftover: 'ECHO' });
  assert.deepEqual(r.cancels, ['222']);
  assert.equal(r.cancel.ran, true);
  assert.equal(r.cancel.success, false,
    'D 단계도 같은 판정이어야 한다 — 경로가 둘인데 한쪽만 고치면 언젠가 갈린다');
  assert.equal(r.cancel.count, 0, '지워지지 않은 주문을 취소 건수에 넣었다');
});

// ── 기존 동작을 지키는 자리 ──

test('C 단계: 재조회에서 사라졌으면 성공 · 1건', () => {
  const r = run({ ...C, leftover: [] });
  assert.equal(r.cancel.success, true);
  assert.equal(r.completion.missing.includes('미체결 취소'), false, JSON.stringify(r.completion));
});

test('C 단계: 재조회 실패(null)는 여전히 실패다 — 못 읽은 것을 0건으로 보지 않는다', () => {
  const r = run({ ...C, leftover: null });
  assert.equal(r.cancel.success, false);
});

test('C 단계: 다른 번호만 남아 있으면 이 번호의 취소는 확인된 것이다', () => {
  const r = run({ ...C, leftover: [{ orderId: '999', symbol: 'SOLUSDT' }] });
  assert.equal(r.cancel.success, true);
});

test('D 단계: 재조회에서 사라졌으면 성공 · 1건 · 종료도 확인', () => {
  const r = run({ ...D, leftover: [] });
  assert.equal(r.cancel.success, true);
  assert.equal(r.cancel.count, 1);
  assert.equal(r.close.success, true);
});

test('D 단계: 재조회 실패(null)는 실패 · 0건', () => {
  const r = run({ ...D, leftover: null });
  assert.equal(r.cancel.success, false);
  assert.equal(r.cancel.count, 0);
});
