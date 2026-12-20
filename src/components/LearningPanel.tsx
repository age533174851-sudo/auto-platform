'use client';
// LearningPanel — AI 자기학습. 국면×전략 성과를 분석해 비중을 스스로 교정.
import React, { useState, useEffect, useMemo } from 'react';
import { T } from '@/lib/constants';
import { Brain, TrendingUp, TrendingDown, Check, RefreshCw } from 'lucide-react';
import { buildLearningMatrix, saveLearning, extractInsights, auditToLearnedTrades, learningEvidence } from '@/lib/autotrade/learning';
import { legacyLedgerInfo } from '@/lib/trading/legacyLedger';
import { loadAudit } from '@/lib/autotrade/auditLog';
import { ordersToClosedTrades } from '@/lib/autotrade/retrospect';
import { notifySuccess } from '@/lib/notify/center';

const REGIMES = [
  { key: 'TREND_UP', label: '상승 추세', color: '#22C55E' },
  { key: 'TREND_DOWN', label: '하락 추세', color: '#EF4444' },
  { key: 'RANGE', label: '횡보', color: '#F59E0B' },
  { key: 'VOLATILE', label: '고변동성', color: '#8B5CF6' },
] as const;
const FAMS = [
  { key: 'trend', label: 'Trend' }, { key: 'breakout', label: 'Breakout' },
  { key: 'meanrev', label: 'MeanRev' }, { key: 'grid', label: 'Grid' },
  { key: 'scalp', label: 'Scalp' }, { key: 'dca', label: 'DCA' },
] as const;

// **데모 매매를 두지 않는다.** 예전에는 실제 매매가 모자라면 여기 박힌
// 데모(「횡보 Trend 승률 25%」 등)로 표·인사이트를 그렸고, 화면에 데모
// 표시가 없었으며, 「Tactical에 반영」이 그 표를 AI Tactical 비중에 넣었다.
// 근거가 없으면 없다고 적는다 — 판정은 `learningEvidence` 한 곳에 있다.

