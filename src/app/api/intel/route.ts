import { NextRequest, NextResponse } from 'next/server';
import { positionAmountOrNull } from '@/lib/engine/closeEvidence';

// ── AI Assistant ───────────────────────────────────────────────
async function runAIAssistant(question: string, context: any = {}): Promise<string> {
  const key = process.env.OPENAI_API_KEY || '';
  if (!key) return getFallbackResponse(question);
  try {
    const sysPrompt = `당신은 TRAIGO 전문 트레이딩 AI 비서입니다. 한국어로 답변하며:
- 구체적이고 실용적인 조언
- 100자 이내로 간결하게
- ⚠️ 투자 결과에 책임지지 않음
- 위험성 명시
컨텍스트: ${JSON.stringify(context).slice(0,200)}`;
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini', max_tokens: 200,
        messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: question }],
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return getFallbackResponse(question);
    const d = await r.json();
    return d.choices?.[0]?.message?.content || getFallbackResponse(question);
  } catch { return getFallbackResponse(question); }
}

function getFallbackResponse(q: string): string {
  const q_lower = q.toLowerCase();
  if (q_lower.includes('손실') || q_lower.includes('왜'))
    return '손실 원인: 1) 추세 반대 진입 2) 손절 지연 3) 과도한 레버리지 4) 뉴스 영향. 매매일지를 기록하여 패턴을 파악하세요.';
  if (q_lower.includes('전략') || q_lower.includes('추천'))
    return '현재 시장: 추세 추종 전략이 적합합니다. EMA20/50 크로스 + RSI 50 이상 확인 후 진입. 손절은 진입가 -2ATR 설정 권장.';
  if (q_lower.includes('레버리지'))
    return '권장 레버리지: 초보 1-3x, 중급 3-7x, 고급 7-15x. 포지션당 리스크 1-2% 이내 유지. 고레버리지는 청산 위험↑';
  if (q_lower.includes('포트폴리오') || q_lower.includes('리스크'))
    return '포트폴리오 점검: 1) 총 리스크 < 자본 10% 2) 분산 투자 3) 현금 비중 20%+ 유지 4) 상관관계 낮은 자산 조합 권장.';
  return 'TRAIGO AI 비서: 구체적인 질문을 입력하세요. 예: "왜 손실났는지 분석해줘", "지금 시장에 맞는 전략 추천해줘"';
}

// ── Strategy Simulator (Monte Carlo) ─────────────────────────────
function runMonteCarloSimulation(
  winRate: number, avgWin: number, avgLoss: number,
  initialCapital: number, trades: number, simulations: number = 1000
) {
  const seed = (n: number) => { let x = Math.sin(n * 9301 + 49297) * 233280; return x - Math.floor(x); };
  const paths: number[][] = [];
  let ruinCount = 0;
  let finalValues: number[] = [];

  for (let sim = 0; sim < simulations; sim++) {
    let cap = initialCapital;
    const path: number[] = [cap];
    let ruin = false;
    for (let t = 0; t < trades; t++) {
      const r = seed(sim * trades + t);
      if (r < winRate) cap *= (1 + avgWin);
      else             cap *= (1 - avgLoss);
      if (cap < initialCapital * 0.1) { ruin = true; break; }
      path.push(Math.round(cap));
    }
    if (ruin) { ruinCount++; path.push(0); }
    if (sim < 20) paths.push(path); // keep 20 sample paths for chart
    finalValues.push(cap);
  }

  finalValues.sort((a, b) => a - b);
  const p10 = finalValues[Math.floor(simulations * 0.1)];
  const p50 = finalValues[Math.floor(simulations * 0.5)];
  const p90 = finalValues[Math.floor(simulations * 0.9)];
  const avgFinal = finalValues.reduce((a, b) => a + b) / simulations;

  return {
    paths,
    p10, p50, p90,
    expected: Math.round(avgFinal),
    ruinProbability: Math.round(ruinCount / simulations * 100),
    profitProbability: Math.round(finalValues.filter(v => v > initialCapital).length / simulations * 100),
    maxPotential: Math.round(Math.max(...finalValues)),
    simulations, trades,
    initialCapital,
  };
}

