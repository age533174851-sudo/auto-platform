'use client';
// AdaptiveLeveragePanel — AI 레버리지 자동조절. 위원회+국면+변동성으로 0~5배 결정.
//
// 이 카드는 **실제 봉으로만** 판단한다
// ───────────────────────────────────
// 예전에는 종목 이름의 글자 코드로 만든 사인파를 "시장" 으로 썼다. 그래서
// 화면에 뜨는 배율·국면·ATR·예상 MDD·청산 여유가 전부 **종목 이름의 함수**
// 였다. main 9ba32c72 에서 그 함수를 그대로 돌려 잰 값:
//
//   BTC   1.5× · 보통   · 횡보     · ATR 0.7% · 예상MDD -13% · 청산여유 ~66.7%
//   ETH     1× · 불확실 · 하락 추세 · ATR 1.0% · 예상MDD -10% · 청산여유 ~100%
//   DOGE    3× · 좋음   · 상승 추세 · ATR 0.6% · 예상MDD -20% · 청산여유 ~33.3%
//   BTC·CTB·TCB (글자합 217로 같다) → 셋 다 1.5× ATR 0.7% 횡보
//   그 "가격" 은 100 근처를 오르내렸다 — 실제 BTC 는 85,000 대다.
//
// 어디에도 "예시" 표기가 없었으므로 사용자는 자기 종목의 시장으로 읽는다.
// 그래서 **받은 봉이 없으면 숫자를 적지 않는다.** 0 으로도, 기본값으로도
// 적지 않는다 — 빈 배열을 지표에 넣으면 `computeATR` 이 0 을 돌려주고,
// 화면은 그 0 을 "변동성 안정(ATR 0.0%)" 으로 단정한다.
import React, { useState, useEffect, useMemo } from 'react';
import { T } from '@/lib/constants';
import { Gauge, ShieldAlert, AlertTriangle, Check } from 'lucide-react';
import { computeAdaptiveLeverage, leverageScenarios } from '@/lib/autotrade/adaptiveLeverage';
import { convene } from '@/lib/autotrade/committee';
import { closesFromCandles } from '@/lib/markets/candleCloses';

/** 지표(국면·ATR)가 설 만큼의 봉. 모자라면 숫자를 내지 않는다 */
const MIN_BARS = 40;

