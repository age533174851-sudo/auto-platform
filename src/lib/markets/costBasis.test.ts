// src/lib/markets/costBasis.test.ts
//
// 이 계산이 틀리면 화면의 수익률이 통째로 틀린다.
// 특히 "보유 수량"이 실제보다 많게 나오면, 그 수량으로 매도를 걸었다가
// 거래소에서 거부된다.
import { test, assert, eq } from '../../test/harness';
import { computeCostBasis, unrealizedPnl, type SpotTrade } from './costBasis';

const buy = (qty: number, price: number, fee = 0, feeAsset = 'USDT'): SpotTrade =>
  ({ isBuyer: true, qty, price, commission: fee, commissionAsset: feeAsset, baseAsset: 'BTC', quoteAsset:'USDT' });
const sell = (qty: number, price: number, fee = 0, feeAsset = 'USDT'): SpotTrade =>
  ({ isBuyer: false, qty, price, commission: fee, commissionAsset: feeAsset, baseAsset: 'BTC', quoteAsset:'USDT' });

const near = (a: number|null, b: number, eps = 1e-9) => a!==null&&Math.abs(a - b) < eps;

export function runCostBasisTests() {
  console.log('[현물 원가 — 평균 매수가]');

  test('여러 번 사면 이동평균이 된다', () => {
    const r = computeCostBasis([buy(1, 100), buy(1, 200)]);
    eq(r.qty, 2);
    assert(near(r.avgPrice!, 150), String(r.avgPrice));
  });

  test('일부를 팔아도 평균 단가는 그대로다', () => {
    const r = computeCostBasis([buy(1, 100), buy(1, 200), sell(1, 300)]);
    eq(r.qty, 1);
    assert(near(r.avgPrice!, 150), '매도 후 단가가 흔들렸다: ' + r.avgPrice);
    assert(near(r.realizedPnl, 150), String(r.realizedPnl));
  });

  test('전량 매도하면 평균가는 0이 아니라 null이다', () => {
    const r = computeCostBasis([buy(1, 100), sell(1, 120)]);
    eq(r.qty, 0);
    eq(r.avgPrice, null, '보유가 없는데 "0원에 샀다"로 표시된다');
    assert(near(r.realizedPnl, 20), String(r.realizedPnl));
  });

  test('거래가 없으면 보유도 평균가도 없다', () => {
    const r = computeCostBasis([]);
    eq(r.qty, 0);
    eq(r.avgPrice, null);
    eq(r.realizedPnl, 0);
  });

  console.log('[현물 원가 — 수수료]');

  test('매수 수수료를 코인으로 내면 받은 수량이 줄어든다', () => {
    // 1 BTC를 사고 수수료로 0.001 BTC를 냈으면 실제로 받은 건 0.999
    const r = computeCostBasis([buy(1, 100, 0.001, 'BTC')]);
    assert(near(r.qty, 0.999), `보유 수량이 틀리면 매도가 거부된다: ${r.qty}`);
    // 원가는 낸 돈(100) 기준이므로 단가는 100보다 높아진다
    assert(r.avgPrice! > 100, String(r.avgPrice));
  });

  test('매수 수수료를 USDT로 내면 수량은 그대로다', () => {
    const r = computeCostBasis([buy(1, 100, 0.1, 'USDT')]);
    eq(r.qty, 1);
    assert(near(r.avgPrice!, 100.1), String(r.avgPrice));
  });

  test('매도 수수료는 실현손익에서 뺀다', () => {
    const r = computeCostBasis([buy(1, 100), sell(1, 120, 0.5, 'USDT')]);
    assert(near(r.realizedPnl, 19.5), `수수료가 반영되지 않았다: ${r.realizedPnl}`);
  });

  test('매도 수수료를 기초자산으로 내면 매도분과 수수료분을 모두 차감한다', () => {
    const r = computeCostBasis([buy(2, 100), sell(1, 120, 0.1, 'BTC')]);
    assert(near(r.qty, 0.9), `매도 1 + 수수료 0.1 이후 잔량: ${r.qty}`);
    assert(near(r.avgPrice!, 100), '남은 코인의 이동평균 원가는 변하지 않는다');
    // 수수료 코인도 보유 원가를 소비한다. 현금 유입 120 - 소비 원가 110.
    assert(near(r.realizedPnl, 10), String(r.realizedPnl));
    const marked = unrealizedPnl(r, 120)!;
    assert(near(r.realizedPnl + marked.pnl, 120 + 0.9 * 120 - 200), '현금+잔고 가치가 총손익과 맞지 않는다');
  });

  test('기초자산 매도 수수료가 잔량까지 소진하면 유령 보유와 평균가가 남지 않는다', () => {
    const r = computeCostBasis([buy(0.9, 100), sell(0.8, 120, 0.1, 'BTC')]);
    eq(r.qty, 0);
    eq(r.avgPrice, null);
    assert(near(r.realizedPnl, 6), `현금 유입96 - 원가90: ${r.realizedPnl}`);
    eq(unrealizedPnl(r, 120), null);
  });

  test('분할 매도·재매수·기초자산 수수료를 재생해도 현금과 잔량이 보존된다', () => {
    const trades = [buy(2, 100), sell(0.5, 130, 0.01, 'BTC'), buy(0.5, 110), sell(0.5, 140, 0.02, 'BTC')];
    const r = computeCostBasis(JSON.parse(JSON.stringify(trades)));
    assert(near(r.qty, 1.47), String(r.qty));
    assert(near(r.avgPrice!, 204 / 1.99), String(r.avgPrice));
    assert(near(r.realizedPnl + unrealizedPnl(r, 140)!.pnl, 85.8), '현금135 + 잔량205.8 - 매수255');
    eq(JSON.stringify(r), JSON.stringify(computeCostBasis(trades)), '같은 체결 내역 재생 결과가 달라졌다');
  });

  test('알려진 보유를 넘는 매도·수수료 기록이 음수 잔량이나 가짜 수수료 원가를 만들지 않는다', () => {
    const r = computeCostBasis([buy(1, 100), sell(3, 120, 0.1, 'BTC')]);
    eq(r.qty, 0);
    eq(r.avgPrice, null);
    eq(r.realizedPnl,null,'기록에 없는 입고 원가로 순손익을 확정하면 안 된다');
  });

  test('수수료 합계를 따로 센다', () => {
    const r = computeCostBasis([buy(1, 100, 0.1), sell(1, 120, 0.2)]);
    assert(near(r.feePaid, 0.3), String(r.feePaid));
  });

  console.log('[현물 원가 — 이상한 입력]');

  test('보유보다 많이 팔린 기록이 있어도 음수 보유가 되지 않는다', () => {
    // 이체로 들어온 코인을 판 경우 등. 현물에 마이너스 보유는 없다.
    const r = computeCostBasis([buy(1, 100), sell(3, 120)]);
    eq(r.qty, 0, '음수 보유가 생겼다 — 현물에는 공매도가 없다');
    assert(r.avgPrice === null);
    eq(r.realizedPnl,null);
  });

  test('수량이 0이거나 값이 이상한 체결은 건너뛴다', () => {
    const r = computeCostBasis([
      buy(1, 100),
      { isBuyer: true, qty: 0, price: 100, commission: 0, commissionAsset: 'USDT', baseAsset: 'BTC' },
      { isBuyer: true, qty: NaN, price: 100, commission: 0, commissionAsset: 'USDT', baseAsset: 'BTC' },
    ]);
    eq(r.qty, 1);
  });

  test('전량 매도 후 부동소수점 찌꺼기가 남지 않는다', () => {
    const r = computeCostBasis([buy(0.1, 100), buy(0.2, 100), sell(0.30000000000000004, 100)]);
    eq(r.qty, 0, `찌꺼기가 남으면 "0.0000000001개 보유"가 된다: ${r.qty}`);
  });

  console.log('[현물 원가 — 평가 손익]');

  test('평가 손익과 수익률을 낸다', () => {
    const basis = computeCostBasis([buy(2, 100)]);
    const u = unrealizedPnl(basis, 120);
    assert(u !== null && near(u.pnl, 40), String(u?.pnl));
    assert(u !== null && near(u.pct, 20), String(u?.pct));
  });

  test('평균가나 현재가를 모르면 계산하지 않는다', () => {
    eq(unrealizedPnl(computeCostBasis([]), 120), null, '보유가 없는데 손익을 냈다');
    eq(unrealizedPnl(computeCostBasis([buy(1, 100)]), null), null, '현재가 없이 손익을 냈다');
  });
}
