'use client';
import { A } from '@/lib/theme/colors';
import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { notifyError } from '@/lib/notify/center';
import DripSimulator from '@/components/DripSimulator';
import {
  BadgeDollarSign, Briefcase, CalendarDays, ListChecks, Pencil,
} from 'lucide-react';
import { T } from '@/lib/constants';
import { SliderField } from '@/components/ui/SettingField';
import { ErrorBoundary } from '@/components/pages/ErrorBoundary';
import { formatKRW } from '@/lib/format';
import {
  DIVIDEND_UNIVERSE, FREQ_LABEL,
  getUpcomingDividends, estimateAnnualDividends,
  loadDividendHoldings, saveDividendHoldings,
} from '@/lib/accounts/dividends';
import type { DividendHolding, UpcomingDividend } from '@/lib/accounts/dividends';
import { IconBox, IC_SIZE, IC_STROKE } from '@/components/ui/Icon';
import { cardStyle, buttonStyle, F, SP, R, PAGE_STYLE } from '@/components/ui/tokens';

const inp: React.CSSProperties = {
  width: '100%', padding: '12px 14px', minHeight: 48,
  background: T.alt, border: `1px solid ${T.border}`, borderRadius: R.md,
  color: T.txt, fontSize: 14, boxSizing: 'border-box',
};

// ── 수량 입력 기본값 ──
// 배당은 보유 수량으로 수령액이 결정된다. 10주를 100주로 적으면 연 예상
// 배당·DRIP 복리 그래프가 10배로 바뀌는데, 지금은 입력 칸이 그냥 숫자칸
// 하나라 자릿수 하나 어긋나도 그대로 통과한다. SliderField는 범위 바깥
// 값을 clamp 하므로, 흔한 보유 범위를 크게 넘어선 입력(예: 1,000,000주)은
// 100,000주로 잘라서 들여놓고, 사용자가 숫자가 깎인 것을 바로 본다.
//
// base는 "흔한 시작값" 정도의 참고선이다 — 실제 보유 수량은 사용자가
// 직접 적는다. min=0 은 **수정 폼에서 0을 적어 삭제하는 기존 경로**를
// 유지하기 위해서다 (수정 모달에는 삭제 버튼이 따로 없다). max=100,000은
// 소매 투자자 기준 보유량을 넉넉히 덮으면서(미국 ETF는 수만 주 보유도
// 가능), 100만 단위 자릿수 오류는 걸러내는 선.
const DIVIDEND_FORM_DEFAULTS = {
  shares: { base: 10, min: 0, max: 100000, step: 1 },
} as const;

const USD_TO_KRW = 1375;
const toKRW = (amount: number, currency: 'USD'|'KRW') => currency === 'USD' ? amount * USD_TO_KRW : amount;
const daysUntil = (d: Date) => Math.ceil((d.getTime() - Date.now()) / 86400000);

