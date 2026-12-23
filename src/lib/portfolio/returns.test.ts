// src/lib/portfolio/returns.test.ts
//
// 막으려는 것:
//  1. **입출금 때문에 수익률이 왜곡되는 것.** 90만에서 −10%, 990만에서
//     +10%를 낸 사람의 성적이 "+8.9%"로 뜨면, 그건 매매 실력이 아니라
//     큰돈을 좋은 구간에 넣은 결과다
//  2. 돈이 없던 구간을 1로 치고 넘어가는 것 — 파산이 성적에서 사라진다
//  3. 계산 못 한 것을 0%로 돌려주는 것. 0%는 '본전'이지 '모름'이 아니다
//  4. 수수료를 모르는데 0으로 더해 순손익을 좋게 만드는 것
//  5. XIRR이 발산했는데 그 숫자를 그냥 화면에 띄우는 것
import { test, assert, eq, close } from '../../test/harness';
import {
  timeWeightedReturn, moneyWeightedReturn, naiveCheck, pnlBreakdown,
  NAIVE_GAP_WARN_PP,
} from './returns';

const DAY = 86_400_000;

export function runPortfolioReturnsTests() {
  console.log('[수익률 — 입출금이 성적을 흔들면 안 된다]');

  test('입출금이 없으면 그냥 잔고 증가율이다', () => {
    const r = timeWeightedReturn([{ startValue: 100, flow: 0, endValue: 110 }]);
    close(r.pct!, 10, 1e-9);
  });

  test('중간에 큰돈을 넣어도 전략 성적은 안 바뀐다', () => {
    // 1월 100만 → 90만 (−10%)
    // 2월 900만 더 넣어 990만 → 1,089만 (+10%)
    // 잔고로 보면 1,000만 → 1,089만 = +8.9%인데,
    // **이 사람의 매매는 −10%와 +10%를 낸 것이다.**
    const r = timeWeightedReturn([
      { startValue: 1_000_000, flow: 0, endValue: 900_000, label: '1월' },
      { startValue: 900_000, flow: 9_000_000, endValue: 10_890_000, label: '2월' },
    ]);
    // 0.9 × 1.1 = 0.99 → −1%
    close(r.pct!, -1, 1e-9);
    assert(r.pct! < 0, '입출금 효과가 섞이면 여기가 양수가 된다');
  });

  test('출금도 성적을 흔들지 않는다', () => {
    const r = timeWeightedReturn([
      { startValue: 100, flow: 0, endValue: 120 },
      { startValue: 120, flow: -60, endValue: 66 },
    ]);
    // 1.2 × (66/60) = 1.32 → +32%
    close(r.pct!, 32, 1e-9);
  });

  test('돈이 없던 구간을 1로 치고 넘기지 않는다', () => {
    // 그러면 파산 구간이 성적에서 조용히 사라진다.
    const r = timeWeightedReturn([
      { startValue: 100, flow: 0, endValue: 0, label: '파산' },
      { startValue: 0, flow: 0, endValue: 0, label: '이후' },
    ]);
    eq(r.pct, null);
    assert(r.reason.includes("'이후' 구간"), r.reason);
    assert(r.reason.includes('0 이하'), r.reason);
  });

  test('평가액을 못 읽으면 0%가 아니라 null이다', () => {
    const r = timeWeightedReturn([{ startValue: 100, flow: 0, endValue: null as any }]);
    eq(r.pct, null);
    assert(r.reason.includes('읽지 못했'), r.reason);
  });

  test('구간이 없으면 없다고 한다', () => {
    eq(timeWeightedReturn([]).pct, null);
    eq(timeWeightedReturn(null).pct, null);
  });

  console.log('[수익률 — 내 지갑의 성적 (MWR)]');

  test('1년 뒤 10% 늘면 연 10%다', () => {
    const r = moneyWeightedReturn([
      { atMs: 0, amount: -100 },
      { atMs: 365 * DAY, amount: 110 },
    ]);
    close(r.pct!, 10, 0.01);
  });

  test('반년 만에 10% 늘면 연율은 그보다 크다', () => {
    const r = moneyWeightedReturn([
      { atMs: 0, amount: -100 },
      { atMs: 182.5 * DAY, amount: 110 },
    ]);
    assert(r.pct! > 20, `연율 ${r.pct}`);
    close(r.pct!, 21, 0.5);
  });

  test('중간 입금이 시점까지 반영된다', () => {
    // TWR과 달리 MWR은 언제 넣었는지가 결과를 바꾼다 — 그게 이 지표의 뜻이다.
    const early = moneyWeightedReturn([
      { atMs: 0, amount: -100 },
      { atMs: 30 * DAY, amount: -100 },
      { atMs: 365 * DAY, amount: 230 },
    ]);
    const late = moneyWeightedReturn([
      { atMs: 0, amount: -100 },
      { atMs: 300 * DAY, amount: -100 },
      { atMs: 365 * DAY, amount: 230 },
    ]);
    assert(early.pct! < late.pct!, `이른 입금 ${early.pct} vs 늦은 입금 ${late.pct}`);
  });

  test('부호가 한쪽뿐이면 0%가 아니라 계산 불가다', () => {
    // 0%는 '본전'이라는 뜻이고, 여기는 '해가 없다'는 뜻이다.
    const r = moneyWeightedReturn([
      { atMs: 0, amount: -100 },
      { atMs: 365 * DAY, amount: -100 },
    ]);
    eq(r.pct, null);
    assert(r.reason.includes('둘 다 있어야'), r.reason);
  });

  test('같은 날 흐름만 있으면 연율이 없다', () => {
    const r = moneyWeightedReturn([
      { atMs: 1000, amount: -100 },
      { atMs: 1000, amount: 110 },
    ]);
    eq(r.pct, null);
    assert(r.reason.includes('기간이 없으면'), r.reason);
  });

  test('흐름이 모자라면 지어내지 않는다', () => {
    eq(moneyWeightedReturn([{ atMs: 0, amount: -100 }]).pct, null);
    eq(moneyWeightedReturn([]).pct, null);
    eq(moneyWeightedReturn(null).pct, null);
  });

  test('같은 입력은 같은 답을 낸다', () => {
    const flows = [
      { atMs: 0, amount: -1000 },
      { atMs: 100 * DAY, amount: -500 },
      { atMs: 365 * DAY, amount: 1700 },
    ];
    eq(moneyWeightedReturn(flows).pct, moneyWeightedReturn(flows).pct);
  });

  test('전액 손실도 답을 낸다', () => {
    const r = moneyWeightedReturn([
      { atMs: 0, amount: -100 },
      { atMs: 365 * DAY, amount: 1 },
    ]);
    assert(r.pct! < -90, `${r.pct}`);
  });

  console.log('[수익률 — 단순 수익률을 언제 믿어도 되는가]');

  test('입출금이 없으면 단순 수익률을 그냥 써도 된다', () => {
    const twr = timeWeightedReturn([{ startValue: 100, flow: 0, endValue: 110 }]);
    const mwr = moneyWeightedReturn([{ atMs: 0, amount: -100 }, { atMs: 365 * DAY, amount: 110 }]);
    const c = naiveCheck(100, 110, twr, mwr);
    eq(c.safeToShowNaive, true);
    close(c.naivePct!, 10, 1e-9);
    eq(c.reason, '');
  });

  test('벌어지면 그 차이가 입출금 탓이라고 말한다', () => {
    const twr = timeWeightedReturn([
      { startValue: 1_000_000, flow: 0, endValue: 900_000 },
      { startValue: 900_000, flow: 9_000_000, endValue: 10_890_000 },
    ]);
    const mwr = moneyWeightedReturn([
      { atMs: 0, amount: -1_000_000 },
      { atMs: 30 * DAY, amount: -9_000_000 },
      { atMs: 60 * DAY, amount: 10_890_000 },
    ]);
    const c = naiveCheck(10_000_000, 10_890_000, twr, mwr);
    eq(c.safeToShowNaive, false);
    assert(c.gapPp! >= NAIVE_GAP_WARN_PP, String(c.gapPp));
    assert(c.reason.includes('입출금 시점이 만든 것'), c.reason);
  });

  test('TWR을 못 냈으면 단순 수익률이 맞는지 확인 못 한 것이다', () => {
    // 확인하지 못한 것은 통과가 아니다.
    const twr = timeWeightedReturn([]);
    const mwr = moneyWeightedReturn([]);
    const c = naiveCheck(100, 110, twr, mwr);
    eq(c.safeToShowNaive, false);
    assert(c.reason.includes('확인할 수 없습니다'), c.reason);
  });

  test('넣은 돈을 모르면 단순 수익률도 없다', () => {
    const c = naiveCheck(null, 110, timeWeightedReturn([]), moneyWeightedReturn([]));
    eq(c.naivePct, null);
    eq(c.safeToShowNaive, false);
  });

  console.log('[수익률 — 비용을 모르는데 0으로 더하지 않는다]');

  test('네 항목이 다 있으면 비용 전/후를 낸다', () => {
    const b = pnlBreakdown({ realized: 1000, unrealized: 400, fees: 210, funding: 90 });
    eq(b.beforeCost, 1400);
    eq(b.costTotal, 300);
    eq(b.afterCost, 1100);
    eq(b.missing.length, 0);
  });

  test('수수료를 모르면 합계를 내지 않는다', () => {
    // 0으로 치고 더하면 순손익이 언제나 실제보다 좋게 나온다.
    const b = pnlBreakdown({ realized: 1000, unrealized: 400, funding: 90 });
    eq(b.afterCost, null);
    eq(b.beforeCost, null);
    assert(b.missing.includes('수수료'), b.missing.join(','));
    assert(b.reason.includes('좋게 나옵니다'), b.reason);
  });

  test('모르는 항목을 전부 이름으로 적는다', () => {
    const b = pnlBreakdown({});
    eq(b.missing.length, 4);
    for (const k of ['실현손익', '미실현손익', '수수료', '펀딩비']) {
      assert(b.missing.includes(k), b.missing.join(','));
    }
  });

  test('진짜 0은 모름이 아니다', () => {
    const b = pnlBreakdown({ realized: 0, unrealized: 0, fees: 0, funding: 0 });
    eq(b.missing.length, 0);
    eq(b.afterCost, 0);
  });

  test('비용이 이익보다 크면 순손익이 음수로 나온다', () => {
    const b = pnlBreakdown({ realized: 100, unrealized: 0, fees: 210, funding: 90 });
    eq(b.afterCost, -200);
  });

  // ── 못 읽은 입출금을 0으로 두지 않는다 ─────────────────────
  //
  // 이 파일의 머리말에 적힌 예시가 그대로 깨진다. 기준 SHA a5f8233d:
  //
  //   정상                      TWR  −1.00%
  //   2월 입금(900만)을 못 읽음  TWR +989.00%  · reason ""
  //
  // `undefined` · `'nine million'` · `true` · `[]` · `{}` · `null` 전부
  // 같은 989% 를 낸다. `Period.flow` 는 **필수** 필드이므로 "입출금 없음"은
  // 0 으로 적어야 하고, 적히지 않은 것은 모르는 것이다.

  test('입출금을 못 읽으면 수익률을 내지 않는다 — 입금이 수익이 된다', () => {
    const head = { startValue: 1_000_000, flow: 0, endValue: 900_000, label: '1월' };
    for (const bad of [undefined, 'nine million', true, [], {}, null, NaN]) {
      const r = timeWeightedReturn([
        head,
        { startValue: 900_000, flow: bad as any, endValue: 10_890_000, label: '2월' },
      ]);
      eq(r.pct, null, `flow=${JSON.stringify(bad) ?? 'undefined'} 에서 ${r.pct}% 를 냈다`);
      assert(/2월/.test(r.reason), `어느 구간인지 안 적었다: ${r.reason}`);
      assert(/읽지 못/.test(r.reason), r.reason);
    }
  });

  test('대조군: 머리말의 예시는 그대로 −1.00% 다', () => {
    const r = timeWeightedReturn([
      { startValue: 1_000_000, flow: 0, endValue: 900_000, label: '1월' },
      { startValue: 900_000, flow: 9_000_000, endValue: 10_890_000, label: '2월' },
    ]);
    close(r.pct!, -1, 0.001);
    eq(r.periods, 2);
    // 0 은 "입출금 없음"이고 값이다 — 모름으로 바꾸지 않는다.
    close(timeWeightedReturn([{ startValue: 100, flow: 0, endValue: 110 }]).pct!, 10, 0.001);
    // 문자열 숫자는 읽는다 (기존 계약)
    close(timeWeightedReturn([{ startValue: 100, flow: '10' as any, endValue: 121 }]).pct!, 10, 0.001);
  });

  test('못 읽은 현금흐름을 버리고 답을 내지 않는다', () => {
    // 버리면 남은 것만으로 푼 답이 '완성된 답'처럼 나온다 (#931 과 같은 족속).
    const D = (d: number) => Date.UTC(2026, 0, d);
    const full = [
      { atMs: D(1), amount: -1_000_000, label: '1월 입금' },
      { atMs: D(32), amount: -9_000_000, label: '2월 입금' },
      { atMs: D(60), amount: 10_890_000, label: '현재 평가액' },
    ];
    assert(moneyWeightedReturn(full).pct != null, '정상 입력이 막혔다');

    const noAmount = full.map((f, i) => i === 1 ? { ...f, amount: 'nine million' as any } : f);
    const a = moneyWeightedReturn(noAmount);
    eq(a.pct, null);
    assert(/읽지 못/.test(a.reason), a.reason);

    const noTime = full.map((f, i) => i === 0 ? { ...f, atMs: 'yesterday' as any } : f);
    const b = moneyWeightedReturn(noTime);
    eq(b.pct, null, `버린 뒤 ${b.pct}% 를 냈다`);
    assert(/읽지 못/.test(b.reason), b.reason);
  });

  test('대조군: 정상 현금흐름 세 건은 그대로 푼다', () => {
    const D = (d: number) => Date.UTC(2026, 0, d);
    const r = moneyWeightedReturn([
      { atMs: D(1), amount: -1_000_000 },
      { atMs: D(32), amount: -9_000_000 },
      { atMs: D(60), amount: 10_890_000 },
    ]);
    assert(r.pct != null && r.pct > 100, `기대 170% 근처, 실제 ${r.pct}`);
    eq(r.reason, '');
  });

  test('정상 짧은 소수와 끝 소수점은 기존 십진 입력으로 읽는다', () => {
    const twr=timeWeightedReturn([{startValue:'.5' as any,flow:'.5' as any,endValue:'1.1' as any}]);
    assert(twr.pct!=null,twr.reason);close(twr.pct!,10,1e-7);
    const mw=moneyWeightedReturn([{atMs:Date.UTC(2025,0,1),amount:'-1.' as any},{atMs:Date.UTC(2026,0,1),amount:'1.1' as any}]);
    assert(mw.pct!=null,mw.reason);close(mw.pct!,10,1e-7);
    close(pnlBreakdown({realized:'1.',unrealized:0,fees:'.1',funding:0}).afterCost!,0.9,1e-7);
  });

  test('XIRR은 같은 현금흐름의 단위를 같이 줄여도 같은 답을 낸다', () => {
    for(const scale of [1,1e-100,1e-200]) {
      const r=moneyWeightedReturn([{atMs:Date.UTC(2025,0,1),amount:-scale},{atMs:Date.UTC(2026,0,1),amount:1.1*scale}]);
      assert(r.pct!=null,r.reason);close(r.pct!,10,1e-7);
    }
  });

  test('현금 단위를 줄여도 같은 부호의 NPV를 해가 있다고 판정하지 않는다', () => {
    for(const scale of [1,1e-200]) {
      const r=moneyWeightedReturn([{atMs:Date.UTC(2025,0,1),amount:-scale},{atMs:Date.UTC(2026,0,1),amount:1e-50*scale}]);
      eq(r.pct,null);assert(!!r.reason,'범위 내 해가 없는 이유를 남긴다');
    }
  });

  test('비유한 시간가중 계산이나 전달값으로 단순 수익률을 승인하지 않는다', () => {
    for(const periods of [
      [{startValue:1e308,flow:1e308,endValue:100}],
      [{startValue:1,flow:0,endValue:1e307}],
      [{startValue:1e-300,flow:0,endValue:1e300},{startValue:100,flow:0,endValue:0}],
    ]) {
      const r=timeWeightedReturn(periods);eq(r.pct,null);assert(!!r.reason,'비유한 계산 사유');
      eq(naiveCheck(100,100,r,{pct:null,reason:'미확인'}).safeToShowNaive,false);
    }
    for(const bad of [NaN,Infinity,-Infinity]) {
      const r=naiveCheck(100,110,{pct:bad,reason:'미확인'},{pct:bad,reason:'미확인'});
      eq(r.safeToShowNaive,false);eq(r.twrPct,null);eq(r.mwrPct,null);eq(r.gapPp,null);
    }
    const overflow=naiveCheck(1e-300,1e300,{pct:10,reason:''},{pct:10,reason:''});
    eq(overflow.naivePct,null);eq(overflow.safeToShowNaive,false);
    eq(timeWeightedReturn([{startValue:100,flow:0,endValue:0}]).pct,-100,'실제 전액 손실은 보존');
  });

  test('유한 손익 원자료라도 비유한 합계를 순손익으로 내보내지 않는다', () => {
    for(const input of [
      {realized:1e308,unrealized:1e308,fees:0,funding:0},
      {realized:0,unrealized:0,fees:1e308,funding:1e308},
      {realized:1e308,unrealized:0,fees:-1e308,funding:0},
    ]) {
      const r=pnlBreakdown(input);eq(r.beforeCost,null);eq(r.afterCost,null);eq(r.costTotal,null);
      assert(!!r.reason,'입력 결측과 계산 범위 초과를 구분할 사유');
    }
    eq(pnlBreakdown({realized:0,unrealized:0,fees:0,funding:0}).afterCost,0);
    eq(pnlBreakdown({realized:100,unrealized:0,fees:0,funding:-10}).afterCost,110);
  });


  // ── 검수 r86: 좁힌 정규식이 **정상 표기를 거부하던** 회귀 ──
  // `.5` · `-1.` · `+.25` 는 자바스크립트가 읽는 정상 10진 표기다.
  // 못 읽은 것을 막으려다 **읽을 수 있는 것까지** 막으면, 거짓으로
  // 안심시키는 것을 고치고 거짓으로 겁주는 쪽으로 옮겨 간 것뿐이다.
  test('★ 앞·뒤 점이 붙은 정상 10진 표기는 읽는다 — .5 · -1. · +.25', () => {
    const r = timeWeightedReturn([{ startValue: 100, endValue: 110, flow: '.5' as any }]);
    assert(r.pct !== null, `정상 표기 ".5" 를 못 읽었습니다 — ${r.reason}`);
    const m = moneyWeightedReturn([
      { atMs: 0, amount: '-1.' as any }, { atMs: 365 * 86400_000, amount: 1.1 },
    ]);
    assert(m.pct !== null, `정상 표기 "-1." 을 못 읽었습니다 — ${m.reason}`);
    const p = timeWeightedReturn([{ startValue: 100, endValue: 110, flow: '+.25' as any }]);
    assert(p.pct !== null, `정상 표기 "+.25" 를 못 읽었습니다 — ${p.reason}`);
  });

  test('★ 지수 표기도 읽는다 — 1e3 · -2.5e-3', () => {
    const a = timeWeightedReturn([{ startValue: 1000, endValue: 1100, flow: '1e1' as any }]);
    assert(a.pct !== null, `"1e1" 을 못 읽었습니다 — ${a.reason}`);
    const b = timeWeightedReturn([{ startValue: 1000, endValue: 1100, flow: '-2.5e-3' as any }]);
    assert(b.pct !== null, `"-2.5e-3" 를 못 읽었습니다 — ${b.reason}`);
  });

  test('★ 그래도 못 읽는 것은 그대로 막는다 — 0x10 · Infinity · 1_0 · 빈 문자열', () => {
    for (const bad of ['0x10', 'Infinity', '1_0', '', '   ', '1,000']) {
      const r = timeWeightedReturn([{ startValue: 100, endValue: 110, flow: bad as any }]);
      assert(r.pct === null, `"${bad}" 를 입출금으로 읽었습니다`);
    }
  });
}
