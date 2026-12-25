// scripts/test-paper-modify-side-canon.mjs
//
// **모의 손절·익절 수정(`/api/paper/modify`)이 방향을 청산 감시와 다르게 읽었다.**
//
// `node --test scripts/test-*.mjs` (ci.yml 의 글롭)에 자동으로 걸린다.
//
// 무엇이 있었나
// ─────────────
// 이 라우트의 존재 이유는 "걸자마자 발동하는 손절·익절을 막는다"다. 그런데
// 방향을 `String(side).toUpperCase() === 'LONG'` 으로 읽어서:
//
//   · `' LONG '`(공백) 처럼 청산 감시가 **롱으로 읽는** 줄을 숏으로 보고 검사했다.
//     롱 · 기준가 100 에 손절 105 → 「숏 손절로 맞다」며 저장 → 감시기는 롱
//     손절 105 > 현재가 100 으로 **그 자리에서 손절 청산**한다.
//   · `null`·`'SELL'`·`''` 처럼 방향을 모르는 줄도 숏으로 보고 "확인했다"며
//     저장했다. 청산 감시(정본 `exitRules.exitSide`)는 그런 줄을 판정하지 않는다.
//     확인하지 못한 방향을 「방향 확인 통과」로 적은 것이다.
//
// 이 시험은 라우트를 그 자리에서 컴파일해 POST 로 부른다. 가로채는 것은
// DB·인증·시세뿐이고 방향 정본·가격 판정은 실제 모듈이 돈다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = resolve(import.meta.dirname, '..');
const ROUTE = 'src/app/api/paper/modify/route.ts';
const MARK = 100;

function loadRoute(row, writes) {
  const cache = new Map();
  const fakeDb = {
    from: () => {
      let isUpdate = false;
      const q = {
        select: () => q,
        eq: () => q,
        update: (patch) => { isUpdate = true; writes.push(patch); return q; },
        maybeSingle: async () => ({ data: row, error: null }),
        then: (res, rej) => Promise.resolve(
          isUpdate ? { data: [{ id: row.id }], error: null } : { data: row, error: null },
        ).then(res, rej),
      };
      return q;
    },
  };
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
      },
      fileName: file,
    }).outputText;
    const local = name => {
      if (name === 'next/server') return { NextResponse: { json: (b, i) => Response.json(b, i) } };
      if (name === '@/lib/supabase/admin') {
        return { getSupabaseAdmin: () => fakeDb, resolveUserId: async () => 'u-1' };
      }
      if (name === '@/lib/engine/paperPriceSource') {
        return {
          readPaperMarkPrice: async () => ({ ok: true, price: MARK }),
          paperPriceFailed: p => !p.ok,
        };
      }
      if (name.startsWith('@/')) return load(resolve(ROOT, 'src', name.slice(2)) + '.ts');
      if (name.startsWith('.')) return load(resolve(dirname(file), name) + '.ts');
      return require(name);
    };
    new Function('require', 'module', 'exports', js)(local, module, module.exports);
    return module.exports;
  }
  return load(resolve(ROOT, ROUTE));
}

async function modify(side, body) {
  const row = {
    id: 'p-1', user_id: 'u-1', symbol: 'BTCUSDT', side, status: 'open',
    entry_price: 100, market: 'USDM',
  };
  const writes = [];
  const { POST } = loadRoute(row, writes);
  const res = await POST({
    json: async () => ({ positionId: 'p-1', ...body }),
    headers: { get: () => null },
  });
  return { status: res.status, json: await res.json(), writes };
}

for (const side of [' LONG ', 'long ', '\tLong']) {
  test(`★ 청산 감시가 롱으로 읽는 방향 ${JSON.stringify(side)} — 현재가 위 손절을 저장하지 않는다`, async () => {
    const r = await modify(side, { stopLoss: 105 });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.equal(r.json.error, 'stop_wrong_side');
    assert.deepEqual(r.writes, [], '걸자마자 발동할 손절을 저장했다');
  });
  test(`★ 방향 ${JSON.stringify(side)} — 현재가 아래 롱 손절은 저장한다`, async () => {
    const r = await modify(side, { stopLoss: 95 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.writes, [{ stop_loss: 95 }]);
  });
}

for (const side of [null, undefined, '', 'SELL', 'BUY', 7]) {
  test(`★ 방향을 모르는 ${JSON.stringify(side) ?? 'undefined'} — 방향 확인을 통과로 적지 않고 저장하지 않는다`, async () => {
    const r = await modify(side, { stopLoss: 105 });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error, 'side_unreadable');
    assert.deepEqual(r.writes, []);
  });
}

test('대조군 — 진짜 SHORT 는 현재가 위 손절을 저장한다', async () => {
  const r = await modify('SHORT', { stopLoss: 105 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.writes, [{ stop_loss: 105 }]);
});

test('대조군 — 진짜 LONG 은 현재가 위 손절을 거절한다', async () => {
  const r = await modify('LONG', { stopLoss: 105 });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'stop_wrong_side');
});