// ── Economic Calendar ──────────────────────────────────────────
function getEconCalendar() {
  const now = new Date();
  const events = [
    { id:'e1', date:'2025-06-11', time:'21:30', country:'🇺🇸', event:'CPI 발표', importance:'HIGH', expected:'3.2%', prev:'3.4%', impact:'HIGH_VOLATILITY', assets:['BTC','USD','금'], botPause:true },
    { id:'e2', date:'2025-06-12', time:'03:00', country:'🇺🇸', event:'FOMC 금리 결정', importance:'HIGH', expected:'5.25%', prev:'5.25%', impact:'EXTREME_VOLATILITY', assets:['BTC','주식','달러'], botPause:true },
    { id:'e3', date:'2025-06-13', time:'21:30', country:'🇺🇸', event:'PPI 발표', importance:'MEDIUM', expected:'2.8%', prev:'2.7%', impact:'MEDIUM_VOLATILITY', assets:['원자재','USD'], botPause:false },
    { id:'e4', date:'2025-06-07', time:'21:30', country:'🇺🇸', event:'NFP 고용지표', importance:'HIGH', expected:'185K', prev:'175K', impact:'HIGH_VOLATILITY', assets:['달러','주식'], botPause:true },
    { id:'e5', date:'2025-06-20', time:'00:00', country:'🌐', event:'BTC 옵션 만기', importance:'MEDIUM', expected:'$2.4B', prev:'$1.8B', impact:'MEDIUM_VOLATILITY', assets:['BTC'], botPause:false },
    { id:'e6', date:'2025-06-27', time:'23:00', country:'🇺🇸', event:'GDP 발표', importance:'HIGH', expected:'2.1%', prev:'1.6%', impact:'HIGH_VOLATILITY', assets:['주식','달러'], botPause:true },
    { id:'e7', date:'2025-06-14', time:'06:00', country:'🇰🇷', event:'한국 금리 결정', importance:'MEDIUM', expected:'3.50%', prev:'3.50%', impact:'LOW_VOLATILITY', assets:['원화','KOSPI'], botPause:false },
    { id:'e8', date:'2025-06-19', time:'21:30', country:'🇺🇸', event:'주간 실업수당', importance:'LOW', expected:'220K', prev:'215K', impact:'LOW_VOLATILITY', assets:['달러'], botPause:false },
  ];

  // Add countdown
  return events.map(e => {
    const eventTime = new Date(`${e.date}T${e.time}`);
    const diffMs    = eventTime.getTime() - now.getTime();
    const diffH     = Math.round(diffMs / 3600000);
    return {
      ...e,
      countdown: diffH > 0 ? (diffH > 48 ? `${Math.round(diffH/24)}일 후` : `${diffH}시간 후`) : '진행 중/완료',
      isPast: diffMs < 0,
    };
  }).sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}

// ── Tax Report ─────────────────────────────────────────────────
function generateTaxReport(year: number) {
  // Mock trade history with realistic data
  const months = ['1월','2월','3월','4월','5월','6월','7월','8월','9월','10월','11월','12월'];
  const monthlyData = months.map((m, i) => {
    const seed = Math.sin(i * 7 + year) * 10000;
    const rng  = () => { const x = seed * (i+1); return (x - Math.floor(x)); };
    const pnl    = Math.round((rng() - 0.35) * 3000000);
    const fees   = Math.round(rng() * 150000 + 20000);
    const trades = Math.round(rng() * 80 + 10);
    return { month: m, pnl, fees, funding: Math.round(rng() * 50000), trades, taxable: Math.max(0, pnl) };
  });

  const totalPnL    = monthlyData.reduce((a, m) => a + m.pnl, 0);
  const totalFees   = monthlyData.reduce((a, m) => a + m.fees, 0);
  const totalFund   = monthlyData.reduce((a, m) => a + m.funding, 0);
  const totalTrades = monthlyData.reduce((a, m) => a + m.trades, 0);
  const taxable     = Math.max(0, totalPnL);
  // Korea: crypto gains taxed at 20% above 2.5M KRW threshold (2025)
  const THRESHOLD   = 2500000;
  const estimatedTax = taxable > THRESHOLD ? Math.round((taxable - THRESHOLD) * 0.22) : 0;

  return {
    year, monthlyData, totalPnL, totalFees, totalFund, totalTrades,
    taxable, estimatedTax, threshold: THRESHOLD,
    note: '⚠️ 세금 계산은 참고용입니다. 실제 신고는 세무사에게 문의하세요.',
    source: 'mock',
  };
}

