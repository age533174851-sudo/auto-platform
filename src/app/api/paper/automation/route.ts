import { NextRequest,NextResponse } from 'next/server';
import { getSupabaseAdmin,resolveUserId } from '@/lib/supabase/admin';
import { parsePaperAutomationControl,readBotSignal,readBotTimeframe,readBotLeverage,readBotUserStrategy,DEFAULT_PAPER_BOT } from '@/lib/engine/paperAutomation';
import { barIntervalLabel,DEFAULT_BAR_INTERVAL } from '@/lib/risk/bars';
import { ENTRY_SIGNAL_LABEL,DEFAULT_ENTRY_SIGNAL } from '@/lib/engine/entrySignals';
import { PAPER_SWING_RECLAIM } from '@/lib/engine/paperSwingReclaim';
import { readRunnerConfig } from '@/lib/engine/paperRunner';
import { paperBotRuntime } from '@/lib/engine/paperBotRuntime';
import { paperRunnerStatus } from '@/lib/engine/paperRunnerStatus';
import { summarizeBotPerf, PERF_ROW_CAP } from '@/lib/engine/paperBotPerf';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const json = (body: unknown,status=200) => NextResponse.json(body,{ status,headers:{'Cache-Control':'no-store'} });
async function context(req: NextRequest) {
  const uid = await resolveUserId(req.headers.get('authorization'),req.headers.get('x-user-id'),req.headers.get('x-dev-token'));
  // Generated legacy Database types omit current PAPER migrations; existing
  // PAPER routes use the same runtime client until schema generation is repaired.
  const sb: any = uid ? getSupabaseAdmin() : null;
  return { uid,sb };
}

/**
 * 봇이 배율을 안 적었을 때 쓸 값. **여기에 숫자를 적지 않는다** —
 * 배포 설정(`PAPER_LEVERAGE`)을 읽는 같은 함수를 쓴다. 적어 두면
 * 배포값을 바꿨을 때 저장되는 값과 돌아가는 값이 갈린다.
 */
const defaultLeverage = () => readRunnerConfig(k => process.env[k]).leverage;

