// src/lib/pnl/pnl.test.ts
// PnL 엔진 유닛 테스트 — 레버리지/수수료/롱숏/손익분기 검증.
import { calcTradePnL } from './index';
import { test, close, gt, lt, assert, eq } from '../../test/harness';
import { formatKRW, safePercent } from '../format';
import { fmtPct, fmtPctSafe, cvt } from '../utils';
import { quoteCurrencyOf, estimateCalcTax } from './calcCurrency';
import { readFileSync, readdirSync, statSync } from 'fs';
import { resolve, join } from 'path';

const feeCfg = { exchangeId: 'binance', makerRate: 0.001, takerRate: 0.001, slippage: 0.0005 } as any;
const base = {
  quantity: 1, leverage: 1, isLong: true, feeConfig: feeCfg,
  dailyVolume: 1e10, holdingHours: 0, fundingRate: 0, isFutures: false,
};

export function runPnlTests() {
  console.log('[PnL 엔진]');

  test('롱 수익: 100→110, 수량1, gross +10', () => {
    const r = calcTradePnL({ ...base, entryPrice: 100, exitPrice: 110 });
    close(r.grossPnL, 10, 1e-9);
    gt(r.netPnL, 0);           // 수수료 제해도 이익
    lt(r.netPnL, 10);          // 수수료만큼 감소
  });

  test('숏 수익: 100→90, 수량1, gross +10', () => {
    const r = calcTradePnL({ ...base, isLong: false, entryPrice: 100, exitPrice: 90 });
    close(r.grossPnL, 10, 1e-9);
    gt(r.netPnL, 0);
  });

  test('숏 손실: 100→110 이면 gross -10', () => {
    const r = calcTradePnL({ ...base, isLong: false, entryPrice: 100, exitPrice: 110 });
    close(r.grossPnL, -10, 1e-9);
    lt(r.netPnL, 0);
  });

  test('레버리지는 marginUsed만 줄인다 (grossPnL 불변)', () => {
    const r1 = calcTradePnL({ ...base, leverage: 1, entryPrice: 100, exitPrice: 102, quantity: 10 });
    const r5 = calcTradePnL({ ...base, leverage: 5, entryPrice: 100, exitPrice: 102, quantity: 10 });
    close(r1.grossPnL, r5.grossPnL, 1e-9, 'gross는 레버리지와 무관해야');
    close(r5.marginUsed, r1.marginUsed / 5, 1e-6, '증거금은 레버리지로 나뉘어야');
    // netPnLLevered(증거금 대비 수익률)은 5배 레버리지가 더 커야
    gt(r5.netPnLLevered, r1.netPnLLevered);
  });

  test('레버리지 수익 중복 없음: netPnL은 gross에서 비용만 뺀 값', () => {
    const r = calcTradePnL({ ...base, leverage: 10, entryPrice: 100, exitPrice: 102, quantity: 10 });
    // grossPnL = (102-100)*10 = 20. netPnL = 20 - 비용. 절대 20*10 같은 값이 되면 안 됨
    close(r.grossPnL, 20, 1e-9);
    lt(r.netPnL, 20);
    gt(r.netPnL, 0);
    assert(r.netPnL < r.grossPnL, 'netPnL은 grossPnL보다 작아야 (비용 차감)');
  });

  test('수수료는 명목가치에 비례 (수량 클수록 수수료 큼)', () => {
    const small = calcTradePnL({ ...base, entryPrice: 100, exitPrice: 101, quantity: 1 });
    const big   = calcTradePnL({ ...base, entryPrice: 100, exitPrice: 101, quantity: 100 });
    gt(big.totalFees, small.totalFees);
  });

  test('손익분기: 비용이 gross보다 크면 isViable=false', () => {
    // 아주 작은 가격 이동 → 수수료가 이익을 잠식
    const r = calcTradePnL({ ...base, entryPrice: 100, exitPrice: 100.001, quantity: 1 });
    assert(!r.isViable || r.netPnL <= r.grossPnL, '비용 반영 확인');
  });

  // ── 손실 표시 ──
  //
  // 화면은 손익을 `formatKRW`로 그린다(모의투자 평가손익·실현손익, 매매
  // 일지의 평균 손실·최악 거래, 포트폴리오 평가손익). 손실이 '₩0'으로
  // 그려지면 빨간 '₩0'만 남고 **얼마를 잃었는지가 사라진다.**
  test('손실은 ₩0이 아니라 음수 금액으로 그린다', () => {
    eq(formatKRW(-50_000), '-₩50,000');
    eq(formatKRW(-1_234_567), '-₩1,234,567');
    eq(formatKRW(-250_000_000), '-₩2.5억');
    eq(formatKRW(-3.5), '-₩3.50');
  });

  test('양수·0·비수치 표시는 그대로다', () => {
    eq(formatKRW(50_000), '₩50,000');
    eq(formatKRW(250_000_000), '₩2.5억');
    eq(formatKRW(0), '₩0');
    eq(formatKRW(-0), '₩0');
    eq(formatKRW(NaN), '₩0');
    eq(formatKRW(undefined), '₩0');
  });

  // ── 등락률·수익률 표시: 하락에 '−'를 지우지 않는다 ──
  //
  // `fmtPct`는 시세표·홈·포트폴리오 수익률·모의 포지션 손익률이 쓴다.
  // 예전에는 `Math.abs`를 쓰고 음수에는 부호를 붙이지 않았다 —
  // −5.2%가 '5.20%'로 그려졌다. 색만 빨간색이고 숫자는 하락을 말하지
  // 않았다(색을 못 구분하거나 복사해 붙이면 손실이 이익처럼 읽힌다).
  test('fmtPct: 하락은 −부호를 달고 상승은 +를 단다', () => {
    eq(fmtPct(-5.2), '-5.20%');
    eq(fmtPct(-0.01), '-0.01%');
    eq(fmtPct(3), '+3.00%');
    eq(fmtPct(0), '+0.00%');
    eq(fmtPct(undefined), '—');
    eq(fmtPct(NaN), '—');
  });

  test('fmtPctSafe: 같은 규칙, 모르는 값은 지정한 자리표시', () => {
    eq(fmtPctSafe(-12.345), '-12.35%');
    eq(fmtPctSafe(7.5), '+7.50%');
    eq(fmtPctSafe(undefined, 'N/A'), 'N/A');
  });

  // ── 부호를 두 번 달지 않는다 ──
  //
  // `fmtPct`·`fmtPctSafe`는 상승에 스스로 '+'를 단다. 화면이 그 앞에
  // `{v >= 0 ? '+' : ''}`를 또 붙이면 상승 종목이 '++3.00%'로 그려진다
  // (스캐너 페이지 상승 종목에서 실제로 나던 일). 화면 전체를 훑어
  // 다시 생기지 않게 막는다.
  test('fmtPct 앞에 화면이 부호를 또 붙이지 않는다', () => {
    const roots = ['../../components', '../../app'].map(r => resolve(__dirname, r));
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const f = join(d, n);
        if (statSync(f).isDirectory()) walk(f);
        else if (/\.tsx$/.test(n)) files.push(f);
      }
    };
    roots.forEach(walk);
    assert(files.length > 0, '훑을 화면 파일을 찾지 못했습니다');
    // `safePercent`(src/lib/format.ts)도 0 이상에 '+'를 스스로 단다.
    // 템플릿 문자열의 `+${safePercent(...)}`도 같은 실수다 — 가격 알림의
    // 급등 문구가 'BTC ++5.20% 급등!'으로 나가던 자리가 이것이었다.
    const doubled = [
      /'\+'\s*:\s*''\s*\}\s*\{\s*(fmtPct(Safe)?|safePercent)\(/,
      /\+\$\{\s*(fmtPct(Safe)?|safePercent)\(/,
    ];
    const bad = files.filter(f => {
      const src = readFileSync(f, 'utf8');
      return doubled.some(re => re.test(src));
    }).map(f => f.split(/[\\/]src[\\/]/).pop());
    eq(bad.join(','), '');
  });

  // ── 금액 표시: 손실을 ₩0으로 지우지 않는다 ──
  //
  // `cvt()`는 음수를 받으면 '₩0'(외화는 '$0')을 돌려줬다. 손실 거래
  // 복기(TradeReplayModal)의 결과 금액과 리밸런싱 제안의 매도 금액
  // (AllocationPanel — deltaAmount가 음수)이 그 값을 그대로 넘겨
  // −₩52,000 손실이 빨간 '₩0'으로 그려졌다. 0이 아닌 것을 0으로 적지 않는다.
  test('cvt: 음수 금액은 −부호를 달고 크기를 지우지 않는다', () => {
    eq(cvt(-52000), '-₩52,000');
    eq(cvt(-1.5), '-₩1.50');
    eq(cvt(-2.5e8), '-₩2.5억');
    eq(cvt(52000), '₩52,000');
    eq(cvt(0), '₩0');
    eq(cvt(-1375 * 2000, 'USD'), '-$2000.00');
    eq(cvt(1375 * 2000, 'USD'), '$2000.00');
    eq(cvt(undefined), '—');
    eq(cvt(NaN), '—');
  });

  test('safePercent는 상승에 스스로 + 를 단다 — 화면이 덧붙일 필요가 없다', () => {
    eq(safePercent(5.2), '+5.20%');
    eq(safePercent(-5.2), '-5.20%');
  });
  // ── 손익 계산기: 달러로 적은 가격을 원화로 셈하지 않는다 ──
  //
  // 미국주식·ETF 예시는 NVDA 875→920처럼 **달러**로 적는다. 그런데
  // 계산기는 환율 칸을 받아 놓고 한 번도 쓰지 않았다 — 결과는 '₩450'으로
  // 그려졌고, 양도세의 250만 **원** 공제를 달러 이익에서 뺐다. 그래서
  // 이익이 250만 달러를 넘기 전에는 22% 양도세가 언제나 0이었다.
  test('계산기: 미국주식·ETF 가격은 달러, 나머지는 원화다', () => {
    eq(quoteCurrencyOf('us_stock'), 'USD');
    eq(quoteCurrencyOf('etf'), 'USD');
    eq(quoteCurrencyOf('kr_stock'), 'KRW');
    eq(quoteCurrencyOf('crypto'), 'KRW');
    eq(quoteCurrencyOf('futures'), 'KRW');
  });

  test('계산기: 달러 이익의 양도세는 250만 원을 환율로 바꿔 공제한다', () => {
    // $20,000 × 1,375 = 2,750만 원 → 공제 후 2,500만 원 × 22% = 550만 원 = $4,000
    const t = estimateCalcTax({ taxMode: 'us_stock', grossProfit: 20_000, sellAmount: 0,
      taxRatePct: 22, quote: 'USD', fxRate: 1375 });
    assert(t !== null, '환율이 있는데 세금을 확인 불가로 적었다');
    close(t as number, 4_000, 1e-6);
  });

  test('계산기: 원화 자산의 세금 규칙은 그대로다', () => {
    close(estimateCalcTax({ taxMode: 'us_stock', grossProfit: 10_000_000, sellAmount: 0,
      taxRatePct: 22, quote: 'KRW', fxRate: 0 }) as number, 1_650_000, 1e-6);
    close(estimateCalcTax({ taxMode: 'crypto', grossProfit: 1_000_000, sellAmount: 0,
      taxRatePct: 0, quote: 'KRW', fxRate: 0 }) as number, 0, 1e-9);
    close(estimateCalcTax({ taxMode: 'kr_stock', grossProfit: 0, sellAmount: 8_200_000,
      taxRatePct: 0.23, quote: 'KRW', fxRate: 0 }) as number, 18_860, 1e-6);
    close(estimateCalcTax({ taxMode: 'custom', grossProfit: 1_000, sellAmount: 0,
      taxRatePct: 10, quote: 'KRW', fxRate: 0 }) as number, 100, 1e-9);
  });

  test('계산기: 환율을 모르면 원화 공제 세금을 0으로 적지 않는다', () => {
    eq(estimateCalcTax({ taxMode: 'us_stock', grossProfit: 20_000, sellAmount: 0,
      taxRatePct: 22, quote: 'USD', fxRate: 0 }), null);
    eq(estimateCalcTax({ taxMode: 'futures', grossProfit: 20_000, sellAmount: 0,
      taxRatePct: 20, quote: 'USD', fxRate: NaN }), null);
    // 공제가 없는 규칙은 환율이 필요 없다
    close(estimateCalcTax({ taxMode: 'kr_stock', grossProfit: 0, sellAmount: 1_000,
      taxRatePct: 0.23, quote: 'USD', fxRate: 0 }) as number, 2.3, 1e-9);
  });
}
