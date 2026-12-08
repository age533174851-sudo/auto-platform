'use client';
// src/components/terminal/LeftRail.tsx
//
// 좌측 — 시장 · AI · 뉴스 · 일정.
//
// 여기서 갱신되는 것은 전부 **이 컴포넌트 안에** 둔다.
// 뉴스를 상위로 끌어올리면 30초마다 중앙 차트까지 다시 그려진다.
// 그래서 fetch도 상태도 여기서 끝낸다 — 밖으로 새어 나가는 것은
// "종목을 골랐다"는 이벤트 하나뿐이다.
import React, { memo, useEffect, useState } from 'react';
import { C, FS, NUM, tabStyle, chip, fmtPrice, pnlColor } from './theme';
import { useTerminal } from './TerminalContext';
import { SymbolSearch } from './SymbolSearch';
// **청산가·청산거리 판정은 한 곳이다.** 0 은 "못 구했다"이고
// 가격이 아니다 — 화면이 그 약속을 안 지켜 "0.00" 을 적고 있었다.
import { liquidationShown } from '@/lib/ui/display';

type Tab = '시장' | 'AI' | '뉴스' | '일정';
const TABS: Tab[] = ['시장', 'AI', '뉴스', '일정'];

// ── 시장 ──────────────────────────────────────────────
// 상단 종목 선택과 **같은 컴포넌트**를 쓴다. 목록이 두 벌이면
// 한쪽에만 즐겨찾기가 반영되는 식으로 어긋난다.
function MarketList() {
  const { symbol, setSymbol, favorites, toggleFavorite } = useTerminal();
  return (
    <SymbolSearch
      embedded
      current={symbol.id}
      favorites={favorites}
      onToggleFav={toggleFavorite}
      onPick={setSymbol}
    />
  );
}

// ── 09시 전략 판정 ────────────────────────────────────
// AI 탭에는 범용 코멘트 대신 이 화면의 전략이 지금 뭐라고 하는지를 띄운다.
// 남의 지표를 옮겨오는 것보다 내 전략의 오늘 판단이 훨씬 쓸모 있다.
function StrategyView() {
  const { symbol, auth } = useTerminal();
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  const run = async () => {
    if (!auth) { setErr('로그인이 필요합니다'); return; }
    setLoading(true); setErr('');
    try {
      const r = await fetch('/api/autotrade/daily-ladder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify({ symbol: symbol.id, dryRun: true }),
      });
      const j = await r.json();
      if (!j?.ok) setErr(j?.error || '판단 실패');
      setD(j);
    } catch (e: any) { setErr(e?.message || '요청 실패'); }
    finally { setLoading(false); }
  };

  useEffect(() => { setD(null); setErr(''); }, [symbol.id]);

  const side = d?.battle?.side;
  return (
    <div style={{ padding: 12, fontSize: FS.small, color: C.dim, lineHeight: 1.6 }}>
      <button onClick={run} disabled={loading} style={{
        width: '100%', minHeight: 38, background: C.accentBg, color: C.accent,
        border: `1px solid ${C.accent}44`, borderRadius: 8,
        fontSize: FS.small, fontWeight: 700, marginBottom: 10,
        cursor: loading ? 'default' : 'pointer', opacity: loading ? 0.6 : 1,
      }}>
        {loading ? '판단 중…' : `${symbol.id.replace(/USDT$/, '')} 오늘 판단 미리보기`}
      </button>

      {err && (
        <div style={{
          padding: '8px 10px', borderRadius: 8, background: C.warnBg,
          color: C.warn, marginBottom: 8,
        }}>{err}</div>
      )}

      {d && (
        <>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <span style={d.approved ? chip(C.up, C.upBg) : chip(C.dim)}>
              {d.approved ? '진입 조건 충족' : '오늘 진입 없음'}
            </span>
            {side && (
              <span style={chip(side === 'LONG' ? C.up : C.down,
                                side === 'LONG' ? C.upBg : C.downBg)}>{side}</span>
            )}
          </div>
          <div style={{ color: C.text }}>{d.reason}</div>
          {d.plan && (
            <div style={{ marginTop: 10, background: C.raised, borderRadius: 8, padding: '10px 12px' }}>
              <Row k="방향" v={d.plan.side}/>
              <Row k="배율" v={`${d.plan.leverage}x`}/>
              <Row k="증거금" v={`$${Number(d.plan.requiredMargin).toFixed(2)}`}/>
              <Row k="명목가" v={`$${Number(d.plan.positionSize).toFixed(0)}`}/>
              {(() => {
                // 정본이 셋을 같이 정한다 — 가격 글자 · 거리 글자 · 경고.
                // 둘을 따로 적으면 "청산가 확인 불가 · 청산거리 0.00%" 처럼
                // 한 화면이 두 말을 하게 된다.
                const liq = liquidationShown(d.plan.liquidationPrice, d.plan.liquidationDistancePct);
                return <>
                  <Row k="청산가" v={liq.price.text}/>
                  <Row k="청산거리" v={liq.distance.text} warn={liq.warn}/>
                </>;
              })()}
            </div>
          )}
          <div style={{ marginTop: 8, color: C.faint, fontSize: FS.micro }}>
            미리보기입니다 — 주문은 나가지 않습니다 (dryRun)
          </div>
        </>
      )}
    </div>
  );
}