export default function AdaptiveLeveragePanel({ symbols = ['BTC', 'ETH', 'SOL'], strategyScore }: { symbols?: string[]; strategyScore?: number }) {
  const [sel, setSel] = useState(symbols[0] || 'BTC');
  const [maxLev, setMaxLev] = useState(5);
  const [fg, setFg] = useState<number>(50);
  /** 선택한 종목의 실제 종가. **못 읽었으면 `null`**(빈 배열이 아니다) */
  const [prices, setPrices] = useState<number[] | null>(null);
  /** 봉을 못 읽은 이유. 읽었으면 `''` */
  const [priceReason, setPriceReason] = useState('봉을 불러오는 중입니다');

  useEffect(() => {
    let alive = true;
    (async () => { try { const r = await fetch('/api/feargreed', { cache: 'no-store' }); const d = await r.json(); if (alive) setFg(d?.crypto?.value ?? d?.value ?? 50); } catch {} })();
    return () => { alive = false; };
  }, []);

  // 종목이 바뀌면 **이전 종목의 봉을 그대로 두지 않는다.** 두면 BTC 를 골랐는데
  // ETH 의 배율이 잠깐 보이고, 그 사이에 사용자가 읽는다.
  useEffect(() => {
    let alive = true;
    setPrices(null);
    setPriceReason('봉을 불러오는 중입니다');
    (async () => {
      try {
        const r = await fetch(
          `/api/market/candles?symbol=${encodeURIComponent(sel.toUpperCase())}USDT`
          + `&interval=1h&market=USDM&limit=300`, { cache: 'no-store' });
        const j = await r.json().catch(() => null);
        if (!alive) return;
        const read = closesFromCandles(j, { min: MIN_BARS });
        setPrices(read.closes);
        setPriceReason(read.reason);
      } catch (e: any) {
        if (!alive) return;
        setPrices(null);
        setPriceReason(`봉을 받지 못했습니다 — ${String(e?.message || e).slice(0, 120)}`);
      }
    })();
    return () => { alive = false; };
  }, [sel]);

  const committee = useMemo(
    () => (prices ? convene({ prices, fearGreed: fg, strategyScore }) : null),
    [prices, fg, strategyScore]);
  const result = useMemo(
    () => (prices && committee
      ? computeAdaptiveLeverage({ prices, committeeBias: committee.finalBias, consensus: committee.consensusStrength, maxLeverage: maxLev })
      : null),
    [prices, committee, maxLev]);
  const scenarios = useMemo(
    () => (result ? leverageScenarios(30, result.estMddPct > 0 ? result.estMddPct / result.leverage : 10) : []),
    [result]);

  const gaugePct = result ? (result.leverage / maxLev) * 100 : 0;

  return (
    <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 16, padding: '16px', marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 12 }}>
        <div style={{ width: 34, height: 34, borderRadius: 9, background: '#F59E0B20', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Gauge size={18} color="#F59E0B" />
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ color: T.txt, fontWeight: 800, fontSize: 15 }}>AI 레버리지 자동조절</div>
          <div style={{ color: T.muted, fontSize: 11 }}>시장 상황에 따라 0~{maxLev}배 자동 조절</div>
        </div>
        {result
          ? <span style={{ background: result.gradeColor + '20', color: result.gradeColor, fontSize: 11, fontWeight: 800, padding: '4px 10px', borderRadius: 7 }}>{result.marketGrade}</span>
          : <span style={{ background: T.alt, color: T.muted, fontSize: 11, fontWeight: 800, padding: '4px 10px', borderRadius: 7 }}>확인 불가</span>}
      </div>

      {/* 종목 */}
      <div style={{ display: 'flex', gap: 6, marginBottom: 14 }}>
        {symbols.slice(0, 5).map(sym => (
          <button key={sym} onClick={() => setSel(sym)}
            style={{ flex: 1, background: sel === sym ? '#F59E0B' : T.alt, color: sel === sym ? '#fff' : T.muted, border: 'none', borderRadius: 8, padding: '7px 4px', fontWeight: 700, fontSize: 12, cursor: 'pointer' }}>
            {sym}
          </button>
        ))}
      </div>

      {/* 봉을 못 읽었다 — 숫자를 적지 않는다 */}
      {result == null ? (
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', background: T.alt, borderRadius: 10, padding: '14px 13px', marginBottom: 14 }}>
          <AlertTriangle size={15} color={T.muted} style={{ flexShrink: 0, marginTop: 1 }} />
          <div>
            <div style={{ color: T.txt, fontSize: 12.5, fontWeight: 700, marginBottom: 3 }}>배율을 계산하지 않았습니다</div>
            <div style={{ color: T.sub, fontSize: 11, lineHeight: 1.5 }}>{priceReason}</div>
            <div style={{ color: T.muted, fontSize: 10.5, lineHeight: 1.5, marginTop: 4 }}>
              추정치로 배율을 적지 않습니다 — 0배라는 뜻도, 안전하다는 뜻도 아닙니다.
            </div>
          </div>
        </div>
      ) : (
        <>
      {/* 배율 게이지 */}
        <div style={{ textAlign: 'center', marginBottom: 14 }}>
          <div style={{ fontSize: 40, fontWeight: 900, color: result.leverage === 0 ? T.red : result.gradeColor, lineHeight: 1 }}>
            {result.leverage === 0 ? '진입 안 함' : `${result.leverage}×`}
          </div>
          <div style={{ height: 8, background: T.alt, borderRadius: 4, overflow: 'hidden', margin: '10px 0 4px' }}>
            <div style={{ height: '100%', width: `${gaugePct}%`, background: result.gradeColor, transition: 'width .3s' }} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, color: T.muted }}>
            <span>0배 (진입 안 함)</span><span>{maxLev}배 (상한)</span>
          </div>
        </div>

        {/* 리스크 지표 */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <div style={{ flex: 1, background: T.alt, borderRadius: 10, padding: '9px 11px' }}>
            <div style={{ color: T.muted, fontSize: 9.5 }}>예상 MDD</div>
            <div style={{ color: result.estMddPct >= 30 ? T.red : result.estMddPct >= 20 ? T.ylw : T.grn, fontSize: 14, fontWeight: 800 }}>-{result.estMddPct}%</div>
          </div>
          <div style={{ flex: 1, background: T.alt, borderRadius: 10, padding: '9px 11px' }}>
            <div style={{ color: T.muted, fontSize: 9.5 }}>청산까지 여유</div>
            <div style={{ color: result.liquidationRiskPct <= 25 ? T.red : T.txt, fontSize: 14, fontWeight: 800 }}>{result.leverage > 0 ? `~${result.liquidationRiskPct}%` : '—'}</div>
          </div>
          <div style={{ flex: 1, background: T.alt, borderRadius: 10, padding: '9px 11px' }}>
            <div style={{ color: T.muted, fontSize: 9.5 }}>변동성 ATR</div>
            <div style={{ color: result.atrPct >= 4 ? T.red : T.txt, fontSize: 14, fontWeight: 800 }}>{result.atrPct.toFixed(1)}%</div>
          </div>
        </div>

        {/* 판단 근거 */}
        <div style={{ marginBottom: 14 }}>
          <div style={{ color: T.muted, fontSize: 11, fontWeight: 700, marginBottom: 8 }}>조절 근거</div>
          {result.reasons.map((r, i) => (
            <div key={i} style={{ display: 'flex', gap: 7, alignItems: 'flex-start', padding: '3px 0' }}>
              <span style={{ width: 5, height: 5, borderRadius: '50%', background: T.acl, flexShrink: 0, marginTop: 6 }} />
              <span style={{ color: T.sub, fontSize: 11.5, lineHeight: 1.4 }}>{r}</span>
            </div>
          ))}
        </div>

        {/* 배율별 시나리오 — "왜 낮은 배율" */}
        <div style={{ color: T.muted, fontSize: 11, fontWeight: 700, marginBottom: 8 }}>배율별 시나리오 (연 30% 전략 가정)</div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', fontSize: 9.5, color: T.muted, padding: '0 2px 5px', borderBottom: `1px solid ${T.border}` }}>
            <span style={{ width: 50 }}>배율</span>
            <span style={{ flex: 1, textAlign: 'right' }}>연수익</span>
            <span style={{ flex: 1, textAlign: 'right' }}>MDD</span>
            <span style={{ width: 60, textAlign: 'right' }}>생존</span>
          </div>
          {scenarios.map(s => (
            <div key={s.lev} style={{ display: 'flex', fontSize: 11.5, padding: '6px 2px', borderBottom: `1px solid ${T.border}`, opacity: s.survives ? 1 : 0.5 }}>
              <span style={{ width: 50, color: s.lev === result.leverage ? result.gradeColor : T.sub, fontWeight: s.lev === result.leverage ? 800 : 600 }}>{s.lev}×{s.lev === result.leverage ? ' ◄' : ''}</span>
              <span style={{ flex: 1, textAlign: 'right', color: T.grn }}>+{s.cagr}%</span>
              <span style={{ flex: 1, textAlign: 'right', color: T.red }}>-{s.mdd}%</span>
              <span style={{ width: 60, textAlign: 'right' }}>
                {s.survives ? <Check size={13} color={T.grn} style={{ display: 'inline' }} /> : <span style={{ color: T.red, fontSize: 10, fontWeight: 700 }}>청산위험</span>}
              </span>
            </div>
          ))}
        </div>        </>
      )}


      {/* 상한 조절 */}
      <div style={{ background: T.alt, borderRadius: 10, padding: '10px 12px', marginBottom: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
          <span style={{ color: T.muted, fontSize: 11 }}>레버리지 상한 (내가 정한 최대)</span>
          <span style={{ color: T.txt, fontSize: 12, fontWeight: 700 }}>{maxLev}배</span>
        </div>
        <input type="range" min={1} max={10} step={1} value={maxLev} onChange={e => setMaxLev(Number(e.target.value))} style={{ width: '100%', accentColor: '#F59E0B' }} />
      </div>

      <div style={{ display: 'flex', gap: 7, alignItems: 'flex-start', background: '#F59E0B10', borderRadius: 10, padding: '11px 13px' }}>
        <ShieldAlert size={14} color="#F59E0B" style={{ flexShrink: 0, marginTop: 1 }} />
        <span style={{ color: T.sub, fontSize: 11, lineHeight: 1.5 }}>배율을 높이면 수익도 커지지만 MDD·청산 위험도 같이 커집니다. 청산당하면 복리가 끊깁니다 — 오래 살아남는 것이 장기 복리의 핵심입니다.</span>
      </div>
    </div>
  );
}