// ── Community Posts ────────────────────────────────────────────
const COMMUNITY_POSTS = [
  { id:'p1', author:'CryptoKing_KR', avatar:'👑', content:'BTC EMA50 지지 확인. 다음 목표 $72K. 손절 $64K 설정 중.', pnlVerified:'+4.2%', likes:47, comments:12, time:'2시간 전', type:'analysis', bookmarked:false },
  { id:'p2', author:'QuantQueen',    avatar:'🤖', content:'펀딩비 0.05% 초과. 롱 과열 주의. 숏 스퀴즈 가능성 있음.', pnlVerified:'+1.8%', likes:89, comments:23, time:'4시간 전', type:'warning', bookmarked:false },
  { id:'p3', author:'SafeHands',     avatar:'🛡️', content:'DCA 전략: 현재가 -5%, -10%, -15% 분할 매수 설정 완료.', pnlVerified:'+0.9%', likes:32, comments:7,  time:'6시간 전', type:'strategy', bookmarked:false },
  { id:'p4', author:'AltSeason99',   avatar:'🚀', content:'SOL 선물 3배 진입. 구름 돌파 + 거래량 폭증 확인.', pnlVerified:'+12.4%',likes:61, comments:18, time:'어제',    type:'trade', bookmarked:false },
];

// ─── MAIN ROUTER ──────────────────────────────────────────────
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const action = searchParams.get('action') || 'assistant';

  if (action === 'calendar') {
    return NextResponse.json({ events: getEconCalendar() }, {
      headers: { 'Cache-Control': 'public, s-maxage=3600' },
    });
  }

  if (action === 'tax') {
    // **연도를 못 읽으면 리포트를 만들지 않는다.**
    //
    // `parseInt`는 `'0x7e9'`을 2025로, `'2025년'`을 2025로 바꾸고
    // `'abc'`·`''`·`'올해'`·`'true'`는 NaN으로 흘려보낸다. NaN 연도는
    // `Math.sin(i * 7 + year)` 씨앗을 타고 월별 손익·수수료·거래수를 전부
    // NaN으로 만들고, 마지막 `taxable > THRESHOLD ? … : 0`이 그 NaN을
    // **「예상 세금 0원」**으로 적는다 (기준 SHA 442f8329 코드에 직접 돌린 값:
    // `?year=abc` -> `year: NaN · taxable: NaN · estimatedTax: 0`).
    //
    // 읽기는 시뮬레이터 가지와 **같은 정본**(`positionAmountOrNull`)을 쓴다 —
    // 한 라우트 안에서 수를 두 규칙으로 읽으면 언젠가 갈린다.
    const rawYear = searchParams.get('year');
    const thisYear = new Date().getFullYear();
    let year = thisYear;
    if (rawYear != null && rawYear.trim() !== '') {
      const n = positionAmountOrNull(rawYear);
      // 세금 리포트는 **역년 하나**를 집계한다. 소수 연도·암호화폐 이전
      // 연도·내년 너머는 집계할 역년이 아니다.
      const ok = n != null && Number.isInteger(n) && n >= 2009 && n <= thisYear + 1;
      if (!ok) {
        return NextResponse.json({
          error: n == null ? 'year_unreadable' : 'year_out_of_range',
          message: n == null
            ? `조회 연도를 수로 읽지 못했습니다 (year=${rawYear.slice(0, 20)}) `
              + '— 리포트를 만들지 않았습니다'
            : `조회 연도가 집계 범위를 벗어났습니다 (year=${n}, 가능 2009~${thisYear + 1}) `
              + '— 리포트를 만들지 않았습니다',
        }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
      }
      year = n;
    }
    return NextResponse.json(generateTaxReport(year), {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  if (action === 'community') {
    return NextResponse.json({ posts: COMMUNITY_POSTS }, {
      headers: { 'Cache-Control': 'public, s-maxage=30' },
    });
  }

  if (action === 'simulator') {
    // **못 읽은 질의로 전망을 지어내지 않는다.**
    //
    // 예전에는 `parseFloat(searchParams.get('wr') || '0.55')` 였다. 이 함수를
    // 실제로 돌려 잰 값(main ee08802a):
    //
    //   ?wr=abc   → 승률 NaN → `r < NaN` 이 늘 거짓이라 **모든 거래가 패배**인데
    //               자본이 초기의 13%에서 멈춰 ruin 문턱(10%)을 안 넘어
    //               **"파산 확률 0%"** 로 적혔다
    //   ?al=abc   → 자본이 NaN → p50 · 기대 · 최대가 JSON 에서 **null** 이 됐다
    //   ?cap=abc  → 같다
    //   ?n=abc    → 거래수 NaN → 내부 루프가 **한 번도 안 돌고** 기대=초기자본 ·
    //               파산 0% · 수익 0% · `trades: null` — 시뮬레이션을 하지 않고
    //               결과를 적었다
    //   ?n=1e9    → `parseInt('1e9')` 는 **1** 이라 1회만 돌고 "수익 56%" 를 적었다
    //   ?wr=2 · ?wr=-1 · ?cap=-100 → 범위 검사가 없어 그대로 계산했다
    //               (`cap=-100` 은 **파산 100% 와 수익 45% 를 동시에** 적었다)
    //
    // 읽기는 정본 하나로 한다. 범위는 **화면의 슬라이더가 정본**이다
    // (`IntelligencePage` SimulatorTab: 승률 1~99% · 평균 수익/손실 0.1~20% ·
    // 거래 횟수 10~500). API 를 화면보다 과하게 좁히지는 않되, **시뮬레이션이
    // 될 수 없는 값**은 막는다.
    const SIM_FIELDS = [
      { key: 'wr',  label: '승률',      def: 0.55,      min: 0, max: 1 },
      { key: 'aw',  label: '평균 수익', def: 0.03,      min: 0, max: 10 },
      // 손실 1(=100%)이면 한 번에 자본이 0 이하가 된다 — 시뮬레이션이 아니다
      { key: 'al',  label: '평균 손실', def: 0.02,      min: 0, max: 0.999999 },
      { key: 'cap', label: '초기 자본', def: 10_000_000, min: Number.MIN_VALUE, max: Infinity },
      // 루프가 거래수 × 1000 회다. 상한이 없으면 `n=1e9` 가 서버를 멈춘다.
      { key: 'n',   label: '거래 횟수', def: 100,       min: 1, max: 500, int: true },
    ] as const;

    const vals: Record<string, number> = {};
    const unreadable: string[] = [];
    const outOfRange: string[] = [];
    for (const f of SIM_FIELDS) {
      const raw = searchParams.get(f.key);
      if (raw == null || raw.trim() === '') { vals[f.key] = f.def; continue; }
      const n = positionAmountOrNull(raw);
      if (n == null) { unreadable.push(`${f.label}(${f.key})`); continue; }
      if (n < f.min || n > f.max) { outOfRange.push(`${f.label}(${f.key})=${n}`); continue; }
      vals[f.key] = (f as any).int ? Math.trunc(n) : n;
    }
    if (unreadable.length > 0 || outOfRange.length > 0) {
      return NextResponse.json({
        error: unreadable.length > 0 ? 'unreadable_param' : 'out_of_range',
        unreadable, outOfRange,
        message: [
          unreadable.length > 0 ? `수로 읽지 못한 값: ${unreadable.join(' · ')}` : '',
          outOfRange.length > 0 ? `범위를 벗어난 값: ${outOfRange.join(' · ')}` : '',
        ].filter(Boolean).join(' / ') + ' — 시뮬레이션하지 않았습니다',
      }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }

    const result = runMonteCarloSimulation(vals.wr, vals.aw, vals.al, vals.cap, vals.n);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}

export async function POST(req: NextRequest) {
  let body: any = {};
  try { body = await req.json(); } catch {}
  const { action } = body;

  if (action === 'assistant') {
    const answer = await runAIAssistant(body.question || '', body.context || {});
    return NextResponse.json({ answer, source: process.env.OPENAI_API_KEY || '' ? 'openai' : 'fallback' });
  }

  if (action === 'like-post') {
    return NextResponse.json({ ok: true, likes: (body.currentLikes || 0) + 1 });
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