function Row({ k, v, warn }: { k: string; v: any; warn?: boolean }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}>
      <span style={{ color: C.faint }}>{k}</span>
      <span style={{ ...NUM, color: warn ? C.down : C.text, fontWeight: warn ? 700 : 600 }}>{v}</span>
    </div>
  );
}

// ── 뉴스 ──────────────────────────────────────────────
function NewsList() {
  const [items, setItems] = useState<any[] | null>(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch('/api/news?limit=15');
        const d = await r.json();
        if (!alive) return;
        const list = Array.isArray(d?.articles) ? d.articles
          : Array.isArray(d?.results) ? d.results
          : Array.isArray(d) ? d : [];
        setItems(list);
      } catch { if (alive) setItems([]); }
    })();
    return () => { alive = false; };
  }, []);

  if (items === null) return <Empty t="불러오는 중…"/>;
  if (!items.length) return <Empty t="표시할 뉴스가 없습니다"/>;

  return (
    <div>
      {items.slice(0, 15).map((n, i) => (
        <a key={i} href={n.url || n.link || '#'} target="_blank" rel="noreferrer" style={{
          display: 'block', padding: '10px 12px', borderBottom: `1px solid ${C.hair}`,
          color: C.dim, fontSize: FS.small, lineHeight: 1.5, textDecoration: 'none',
        }}>
          <div style={{ color: C.text }}>{n.title || n.headline || '(제목 없음)'}</div>
          <div style={{ color: C.faint, fontSize: FS.micro, marginTop: 3 }}>
            {n.source?.name || n.source || n.publisher || ''}
          </div>
        </a>
      ))}
    </div>
  );
}