export async function GET(req: NextRequest) {
  const { uid,sb } = await context(req);
  if (!uid) return json({ok:false,error:'auth_required'},401);
  if (!sb) return json({ok:false,error:'supabase_not_configured'},503);
  const [settings,runs,account,bots] = await Promise.all([
    // **`maybeSingle()`을 봇 하나에 묶어 둔다.** 102번으로 봇이 여럿이 될 수
    // 있는데, 그대로 두면 두 번째 봇이 생기는 순간 이 줄이 "여러 행" 오류로
    // 죽는다 — 화면 전체가 503이 된다.
    sb.from('paper_automation_settings').select('enabled,symbol,interval_seconds,config,next_run_at,updated_at')
      .eq('user_id',uid).eq('bot_id',DEFAULT_PAPER_BOT).maybeSingle(),
    sb.from('paper_automation_runs').select('id,bot_id,state,result,entry_position_id,created_at,finished_at').eq('user_id',uid).order('created_at',{ascending:false}).limit(20),
    sb.from('paper_accounts').select('id,balance,total_pnl,total_fees,started_at').eq('user_id',uid).eq('is_default',true).maybeSingle(),
    // 봇 전부. **더하기만 한다** — 위 `settings`의 모양은 그대로 둬서
    // 예전 화면이 깨지지 않는다.
    // `config`까지 읽는다 — 봇이 **어느 전략으로** 도는지는 화면이 꼭 알아야
    // 한다. 이름만 보여 주면 역추세 봇인지 돌파 봇인지 구분할 수 없다.
    sb.from('paper_automation_settings').select('bot_id,generation,enabled,symbol,interval_seconds,config,next_run_at,updated_at')
      .eq('user_id',uid).order('bot_id'),
  ]);
  // **`bots.error`도 본다.** 보지 않으면 `bots.data`가 null이 되고, 아래
  // 포지션 질의가 기본 봇으로만 좁혀져 **다른 봇의 거래가 조용히 사라진다.**
  // 못 읽은 것을 "없음"으로 적는 셈이다 — 목록을 못 읽었으면 화면이 그
  // 사실을 말해야 한다.
  if (settings.error || runs.error || account.error || bots.error || !Array.isArray(runs.data)
      || !Array.isArray(bots.data))
    return json({ok:false,error:'automation_unreadable',message:'서버 반복 상태를 확인하지 못했습니다'},503);
  const positions = account.data ? await sb.from('paper_positions')
    // `strategy_id`를 **되살린다.** 이 조회는 봇으로 걸러 읽으면서 정작
    // 그 칸을 빼고 보냈다 — 그래서 화면은 "이 체결이 어느 봇의 것인가"를
    // 알 수 없었고, 봇 카드에 손익을 적을 방법이 없었다.
    .select('id,strategy_id,symbol,side,status,fill_price,exit_price,stop_loss,take_profit,liquidation_price,quantity,realized_pnl,exit_reason,opened_at,closed_at')
    // **봇 전부의 체결을 읽는다.** 예전에는 `paper-auto-v1`만 봤다 — 그대로
    // 두면 새 봇이 낸 거래가 화면에도 점수판에도 안 잡힌다.
    .eq('user_id',uid).eq('paper_account_id',account.data.id)
    .in('strategy_id',bots.data.map((b:any)=>String(b.bot_id)).concat(DEFAULT_PAPER_BOT))
    .order('opened_at',{ascending:false}).limit(10) : { data:[],error:null };
  if (positions.error) return json({ok:false,error:'positions_unreadable',message:'모의 체결 이력을 읽지 못했습니다'},503);
  // Fly와 GitHub Actions 모두 PAPER 회차를 깨운다.
  const completed = new Map<string, { at: string; code: string | null; message: string | null } | null>();
  const unreadable = new Set<string>();
  await Promise.all(bots.data.map(async (bot: { bot_id: string; generation: number }) => {
    try {
      const latest = await sb.from('paper_automation_runs').select('finished_at,result')
        .eq('user_id',uid).eq('bot_id',bot.bot_id).eq('generation',bot.generation)
        .eq('state','DONE').order('created_at',{ascending:false}).limit(1).maybeSingle();
      if (latest.error) { unreadable.add(bot.bot_id); return; }
      completed.set(bot.bot_id, latest.data ? {
        at: latest.data.finished_at,
        code: latest.data.result?.code ?? null,
        message: latest.data.result?.message ?? null,
      } : null);
    } catch { unreadable.add(bot.bot_id); }
  }));
  let beat: any = null, heartbeatReadFailed = false;
  try {
    const hb = await sb.from('worker_heartbeat')
      .select('worker_id,last_seen,status').order('last_seen',{ascending:false}).limit(1).maybeSingle();
    if (hb.error) heartbeatReadFailed = true; else beat = hb.data ?? null;
  } catch { heartbeatReadFailed = true; }
  // **`enabled === true`만 켜진 것이다.** 문자열 'false'는 truthy다.
  const enabledBotRows = bots.data.filter((b:any) => b.enabled === true);
  const intervals = enabledBotRows.map((b:any) => Number(b.interval_seconds))
    .filter((n:number) => Number.isFinite(n) && n > 0);
  const runner = paperRunnerStatus({
    nowMs: Date.now(),
    enabledBots: enabledBotRows.length,
    workerLastSeen: beat?.last_seen ?? null,
    heartbeatReadFailed,
    lastRunAt: enabledBotRows.map((b: { bot_id: string }) => completed.get(b.bot_id)?.at ?? '').sort().at(-1) || null,
    allowScheduledFallback: true,
    shortestIntervalSec: intervals.length ? Math.min(...intervals) : null,
  });
  const { id: _accountId,...accountView } = account.data ?? {};
  // 전략은 **판정하는 쪽과 같은 함수로** 읽는다. 화면이 따로 `config.signal`을
  // 해석하면 러너와 다른 답을 낼 수 있고, 그러면 "화면에는 돌파인데 추세
  // 추종이 도는" 상태가 된다.
  // ── 봇별 **실제 측정된** 성과 ──
  //
  // 지어내지 않는다. `paper_positions`에 실재하는 `realized_pnl`과
  // `margin`만 센다. 이 조회가 실패해도 503으로 만들지 않는다 — 나머지
  // 화면은 그대로 쓸모 있고, 못 읽었다는 사실은 `unreadable`로 간다.
  // **0으로 적지 않는다.**
  const botIds: string[] = bots.data.map((b:any) => String(b.bot_id));
  let perfRows: any[] | null = null, perfUnreadable = false;
  if (account.data && botIds.length > 0) {
    try {
      const pr = await sb.from('paper_positions')
        .select('strategy_id,status,realized_pnl,margin')
        .eq('user_id',uid).eq('paper_account_id',account.data.id)
        .in('strategy_id',botIds)
        .order('opened_at',{ascending:false}).limit(PERF_ROW_CAP);
      if (pr.error || !Array.isArray(pr.data)) perfUnreadable = true; else perfRows = pr.data;
    } catch { perfUnreadable = true; }
  } else if (!account.data) {
    // 계좌가 없으면 체결도 없다. **못 읽은 것이 아니라 없는 것**이다.
    perfRows = [];
  }
  const perf = summarizeBotPerf({ rows: perfRows, botIds, unreadable: perfUnreadable });
  const latest = await Promise.all(bots.data.map(async (b:any) => {
    try {
      const r = await sb.from('paper_automation_runs')
        .select('state,result,created_at,finished_at,lease_until')
        .eq('user_id',uid).eq('bot_id',b.bot_id).eq('generation',b.generation)
        .order('created_at',{ascending:false}).limit(1).maybeSingle();
      return { run:r.data ?? null, unreadable:!!r.error };
    } catch { return { run:null,unreadable:true }; }
  }));
  const botView = bots.data.map((b:any, i:number) => {
    const { signal,bad } = readBotSignal(b.config);
    // 주기도 **판정하는 쪽과 같은 함수로** 읽는다. 화면이 따로 해석하면
    // "화면에는 1분봉인데 일봉이 도는" 상태가 된다.
    const tf = readBotTimeframe(b.config);
    // 배율도 **판정하는 쪽과 같은 함수로** 읽는다. 화면이 계정 설정값을
    // 그리면 "화면에는 5배인데 20배가 도는" 상태가 된다.
    const lev = readBotLeverage(b.config, defaultLeverage());
    const { config: _cfg,generation: _generation,...rest } = b;
    const evaluation = completed.get(b.bot_id) ?? null;
    const execution = paperRunnerStatus({
      nowMs: Date.now(), enabledBots: b.enabled === true ? 1 : 0,
      workerLastSeen: beat?.last_seen ?? null, heartbeatReadFailed,
      lastRunAt: evaluation?.at ?? null, shortestIntervalSec: b.interval_seconds,
      allowScheduledFallback: true,
    });
    return { ...rest,signal,signalLabel:ENTRY_SIGNAL_LABEL[signal],
      perf: perf[String(b.bot_id)] ?? null,
      runtime:paperBotRuntime({ enabled:b.enabled === true,nextRunAt:b.next_run_at,
        intervalSec:Number(b.interval_seconds),nowMs:Date.now(),
        lastCompletedAt:evaluation?.at ?? null,...latest[i] }),
      evaluation, evaluationUnreadable: unreadable.has(b.bot_id), execution,
      timeframe:tf.timeframe,timeframeLabel:barIntervalLabel(tf.timeframe),
      leverage:lev.leverage,
      ...(bad ? { signalWarning:bad } : {}),
      ...(tf.bad ? { timeframeWarning:tf.bad } : {}),
      ...(lev.bad ? { leverageWarning:lev.bad } : {}) };
  });
  return json({ok:true,settings:settings.data,bots:botView,runs:runs.data,account:account.data ? accountView : null,positions:positions.data,runner});
}
export async function POST(req: NextRequest) {
  const { uid,sb } = await context(req);
  if (!uid) return json({ok:false,error:'auth_required'},401);
  if (!sb) return json({ok:false,error:'supabase_not_configured'},503);
  const input = parsePaperAutomationControl(await req.json().catch(()=>null));
  if (!input) return json({ok:false,error:'invalid_control'},400);
  // One saved snapshot owns every omitted setting. Re-enabling a bot must
  // not replace its risk/exit policy with this deployment's global defaults.
  // Stop needs no config read: paper_auto_control's stop branch ignores config.
  let prev: { data: { config: Record<string, unknown> } | null; error?: unknown } = { data:null };
  if (input.enabled) {
    try {
      prev = await sb.from('paper_automation_settings').select('config')
        .eq('user_id',uid).eq('bot_id',input.botId).maybeSingle();
    } catch {
      return json({ok:false,error:'control_failed',message:'기존 봇 설정을 읽지 못해 변경하지 않았습니다'},503);
    }
    if (prev.error || (prev.data && (!prev.data.config || typeof prev.data.config !== 'object'
      || Array.isArray(prev.data.config))))
      return json({ok:false,error:'control_failed',message:'기존 봇 설정을 확인하지 못해 변경하지 않았습니다'},503);
  }
  // Preserve a saved risk policy only when its numeric inputs are readable.
  // Missing keys still use canonical new-bot defaults; explicit null/string/
  // boolean values are not permission to replace risk with a different preset.
  for (const field of ['riskPctPerTrade','stopPct','maxHoldHours','takeProfitPct']) {
    if (!prev.data || !Object.hasOwn(prev.data.config,field)) continue;
    const value = prev.data.config[field];
    if (typeof value !== 'number' || !Number.isFinite(value)
      || (field === 'takeProfitPct' ? value < 0 : value <= 0))
      return json({ok:false,error:'saved_config_invalid',message:`저장된 ${field} 값을 확인하지 못해 봇을 시작하지 않았습니다`},409);
  }
  // Only an explicit valid edit repairs an invalid saved field. An omitted
  // field is not permission to silently switch strategy/timeframe/leverage.
  let signal = input.signal;
  if (signal == null) {
    const saved = prev.data ? readBotSignal(prev.data.config) : null;
    if (saved?.bad) return json({ok:false,error:'saved_config_invalid',message:saved.bad},409);
    signal = saved?.signal ?? DEFAULT_ENTRY_SIGNAL;
  }
  let timeframe = input.timeframe;
  if (timeframe == null) {
    const saved = prev.data ? readBotTimeframe(prev.data.config) : null;
    if (saved?.bad) return json({ok:false,error:'saved_config_invalid',message:saved.bad},409);
    timeframe = saved?.timeframe ?? DEFAULT_BAR_INTERVAL;
  }
  let leverage = input.leverage;
  if (leverage == null) {
    const saved = prev.data ? readBotLeverage(prev.data.config, defaultLeverage()) : null;
    if (saved?.bad) return json({ok:false,error:'saved_config_invalid',message:saved.bad},409);
    leverage = saved?.leverage ?? defaultLeverage();
  }
  if (input.enabled && signal === PAPER_SWING_RECLAIM && (timeframe !== '1d' || leverage !== 1))
    return json({ok:false,error:'invalid_swing_control',message:'일봉 저점 회복 스윙에는 일봉과 1배를 사용하세요'},400);
  // ── 사용자가 만든 전략 ──
  //
  // `null`은 "이번에 안 보냈다"다. 저장된 것을 지운다는 뜻이 아니므로
  // `...prev.data?.config`가 들고 있던 것을 그대로 쓴다.
  //
  // 그런데 `'user-strategy'`를 골랐는데 **지금도 안 보냈고 저장된 것도
  // 없으면** 돌릴 규칙이 없다. 그 봇은 매 회차 "전략이 없습니다"만 적게
  // 되므로, 켜는 순간 400으로 거절해 왜 안 켜지는지 바로 알려 준다.
  const savedUserStrategy = prev.data
    ? readBotUserStrategy(prev.data.config) : { spec:null, bad:null };
  if (savedUserStrategy.bad && input.userStrategy == null)
    return json({ok:false,error:'saved_user_strategy_invalid',message:savedUserStrategy.bad},409);
  const effectiveUserStrategy = input.userStrategy ?? savedUserStrategy.spec;
  if (input.enabled && signal === 'user-strategy' && effectiveUserStrategy == null)
    return json({ok:false,error:'missing_user_strategy',
      message:"'내가 만든 전략'을 켜려면 조건·방향·손절이 담긴 전략을 함께 보내야 합니다"},400);
  const result = await sb.rpc('paper_auto_control',{ p_user_id:uid,p_bot_id:input.botId,p_enabled:input.enabled,
    p_symbol:input.symbol,p_interval:input.interval,
    p_config:{...readRunnerConfig(k=>process.env[k]),...prev.data?.config,maxOpenPositions:1,signal,timeframe,leverage,
      ...(input.userStrategy == null ? {} : { userStrategy:input.userStrategy })} });
  if (result.error) return json({ok:false,error:'control_failed',message:'설정을 저장하지 못했습니다. 기본 모의 계좌를 먼저 시작하고 다시 시도하세요.'},409);
  return json({ok:true,settings:result.data});
}
