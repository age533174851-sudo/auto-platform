'use client';
import { A } from '@/lib/theme/colors';
import React, { useState, useEffect, useCallback } from 'react';
import { T } from '@/lib/constants';
import { Card } from './SharedUI';
import { SettingField, SliderField, DefaultHint, settingInput, ResetAll, countChanged } from '@/components/ui/SettingField';
import { TrendingDown, Info } from 'lucide-react';
import { DEFAULT_FEAR_DCA, evaluateFearDca, getDcaState, type FearDcaConfig } from '@/lib/strategies/fearDca';

const CFG_KEY = 'tg_fear_dca_cfg_v1';

export default function FearDcaPage() {
  const [cfg, setCfg] = useState<FearDcaConfig>(DEFAULT_FEAR_DCA);
  const [fng, setFng] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [fngError, setFngError] = useState<string | null>(null);

  const refreshFearGreed = useCallback(async () => {
    try {
      const r = await fetch('/api/feargreed', { cache: 'no-store' });
      const d = await r.json().catch(() => null);
      if (!r.ok || d?.crypto?.value == null) {
        throw new Error(String(d?.error || 'fear_greed_unavailable'));
      }
      setFng(d);
      setFngError(null);
    } catch {
      // 마지막 값을 계속 전략 판단에 쓰지 않는다. 최신 여부를 확인하지
      // 못했으면 '모름'이고, 모르는 값으로 매수/청산하면 안 된다.
      setFng(null);
      setFngError('공포·탐욕 지수를 확인하지 못했습니다');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    try { const r = localStorage.getItem(CFG_KEY); if (r) setCfg({ ...DEFAULT_FEAR_DCA, ...JSON.parse(r) }); } catch {}
    void refreshFearGreed();

    // 페이지를 계속 열어 둬도 값이 바뀌면 반영한다.
    const timer = window.setInterval(() => { void refreshFearGreed(); }, 60_000);
    const onFocus = () => { void refreshFearGreed(); };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refreshFearGreed();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refreshFearGreed]);

  const update = useCallback((patch: Partial<FearDcaConfig>) => {
    setCfg(prev => { const next = { ...prev, ...patch }; try { localStorage.setItem(CFG_KEY, JSON.stringify(next)); } catch {} return next; });
  }, []);

  const rawFng = Number(fng?.crypto?.value);
  const fngVal = Number.isFinite(rawFng) && rawFng >= 0 && rawFng <= 100 ? rawFng : null;
  const decision = fngVal == null
    ? { action: 'blocked' as const, reason: '공포·탐욕 지수를 확인할 수 없어 판단을 중지했습니다', investedPct: 0 }
    : evaluateFearDca(cfg, fngVal, 1);
  const st = typeof window !== 'undefined' ? getDcaState(cfg.asset) : { invested: 0, buyCount: 0 };

  const zoneColor = fngVal == null ? T.muted
    : fngVal <= 20 ? T.red : fngVal <= 40 ? T.ylw : fngVal <= 60 ? T.muted : fngVal <= 80 ? T.acl : T.grn;
  const zoneLabel = fngVal == null ? '확인 불가'
    : fngVal <= 20 ? '극단적 공포' : fngVal <= 40 ? '공포' : fngVal <= 60 ? '중립' : fngVal <= 80 ? '탐욕' : '극단적 탐욕';
  const observedAt = Number(fng?.crypto?.observedAt);
  const observedLabel = Number.isFinite(observedAt) && observedAt > 0
    ? new Date(observedAt).toLocaleString('ko-KR', {
        month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
      })
    : null;

  return (
    <div style={{ padding: '4px 0 20px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <TrendingDown size={20} strokeWidth={2.2} color={T.red} />
        <span style={{ color: T.txt, fontWeight: 900, fontSize: 19 }}>공포 DCA 봇</span>
      </div>
      <div style={{ color: T.muted, fontSize: 12, marginBottom: 14 }}>시장이 극단적 공포일 때만 기계적으로 분할매수</div>

      {/* 현재 F&G */}
      <Card style={{ padding: 18, marginBottom: 12, borderLeft: `3px solid ${zoneColor}` }}>
        {loading ? <div style={{ color: T.muted, fontSize: 13, textAlign: 'center', padding: 12 }}>공포·탐욕 지수 로딩…</div> : (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 8 }}>
              <span style={{ color: T.muted, fontSize: 11, fontWeight: 700 }}>현재 공포·탐욕 지수</span>
              <span style={{ color: zoneColor, fontWeight: 900, fontSize: 13 }}>{zoneLabel}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
              <span style={{ color: zoneColor, fontSize: 38, fontWeight: 900, fontFamily: 'monospace' }}>{fngVal ?? '—'}</span>
              <span style={{ color: T.muted, fontSize: 12 }}>/ 100</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', marginBottom: 8 }}>
              <span style={{ color: fngError ? T.ylw : T.muted, fontSize: 9 }}>
                {fngError || `Alternative.me${observedLabel ? ` · ${observedLabel} 기준` : ''}`}
              </span>
              <button type="button" onClick={() => { void refreshFearGreed(); }}
                style={{ minHeight: 0, padding: '2px 6px', borderRadius: 6, border: `1px solid ${T.border}`,
                  background: T.alt, color: T.sub, fontSize: 9, fontWeight: 700, cursor: 'pointer' }}>
                새로고침
              </button>
            </div>
            <div style={{ height: 8, background: T.alt, borderRadius: 4, overflow: 'hidden', position: 'relative' }}>
              {fngVal != null && (
                <div style={{ position: 'absolute', left: `${fngVal}%`, top: -2, width: 3, height: 12, background: '#fff', borderRadius: 2 }} />
              )}
              <div style={{ height: '100%', width: '100%', background: 'linear-gradient(90deg,#EF4444,#F59E0B,var(--t-sub),#60A5FA,#10B981)' }} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
              <span style={{ color: T.red, fontSize: 8 }}>공포</span>
              <span style={{ color: T.grn, fontSize: 8 }}>탐욕</span>
            </div>
          </>
        )}
      </Card>

      {/* 현재 판단 */}
      <Card style={{ padding: 16, marginBottom: 12, background: decision.action === 'buy' ? A(T.grn,'12') : decision.action === 'exit' ? A(T.acl,'12') : T.card }}>
        <div style={{ color: T.muted, fontSize: 10, fontWeight: 700, marginBottom: 4 }}>봇 현재 판단</div>
        <div style={{ color: decision.action === 'buy' ? T.grn : decision.action === 'exit' ? T.acl : decision.action === 'blocked' ? T.ylw : T.muted, fontWeight: 800, fontSize: 14, marginBottom: 2 }}>
          {decision.action === 'buy' ? '분할매수 신호' : decision.action === 'exit' ? '🔵 청산 신호' : decision.action === 'blocked' ? '매수 제한' : '대기'}
        </div>
        <div style={{ color: T.sub, fontSize: 11, lineHeight: 1.5 }}>{decision.reason}</div>
        <div style={{ marginTop: 8, display: 'flex', gap: 12, fontSize: 10, color: T.muted }}>
          <span>투입률 <b style={{ color: T.txt }}>{(decision.investedPct ?? 0).toFixed(0)}%</b> / {cfg.maxInvestPct}%</span>
          <span>매수 <b style={{ color: T.txt }}>{st.buyCount}</b>회</span>
        </div>
      </Card>

      {/* 설정 */}
      <Card style={{ padding: 16, marginBottom: 12 }}>
        <div style={{ color: T.txt, fontWeight: 700, fontSize: 13, marginBottom: 12 }}>전략 설정</div>

        {/* 기본값을 항상 적는다. "최대 투입비율 85"만 보이면 이게 권장값인지
            내가 올려놓고 잊은 값인지 알 수 없는데, 이 화면의 숫자는 **돈이
            얼마나 들어가는지**를 정한다. 모르고 돌리면 알고 한 결정이 아니다. */}
        <SettingField label="대상 자산" value={cfg.asset} base={DEFAULT_FEAR_DCA.asset}
          onReset={() => update({ asset: DEFAULT_FEAR_DCA.asset })}>
          <input value={cfg.asset} onChange={e => update({ asset: e.target.value.toUpperCase() })}
            style={settingInput(8)} placeholder="BTC" />
        </SettingField>

        {/* 1회 매수금액·전체 시드 — 돈이 얼마나 들어가는지를 정하는 두 숫자다.
            슬라이더로 대략 잡고, 숫자칸으로 정확히 넣는다. 범위를 **크게**
            벗어난 입력(음수·0·2,500만원 등)은 SliderField가 min/max로
            clamp해 잡지만, 범위 안의 10배 오입력(20,000 → 200,000)은
            clamp가 못 막는다 — 그건 노란 '바뀜' 배지와 한 탭 '되돌리기'에
            맡긴다. 슬라이더 바에서 지금 위치가 기본값에서 얼마나
            벗어났는지가 눈에 보이게 하는 것이 이 교체의 핵심 이득이다. */}
        {([
          { k: 'buyPerTime', l: '1회 매수금액', unit: '원', min: 10_000,  max: 10_000_000,  step: 10_000,
            hint: '1만원 ~ 1,000만원. 쿨타임·최대 투입비율과 함께 전체 노출을 결정한다.' },
          { k: 'totalSeed',  l: '전체 시드',   unit: '원', min: 100_000, max: 100_000_000, step: 100_000,
            hint: '10만원 ~ 1억원. 봇이 공포 DCA에 쓸 수 있는 총 자금.' },
        ] as const).map(f => (
          <SliderField key={f.k}
            label={f.l}
            value={(cfg as any)[f.k]}
            base={(DEFAULT_FEAR_DCA as any)[f.k]}
            unit={f.unit}
            min={f.min} max={f.max} step={f.step}
            onChange={v => update({ [f.k]: v } as any)}
            hint={f.hint} />
        ))}

        {([
          { k: 'maxInvestPct', l: '최대 투입비율', unit: '%', min: 10, max: 100, step: 5 },
          { k: 'cooldownDays', l: '쿨타임', unit: '일', min: 1, max: 30, step: 1 },
          { k: 'fearThreshold', l: '공포 매수 기준 (F&G ≤)', unit: '', min: 5, max: 40, step: 5 },
          { k: 'greedExit', l: '탐욕 청산 기준 (F&G ≥)', unit: '', min: 50, max: 90, step: 5 },
        ] as const).map(f => (
          <SettingField key={f.k} grow label={f.l} value={(cfg as any)[f.k]}
            base={(DEFAULT_FEAR_DCA as any)[f.k]} unit={f.unit}
            onReset={() => update({ [f.k]: (DEFAULT_FEAR_DCA as any)[f.k] } as any)}>
            <input type="range" min={f.min} max={f.max} step={f.step} value={(cfg as any)[f.k]}
              onChange={e => update({ [f.k]: parseFloat(e.target.value) } as any)}
              style={{ width: '100%', accentColor: T.acl }} />
          </SettingField>
        ))}

        {/* 선물 토글 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, padding: '10px 12px', background: T.alt, borderRadius: 10 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 7, flexWrap: 'wrap' }}>
              <span style={{ color: T.txt, fontSize: 12, fontWeight: 700 }}>선물 사용</span>
              <DefaultHint now={cfg.useFutures} base={DEFAULT_FEAR_DCA.useFutures}
                onReset={() => update({ useFutures: DEFAULT_FEAR_DCA.useFutures })}/>
            </div>
            <div style={{ color: T.muted, fontSize: 9 }}>DCA는 현물 권장 — 선물은 물타다 청산 위험</div>
          </div>
          <button onClick={() => update({ useFutures: !cfg.useFutures })}
            className="switch" style={{ width: 44, height: 26, borderRadius: 13, border: 'none', cursor: 'pointer', background: cfg.useFutures ? T.red : T.muted, position: 'relative' }}>
            <span style={{ position: 'absolute', top: 3, left: cfg.useFutures ? 21 : 3, width: 20, height: 20, borderRadius: '50%', background: '#fff', transition: 'left .2s' }} />
          </button>
        </div>

        <ResetAll
          changed={countChanged(cfg as any, DEFAULT_FEAR_DCA as any,
            ['asset','buyPerTime','totalSeed','maxInvestPct','cooldownDays','fearThreshold','greedExit','useFutures'])}
          onReset={() => update({ ...DEFAULT_FEAR_DCA, enabled: cfg.enabled })}/>
      </Card>

      {/* 안내 */}
      <div style={{ display: 'flex', gap: 8, padding: '12px 14px', background: A(T.acl,'10'), border: `1px solid ${A(T.acl,'25')}`, borderRadius: 12 }}>
        <Info size={16} color={T.acl} style={{ flexShrink: 0, marginTop: 1 }} />
        <div style={{ color: T.sub, fontSize: 11, lineHeight: 1.6 }}>
          <b style={{ color: T.acl }}>공포 DCA란?</b> 시장이 극단적 공포일 때(F&G ≤ {cfg.fearThreshold}) 남들이 팔 때 분할매수하는 전략입니다.
          쿨타임·최대 투입비율로 한 번에 다 넣는 것을 방지합니다. 백테스트·모의매매로 충분히 검증 후 사용하세요.
        </div>
      </div>
    </div>
  );
}

const inp: React.CSSProperties = { width: '100%', background: T.alt, border: `1px solid ${T.border}`, borderRadius: 8, padding: '10px 12px', color: T.txt, fontSize: 13, outline: 'none' };
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div style={{ marginBottom: 12 }}><div style={{ color: T.muted, fontSize: 10, fontWeight: 700, marginBottom: 4 }}>{label}</div>{children}</div>;
}