export default function LearningPanel() {
  const [matrix, setMatrix] = useState<any>({});
  const [applied, setApplied] = useState(false);

  const evidence = useMemo(() => {
    // 이 패널이 읽는 기록은 옛 원화 장부다. 그 장부가 통계 근거인지는
    // **정본이 정한다**(`legacyLedger.ts` — 지금은 false). 여기서 다시
    // 판단하면 두 곳이 언젠가 갈린다.
    const usableForStats = legacyLedgerInfo('LOCAL_KRW_PAPER')?.usableForStats === true;
    let learned: unknown = null;
    try {
      const raw = localStorage.getItem('tg_paper_account_v1');
      const orders = raw ? JSON.parse(raw)?.orders : [];
      learned = Array.isArray(orders)
        ? auditToLearnedTrades(loadAudit() as any, ordersToClosedTrades(orders))
        : null;
    } catch { learned = null; }
    return learningEvidence(learned, { usableForStats });
  }, []);
  const trades = evidence.trades;
  const canApply = evidence.code === 'LEDGER';

  useEffect(() => { setMatrix(buildLearningMatrix(trades)); }, [trades]);

  const insights = useMemo(() => extractInsights(matrix), [matrix]);

  const apply = () => {
    // 근거 없는 표(빈 표 포함)를 저장하지 않는다 — 저장하면 Tactical이 읽는다.
    if (!canApply) return;
    saveLearning(matrix);
    setApplied(true);
    notifySuccess('학습 적용됨', 'AI Tactical 비중에 반영되었어요');
    setTimeout(() => setApplied(false), 2000);
  };

  const cell = (reg: string, fam: string) => matrix?.[reg]?.[fam];

  return (
    <div style={{ background: 'linear-gradient(145deg,var(--t-card),var(--t-bg))', border: `1px solid ${T.border2}`, borderRadius: 18, padding: '16px', marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 12 }}>
        <div style={{ width: 34, height: 34, borderRadius: 9, background: '#8B5CF61F', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Brain size={18} color="#A78BFA" />
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ color: T.txt, fontWeight: 800, fontSize: 15 }}>AI 자기학습</div>
          <div style={{ color: T.muted, fontSize: 11 }}>국면별 전략 성과로 비중을 스스로 교정</div>
        </div>
      </div>

      {/* 인사이트 */}
      {insights.length > 0 ? (
        <div style={{ marginBottom: 14 }}>
          <div style={{ color: T.muted, fontSize: 11, fontWeight: 700, marginBottom: 8 }}>학습 인사이트</div>
          {insights.map((ins, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, background: (ins.direction === 'up' ? T.grn : T.red) + '10', border: `1px solid ${(ins.direction === 'up' ? T.grn : T.red)}30`, borderRadius: 10, padding: '10px 12px', marginBottom: 6 }}>
              {ins.direction === 'up' ? <TrendingUp size={15} color={T.grn} /> : <TrendingDown size={15} color={T.red} />}
              <span style={{ color: T.sub, fontSize: 11.5, lineHeight: 1.4, flex: 1 }}>{ins.text}</span>
            </div>
          ))}
        </div>
      ) : (
        <div style={{ color: T.muted, fontSize: 12, textAlign: 'center', padding: '16px 0', lineHeight: 1.5 }}>
          {canApply ? '아직 뚜렷한 국면별 차이가 없어요.' : `학습하지 않았습니다 — ${evidence.reason}`}
        </div>
      )}

      {/* 국면×전략 승률 매트릭스 */}
      <div style={{ color: T.muted, fontSize: 11, fontWeight: 700, marginBottom: 8 }}>국면 × 전략 승률</div>
      <div style={{ overflowX: 'auto', marginBottom: 14 }}>
        <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 340 }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left', padding: '4px 6px', color: T.muted, fontSize: 9.5, fontWeight: 700 }}>국면\전략</th>
              {FAMS.map(f => <th key={f.key} style={{ padding: '4px 3px', color: T.muted, fontSize: 9, fontWeight: 700 }}>{f.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {REGIMES.map(reg => (
              <tr key={reg.key}>
                <td style={{ padding: '5px 6px', color: reg.color, fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap' }}>{reg.label}</td>
                {FAMS.map(f => {
                  const c = cell(reg.key, f.key);
                  if (!c || c.trades === 0) return <td key={f.key} style={{ padding: '5px 3px', textAlign: 'center', color: T.border2, fontSize: 10 }}>·</td>;
                  const wr = c.winRate;
                  const col = wr >= 60 ? T.grn : wr >= 45 ? T.ylw : T.red;
                  return (
                    <td key={f.key} style={{ padding: '4px 3px', textAlign: 'center' }}>
                      <div style={{ background: col + '22', color: col, borderRadius: 5, padding: '3px 2px', fontSize: 9.5, fontWeight: 800 }}>{wr.toFixed(0)}%</div>
                      <div style={{ color: T.muted, fontSize: 7.5, marginTop: 1 }}>{c.trades}회</div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <button onClick={apply} disabled={!canApply}
        style={{ width: '100%', minHeight: 44, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, background: canApply ? `linear-gradient(135deg,#8B5CF6,#6D28D9)` : T.alt, color: canApply ? '#fff' : T.muted, border: 'none', borderRadius: 12, fontWeight: 800, fontSize: 13, cursor: canApply ? 'pointer' : 'not-allowed' }}>
        {applied ? <><Check size={15} /> 적용됨</> : <><RefreshCw size={15} /> 학습을 Tactical에 반영</>}
      </button>

      <div style={{ color: T.muted, fontSize: 10, lineHeight: 1.5, marginTop: 10 }}>
        국면별 전략 승률·손익을 학습해 AI Tactical의 비중을 자동 교정합니다(조정계수 0.5~1.5, 표본 3회 이상). 반영하면 다음 배분부터 적용됩니다.
      </div>
    </div>
  );
}