// ── 일정 ──────────────────────────────────────────────
function ScheduleList() {
  const { mode } = useTerminal();
  // 이 전략의 유일한 시각 기준은 09:00 KST다. 남은 시간을 계속 보여준다.
  const [left, setLeft] = useState('');
  useEffect(() => {
    const tick = () => {
      const now = new Date();
      const kst = new Date(now.getTime() + (9 * 60 + now.getTimezoneOffset()) * 60_000);
      const next = new Date(kst);
      next.setHours(9, 0, 0, 0);
      if (kst.getTime() >= next.getTime()) next.setDate(next.getDate() + 1);
      const ms = next.getTime() - kst.getTime();
      const h = Math.floor(ms / 3_600_000);
      const m = Math.floor((ms % 3_600_000) / 60_000);
      const s = Math.floor((ms % 60_000) / 1000);
      setLeft(`${h}시간 ${m}분 ${s}초`);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, []);

  return (
    <div style={{ padding: 12, fontSize: FS.small, color: C.dim, lineHeight: 1.6 }}>
      <div style={{ color: C.faint, fontSize: FS.micro }}>다음 09:00 KST 일봉 전환까지</div>
      <div style={{ ...NUM, color: C.accent, fontSize: 22, fontWeight: 700, margin: '4px 0 14px' }}>
        {left}
      </div>

      <div style={{ background: C.raised, borderRadius: 8, padding: '10px 12px' }}>
        <Row k="운영 모드" v={mode.unknown ? '확인 불가' : mode.label.split(' —')[0]}/>
        <Row k="주문 전송" v={mode.unknown ? '?' : mode.sendsOrders ? '보냄' : '안 보냄'}/>
        <Row k="실제 자금" v={mode.unknown ? '?' : mode.realMoney ? '사용' : '미사용'}
             warn={mode.realMoney}/>
      </div>

      <div style={{ marginTop: 12, color: C.faint, fontSize: FS.micro, lineHeight: 1.6 }}>
        09:00 전환 → 10~30분 관찰 → 1회 진입 → 다음 09:00 청산.
        이 화면의 모든 판단은 이 순서를 전제로 합니다.
      </div>
    </div>
  );
}

function Empty({ t }: { t: string }) {
  return (
    <div style={{ padding: '28px 16px', textAlign: 'center', color: C.faint, fontSize: FS.small }}>{t}</div>
  );
}

/**
 * 좁은 종목 레일 (64px).
 *
 * 상단 종목 선택·펼친 레일과 **같은 목록**을 쓴다(useTerminal의 symbols).
 * 목록이 두 벌이면 한쪽에만 즐겨찾기가 반영되는 식으로 어긋난다.
 */
function CompactMarketRail() {
  const { symbol, setSymbol, symbols, favorites } = useTerminal();
  // 즐겨찾기를 위로. 없으면 전체 순서 그대로.
  const list = [...symbols].sort((a, b) => {
    const fa = favorites.includes(a.id) ? 0 : 1;
    const fb = favorites.includes(b.id) ? 0 : 1;
    return fa - fb;
  });
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minWidth: 0 }}>
      <div style={{
        padding: '6px 0', textAlign: 'center', flexShrink: 0,
        borderBottom: `1px solid ${C.hair}`,
        color: C.faint, fontSize: FS.micro, fontWeight: 700,
      }}>종목</div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {list.map(s => {
          const on = s.id === symbol.id;
          return (
            <button key={s.id} type="button"
              data-symbol={s.id}
              onClick={() => setSymbol(s)}
              title={`${s.display} · ${s.nameKr}`}
              style={{
                width: '100%', minHeight: 40, padding: '5px 2px', cursor: 'pointer',
                display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1,
                background: on ? C.active : 'transparent',
                border: 'none',
                borderLeft: `2px solid ${on ? C.accent : 'transparent'}`,
                color: on ? C.text : C.dim,
                fontSize: FS.micro, fontWeight: on ? 800 : 600,
              }}>
              <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}>
                {s.display.split('/')[0].slice(0, 4)}
              </span>
              {favorites.includes(s.id) && (
                <span style={{ color: C.warn, fontSize: 8, lineHeight: 1 }}>★</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ── 껍데기 ────────────────────────────────────────────
//
// `compact`는 폭이 부족할 때 배치가 고르는 모양이다(64px). 예전에는
// 좁아져도 같은 내용을 그대로 그려서, 종목명·가격·등락이 전부 잘렸다 —
// 화면에 "BTC..." "ETH..."만 남았다. **잘라서 숨기는 것은 축약이 아니다.**
//
// 좁을 때는 탭 넉 줄과 목록 대신 아이콘 한 줄만 남기고, 자세한 것은
// 펼쳐서 보게 한다. 무엇을 못 보고 있는지 사용자가 알 수 있어야 한다.
function LeftRailInner({ compact }: { compact?: boolean }) {
  const [tab, setTab] = useState<Tab>('시장');

  if (compact) {
    // **접는다고 기능을 없애지 않는다.**
    //
    // 처음엔 여기서 탭 버튼 넉 줄만 남겼다. 그러면 안 겹치는 대신
    // **좁은 화면에서 종목을 고를 방법이 사라진다** — 1366에서 이 레일이
    // 접히므로, 거래화면의 가장 기본 조작을 못 하게 된다.
    // 겹침을 없애려고 기능을 지우는 것은 고친 것이 아니다.
    //
    // 그래서 좁을 때도 **종목 목록을 남긴다.** 64px에 들어가는 것만
    // 남기고(티커·등락), 나머지는 펼쳐서 본다.
    return <CompactMarketRail/>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minWidth: 0 }}>
      <div style={{
        display: 'flex', gap: 4, padding: '7px 8px',
        borderBottom: `1px solid ${C.hair}`, flexShrink: 0,
      }}>
        {TABS.map(t => (
          <button key={t} onClick={() => setTab(t)} style={{ ...tabStyle(tab === t), flex: 1 }}>{t}</button>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {tab === '시장' && <MarketList/>}
        {tab === 'AI' && <StrategyView/>}
        {tab === '뉴스' && <NewsList/>}
        {tab === '일정' && <ScheduleList/>}
      </div>
    </div>
  );
}

export const LeftRail = memo(LeftRailInner);
