'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Activity, ArrowUpRight, Coins, TrendingUp, Wallet } from 'lucide-react';
import { T } from '@/lib/constants';
import { watchAuthToken } from '@/lib/auth/authToken';
import { refreshCleared, refreshFailed, refreshOk, refreshStart, type RefreshState } from '@/lib/ui/refreshState';
import { paperEvalViewOf } from '@/lib/ui/autoOverview';

interface Overview {
  account: { balance: number | string | null; total_pnl: number | string | null } | null;
  runner?: { headline: string };
  /**
   * 봇 목록. **배열이라고 단정하지 않는다** — 위 fetch 관문은 `positions`만
   * 배열인지 본다. 예전에는 이 칸을 빈 배열로 접었고, 서버가 문자열을
   * 보내면 거르지 못해 카드 렌더가 통째로 터졌다(실측).
   * 판정은 한 곳(`@/lib/ui/autoOverview`)에서 한다.
   */
  bots?: unknown;
  positions: { symbol: string; side: string; opened_at: string }[];
}

const currency = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 2 });
const clock = new Intl.DateTimeFormat('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit',
  minute: '2-digit', timeZone: 'Asia/Seoul', hour12: false });

function amount(raw: number | string | null | undefined) {
  if (raw == null || raw === '' || !Number.isFinite(Number(raw))) return '확인 불가';
  return `${currency.format(Number(raw))} USDT`;
}

function time(raw: string | undefined) {
  const at = raw == null ? NaN : Date.parse(raw);
  return Number.isFinite(at) ? `${clock.format(at)} KST` : null;
}

function Metric({ label, icon, value, detail }: { label: string; icon: ReactNode; value: string; detail?: string | null }) {
  return <div style={{ minWidth: 0, background: T.bg, border: `1px solid ${T.border}`, borderRadius: 12,
    padding: '10px 12px', overflowWrap: 'anywhere' }}>
    <dt style={{ display: 'flex', gap: 6, alignItems: 'center', color: T.sub, fontSize: 12 }}>{icon}{label}</dt>
    <dd style={{ margin: '5px 0 0', fontSize: 15, fontWeight: 800, color: T.txt,
      fontVariantNumeric: 'tabular-nums' }}>{value}
      {detail && <span style={{ display: 'block', marginTop: 3, color: T.sub, fontSize: 11, fontWeight: 500 }}>{detail}</span>}
    </dd>
  </div>;
}

export function PaperOperationsOverview({ recentOnly = false, onOpenPaper }: {
  recentOnly?: boolean;
  onOpenPaper?: () => void;
}) {
  const [auth,setAuth] = useState<string | null>(null);
  const [view,setView] = useState<{ auth: string | null; refresh: RefreshState<Overview> }>({
    auth: null, refresh: refreshStart(),
  });
  useEffect(() => watchAuthToken(setAuth), []);
  useEffect(() => {
    if (!auth) { setView({ auth: null, refresh: refreshCleared() }); return; }
    const controller = new AbortController();
    let next: number;
    async function load() {
      try {
        const response = await fetch('/api/paper/automation', {
          headers: { Authorization: auth! }, cache: 'no-store', signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok || data.ok !== true || !Array.isArray(data.positions)) throw Error('모의 장부 조회 실패');
        if (!controller.signal.aborted) setView({ auth, refresh: refreshOk(data, Date.now()) });
      } catch {
        if (!controller.signal.aborted) setView(prev => ({ auth,
          refresh: refreshFailed(prev.auth === auth ? prev.refresh : refreshStart(), '모의 장부를 갱신하지 못했습니다') }));
      }
      if (!controller.signal.aborted) next = window.setTimeout(load, 15_000);
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(next); };
  }, [auth]);

  const refresh = view.auth === auth ? view.refresh : null;
  const data = refresh?.data;
  const newest = data?.positions[0];
  // **못 읽은 것을 '기록 없음'으로 적지 않는다.** 라우트가 봇마다 보내 주는
  // `evaluationUnreadable`도 여기서 읽힌다 — 봇 관리 화면만 읽고 이 카드는
  // 안 읽어서 같은 봇이 두 화면에서 다르게 적혔다.
  const evalView = paperEvalViewOf(data?.bots);
  const evalDetail = evalView.pick == null
    ? evalView.note
    : [time(evalView.pick.at), evalView.pick.code, evalView.pick.message, evalView.note]
        .filter(Boolean).join(' · ');
  const linkStyle = { display: 'inline-flex', gap: 5, minHeight: 44, alignItems: 'center',
    color: T.acl, background: 'transparent', border: 0, fontWeight: 750, fontSize: 12, cursor: 'pointer' };

  return <section data-testid="paper-operations-overview" aria-label="기본 모의 계좌"
    style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 16, padding: 12, marginBottom: 12 }}>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center' }}>
      <h2 style={{ fontSize: 15, margin: 0 }}>기본 모의 계좌</h2>
      {onOpenPaper
        ? <button type="button" onClick={onOpenPaper} style={linkStyle}>모의 봇 관리 <ArrowUpRight size={14} aria-hidden="true" /></button>
        : <a href="/?tab=paper" style={linkStyle}>모의 봇 관리 <ArrowUpRight size={14} aria-hidden="true" /></a>}
    </div>
    {!auth && <p role="status" style={{ color: T.sub, margin: 0 }}>로그인하면 모의 장부를 볼 수 있습니다</p>}
    {auth && !data && <p role="status" style={{ color: T.sub, margin: 0 }}>{refresh?.error || '모의 장부 확인 중'}</p>}
    {data && <>
      {refresh?.error && <p role="status" style={{ color: T.ylw, margin: '0 0 8px' }}>
        {refresh.error} · 마지막 성공 {time(new Date(refresh.okAt!).toISOString())}
      </p>}
      <dl style={{ display: 'grid', gap: 7, margin: 0,
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 8rem), 1fr))' }}>
        {!recentOnly && <>
          <Metric label="가상 잔고" icon={<Wallet size={14} aria-hidden="true" />} value={amount(data.account?.balance)}
            detail={!data.account ? '시작한 기본 계좌 없음' : null} />
          <Metric label="누적 실현 손익" icon={<TrendingUp size={14} aria-hidden="true" />} value={amount(data.account?.total_pnl)} />
          <Metric label="모의 엔진" icon={<Activity size={14} aria-hidden="true" />}
            value={data.runner?.headline ?? '상태 미확인'}
            detail={evalDetail} />
        </>}
        <Metric label="최근 자동 진입" icon={<Coins size={14} aria-hidden="true" />}
          value={newest ? `${newest.symbol} ${newest.side === 'LONG' ? '롱' : newest.side === 'SHORT' ? '숏' : ''}`.trim() : '기록 없음'}
          detail={time(newest?.opened_at)} />
      </dl>
    </>}
  </section>;
}