function DividendInner({ currency = 'KRW' }: { currency?: string }) {
  const [tab, setTab] = useState<'upcoming'|'holdings'|'all'>('upcoming');
  const [holdings, setHoldings] = useState<DividendHolding[]>([]);
  const [filterMyOnly, setFilterMyOnly] = useState(true);
  const [editingSymbol, setEditingSymbol] = useState<string | null>(null);
  // NaN = "아직 안 적음". 0 으로 두면 숫자칸에 "0"이 보이고 추가 버튼이
  // 깨어 있는 것처럼 읽힌다. NaN + Number.isFinite 로 걸러서 숫자칸이
  // 비워진 채로 보이고, 저장 버튼도 꺼져 있게 한다.
  const [draftShares, setDraftShares] = useState<number>(NaN);
  const [addSymbol, setAddSymbol] = useState('');
  const [addShares, setAddShares] = useState<number>(NaN);

  useEffect(() => {
    try { setHoldings(loadDividendHoldings()); } catch (e) { console.error('[div] load', e); setHoldings([]); }
  }, []);

  const persist = useCallback((next: DividendHolding[]) => {
    setHoldings(next);
    try { saveDividendHoldings(next); } catch (e) { console.warn('[div] save', e); }
  }, []);

  const upcoming = useMemo(() => {
    const symbols = filterMyOnly && holdings.length > 0 ? holdings.map(h => h.symbol) : undefined;
    return getUpcomingDividends(3, symbols);
  }, [holdings, filterMyOnly]);

  const annualEsts = useMemo(() => estimateAnnualDividends(holdings), [holdings]);
  const totalAnnualKRW = useMemo(() => annualEsts.reduce((s, e) => s + toKRW(e.annualDividend, e.currency), 0), [annualEsts]);
  const monthlyKRW = totalAnnualKRW / 12;

  type UpcomingWithPayment = UpcomingDividend & { shares: number; payment: number; paymentKRW: number };
  const holdingsUpcoming = useMemo<UpcomingWithPayment[]>(() => {
    if (holdings.length === 0) return [];
    const symbols = holdings.map(h => h.symbol);
    const all = getUpcomingDividends(3, symbols);
    return all.map(u => {
      const h = holdings.find(x => x.symbol === u.symbol);
      const shares = h?.shares || 0;
      const payment = u.paymentPerShare * shares;
      return { ...u, shares, payment, paymentKRW: toKRW(payment, u.currency) };
    });
  }, [holdings]);

  const addHolding = () => {
    if (!addSymbol.trim()) return;
    if (!Number.isFinite(addShares) || addShares <= 0) { notifyError('수량을 정확히 입력하세요.'); return; }
    const s = addSymbol.toUpperCase().trim();
    if (!DIVIDEND_UNIVERSE.find(d => d.symbol === s)) {
      notifyError(`${s}는 배당 데이터베이스에 없는 종목입니다.`);
      return;
    }
    persist([...holdings.filter(h => h.symbol !== s), { symbol: s, shares: addShares }]);
    setAddSymbol(''); setAddShares(NaN);
  };

  const updateHolding = (symbol: string) => {
    if (!Number.isFinite(draftShares) || draftShares < 0) return;
    if (draftShares === 0) persist(holdings.filter(h => h.symbol !== symbol));
    else persist(holdings.map(h => h.symbol === symbol ? { ...h, shares: draftShares } : h));
    setEditingSymbol(null); setDraftShares(NaN);
  };

  return (
    <div style={PAGE_STYLE}>
      {/* 헤더 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, marginBottom: SP.md }}>
        <IconBox tone="green" size="md"><BadgeDollarSign size={IC_SIZE.md} strokeWidth={IC_STROKE} /></IconBox>
        <div>
          <div style={F.title}>배당 캘린더</div>
          <div style={F.caption}>다가오는 배당락일 · 예상 수령액 · 연 배당수익 추정</div>
        </div>
      </div>

      <DripSimulator currency={currency} />

      {/* 요약 카드 */}
      <div style={cardStyle({ marginBottom: SP.md })}>
        <div style={{ display: 'flex', gap: SP.md, flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 140 }}>
            <div style={F.caption}>연 예상 배당</div>
            <div style={{ ...F.numL, color: T.grn, marginTop: 2 }}>{formatKRW(totalAnnualKRW)}</div>
            <div style={{ ...F.muted, marginTop: 2 }}>월평균 {formatKRW(monthlyKRW)}</div>
          </div>
          <div style={{ flex: 1, minWidth: 140 }}>
            <div style={F.caption}>보유 배당 종목</div>
            <div style={{ ...F.numL, color: T.acl, marginTop: 2 }}>{holdings.length}개</div>
            <div style={{ ...F.muted, marginTop: 2 }}>3개월 내 {upcoming.length}건 배당</div>
          </div>
        </div>
      </div>

      {/* 탭 */}
      <div style={{ display: 'flex', gap: SP.xs, marginBottom: SP.md, overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
        {([
          ['upcoming', '다가오는 배당', CalendarDays],
          ['holdings', '내 배당주',     Briefcase],
          ['all',      '지원 종목',     ListChecks],
        ] as const).map(([id, label, Ic]) => (
          <button key={id} onClick={() => setTab(id)}
            style={{ ...buttonStyle('ghost', 'md'), flexShrink: 0,
              background: tab === id ? T.acg : 'transparent',
              color: tab === id ? T.acl : T.sub,
              border: `1px solid ${tab === id ? T.acl : T.border}` }}>
            <Ic size={IC_SIZE.sm} strokeWidth={IC_STROKE} /> {label}
          </button>
        ))}
      </div>

      {/* 다가오는 배당 */}
      {tab === 'upcoming' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm + 2 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', minHeight: 36 }}>
            <input type="checkbox" checked={filterMyOnly} onChange={e => setFilterMyOnly(e.target.checked)} style={{ width: 18, height: 18 }} />
            <span style={F.body}>내 보유 종목만</span>
          </label>

          {(filterMyOnly ? holdingsUpcoming : upcoming).length === 0 ? (
            <div style={cardStyle({ textAlign: 'center', padding: '40px 20px' })}>
              <div style={F.muted}>{filterMyOnly ? '내 보유 배당 종목의 3개월 배당이 없습니다.' : '3개월 배당 일정이 없습니다.'}</div>
            </div>
          ) : (
            (filterMyOnly ? holdingsUpcoming : upcoming).map((d, i) => {
              const days = daysUntil(d.exDate);
              const dayColor = days <= 3 ? T.red : days <= 14 ? T.ylw : T.acl;
              const withPayment = 'paymentKRW' in d ? (d as UpcomingWithPayment) : null;
              return (
                <div key={`${d.symbol}-${i}`} style={cardStyle({ padding: SP.md })}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: SP.sm + 2 }}>
                    <div style={{ minWidth: 58, textAlign: 'center', padding: 8, background: dayColor + '22', borderRadius: R.md }}>
                      <div style={{ color: dayColor, fontWeight: 900, fontSize: 20 }}>{days}</div>
                      <div style={{ color: dayColor, fontSize: 9, fontWeight: 700 }}>일 남음</div>
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ ...F.section, fontSize: 13 }}>{d.symbol}</span>
                        <span style={{ ...F.muted, fontWeight: 500 }}>{d.name}</span>
                      </div>
                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 4, ...F.caption }}>
                        <span>배당락 {d.exDate.toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' })}</span>
                        <span style={{ color: T.muted }}>지급 {d.payDate.toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' })}</span>
                      </div>
                      <div style={{ marginTop: 6, fontSize: 12 }}>
                        <span style={F.muted}>1주당 </span>
                        <span style={{ color: T.txt, fontWeight: 700 }}>{d.currency === 'USD' ? `$${d.paymentPerShare.toFixed(3)}` : `${d.paymentPerShare.toLocaleString()}원`}</span>
                        <span style={{ ...F.muted, marginLeft: 8 }}>· {FREQ_LABEL[d.frequency]} · {d.yieldPct.toFixed(1)}%</span>
                      </div>
                      {withPayment && withPayment.shares > 0 && (
                        <div style={{ marginTop: SP.sm, padding: '10px 12px', background: A(T.grn,'15'), borderRadius: R.md, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={F.muted}>예상 수령액 ({withPayment.shares}주)</span>
                          <span style={{ ...F.numM, color: T.grn }}>{formatKRW(withPayment.paymentKRW)}</span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* 내 배당주 */}
      {tab === 'holdings' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm + 2 }}>
          <div style={cardStyle()}>
            <div style={F.section}>＋ 보유 종목 추가/수정</div>
            {/* 심볼 — 종목 이름은 자유 입력 */}
            <div style={{ marginTop: SP.sm }}>
              <input value={addSymbol} onChange={e => setAddSymbol(e.target.value)} placeholder="심볼 (예: SCHD)" style={inp} />
            </div>
            {/* 수량 — 자릿수 하나 어긋나면 배당·DRIP 그래프가 10배로 바뀐다.
                SliderField가 범위 바깥 입력을 clamp 하므로, 100,000주를 넘기면 눈에 띄게 잘린다. */}
            <div style={{ marginTop: SP.sm }}>
              <SliderField
                label="수량"
                unit="주"
                value={addShares}
                base={DIVIDEND_FORM_DEFAULTS.shares.base}
                min={DIVIDEND_FORM_DEFAULTS.shares.min}
                max={DIVIDEND_FORM_DEFAULTS.shares.max}
                step={DIVIDEND_FORM_DEFAULTS.shares.step}
                onChange={setAddShares}
                hint="자릿수 하나 어긋나면 연 배당·DRIP 복리 그래프가 10배로 바뀐다. 10만 주를 넘는 입력은 clamp 된다."
              />
            </div>
            <button onClick={addHolding} style={{ ...buttonStyle('primary'), width: '100%', marginTop: SP.sm }}>저장</button>
            <div style={{ ...F.muted, marginTop: 6 }}>지원 종목 탭에서 사용 가능한 심볼 확인</div>
          </div>

          {annualEsts.length === 0 ? (
            <div style={cardStyle({ textAlign: 'center', padding: '30px 20px' })}>
              <div style={F.muted}>보유 종목을 추가하면 예상 배당이 표시됩니다.</div>
            </div>
          ) : (
            annualEsts.map(est => (
              <div key={est.symbol} style={cardStyle({ padding: SP.md })}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ ...F.section, fontSize: 13 }}>{est.symbol}</span>
                      <span style={{ ...F.muted, fontWeight: 500 }}>{est.name}</span>
                    </div>
                    <div style={{ ...F.caption, marginTop: 4 }}>
                      {est.shares}주 보유 · {FREQ_LABEL[est.frequency]} · {est.yieldPct.toFixed(1)}%
                    </div>
                  </div>
                  <button onClick={() => { setEditingSymbol(est.symbol); setDraftShares(est.shares); }}
                    style={{ ...buttonStyle('ghost', 'sm'), gap: 4 }}>
                    <Pencil size={13} strokeWidth={IC_STROKE} /> 수정
                  </button>
                </div>
                <div style={{ marginTop: SP.sm, padding: '10px 12px', background: A(T.grn,'15'), borderRadius: R.md, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={F.caption}>연 예상 배당</span>
                  <span style={{ ...F.numM, color: T.grn }}>{formatKRW(toKRW(est.annualDividend, est.currency))}</span>
                </div>
                {editingSymbol === est.symbol && (
                  <div style={{ marginTop: 8, padding: SP.sm, background: T.alt, borderRadius: R.md }}>
                    {/* 수정도 추가와 같은 clamp 범위. 0을 적으면 종목 삭제(이 폼에
                        삭제 버튼이 따로 없기 때문에 min=0 을 둔다). */}
                    <SliderField
                      label="수량"
                      unit="주"
                      value={draftShares}
                      base={est.shares}
                      min={DIVIDEND_FORM_DEFAULTS.shares.min}
                      max={DIVIDEND_FORM_DEFAULTS.shares.max}
                      step={DIVIDEND_FORM_DEFAULTS.shares.step}
                      onChange={setDraftShares}
                      hint="0을 적고 확인하면 이 종목을 삭제합니다."
                    />
                    <div style={{ display: 'flex', gap: 6, marginTop: SP.sm }}>
                      <button onClick={() => updateHolding(est.symbol)} style={{ ...buttonStyle('primary'), flex: 1 }}>확인</button>
                      <button onClick={() => { setEditingSymbol(null); setDraftShares(NaN); }} style={{ ...buttonStyle('ghost'), flex: 1 }}>취소</button>
                    </div>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* 지원 종목 */}
      {tab === 'all' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ ...F.muted, marginBottom: 4 }}>현재 {DIVIDEND_UNIVERSE.length}개 종목 지원</div>
          {DIVIDEND_UNIVERSE.map(u => (
            <div key={u.symbol} style={{ padding: '12px 14px', background: T.card, border: `1px solid ${T.border}`, borderRadius: R.md, display: 'flex', alignItems: 'center', gap: SP.sm }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ color: T.txt, fontWeight: 700, fontSize: 13 }}>{u.symbol}</span>
                  <span style={{ ...F.muted, fontWeight: 500 }}>{u.name}</span>
                </div>
                <div style={{ ...F.muted, marginTop: 2 }}>
                  {FREQ_LABEL[u.frequency]} · 지급월: {u.payMonths.join(', ')}월
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ ...F.numS, color: T.grn }}>{u.yieldPct.toFixed(1)}%</div>
                <div style={{ ...F.muted, fontSize: 9 }}>{u.currency}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function DividendCalendarPage(props: { currency?: string }) {
  return <ErrorBoundary><DividendInner {...props} /></ErrorBoundary>;
}
