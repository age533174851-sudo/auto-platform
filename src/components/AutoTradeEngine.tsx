'use client';
import { useEffect, useRef } from 'react';
import { errorTextOf } from '@/lib/http/errorText';
import { listStrategies } from '@/lib/strategies/store';
import {
  loadLogs, saveLog, getLastEvaluatedAt, setLastEvaluatedAt,
} from '@/lib/autotrade/store';
import { checkRiskGuard, autoDisableAllStrategies, recordTradePnL, recordTradeResult } from '@/lib/risk/guard';
import type { ExecutionLog } from '@/lib/autotrade/types';

// 폴링 간격 — 60초 (모든 활성 전략 한 바퀴 평가)
const POLL_INTERVAL_MS = 60_000;
// 같은 전략 재평가 쿨다운 — 5분 (시그널 후 즉시 재진입 방지)
const RE_EVAL_COOLDOWN_MS = 5 * 60_000;

/**
 * AutoTradeEngine — 활성화된 전략들을 폴링하면서 시그널 평가.
 * - paper 모드: 모의 체결 + 로그
 * - live 모드: 안내 로그만 (실제 주문은 거래소 연결 후)
 *
 * 페이지 최상위에 1번만 마운트.
 * 백그라운드 동작이라 UI 없음 (return null).
 */
export default function AutoTradeEngine() {
  const runningRef = useRef(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const tick = async () => {
      // 동시 실행 방지
      if (runningRef.current) return;
      runningRef.current = true;
      try {
        const strategies = listStrategies().filter(s => s.enabled);
        if (strategies.length === 0) return;

        // 실시간 USD/KRW 환율 (실패 시 1375)
        let usdKrw = 1375;
        try {
          const fxr = await fetch('/api/fx');
          const fxd = await fxr.json();
          if (fxd?.rates?.USDKRW && fxd.rates.USDKRW > 500) usdKrw = fxd.rates.USDKRW;
        } catch {}

        // ── 브라우저가 TP/SL을 감시하지 않는다 ──
        //
        // 예전에는 여기서 로컬 포지션의 익절·손절을 브라우저가 판단해
        // 청산했다. **탭을 닫으면 그 감시가 멈춘다** — 그 상태로 열린
        // 포지션은 아무도 지키지 않는다. 그리고 그 체결은 서버 PAPER
        // 장부가 아니라 localStorage에 쌓여, 지갑 MOCK 탭과 다른 숫자가 됐다.
        //
        // 모의 포지션의 청산도 서버가 본다(exit-monitor · paperDispatch).


        // 리스크 가드 — 일일 한도/연속 손실/쿨다운 체크
        const guard = checkRiskGuard();
        if (!guard.pass) {
          // 한도 도달이면 전략 모두 비활성화
          if (guard.shouldDisable) {
            const stopped = await autoDisableAllStrategies(guard.reason || '리스크 한도 도달');
            const stopFailed = stopped.listReadFailed || stopped.failed.length > 0
              || stopped.disabled !== stopped.attempted;
            // 브라우저 알림 권한과 무관하게 실제 저장 결과를 남긴다.
            const stopReason = stopFailed
              ? `자동매매 정지 미완료: ${stopped.note || `${stopped.disabled}/${stopped.attempted}개 비활성화 확인`}`
              : stopped.attempted > 0
                ? `자동매매 전체 정지: ${guard.reason}`
                : `리스크 한도로 신규 진입 차단: ${guard.reason}`;
            saveLog({
              id:           `log-${Date.now()}-guard`,
              strategyId:   'risk-guard',
              strategyName: '리스크 가드',
              asset:        '-',
              timeframe:    '-' as any,
              action:       'buy',
              status:       stopFailed ? 'error' : 'blocked',
              at:           Date.now(),
              mode:         'paper',
              conditionsAll:  0,
              conditionsPass: 0,
              conditionDetails: [],
              indicators:    {},
              reason:        stopReason,
            });
          }
          // 쿨다운이면 그냥 이번 tick 스킵 (다음 tick에서 다시 시도)
          return;
        }

        for (const strat of strategies) {
          try {
            // 쿨다운 체크 — 너무 자주 평가 X
            const lastAt = getLastEvaluatedAt(strat.id);
            if (Date.now() - lastAt < 30_000) continue;  // 최소 30초 간격

            const r = await fetch('/api/autotrade/tick', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                asset:      strat.asset,
                market:     strat.market,
                timeframe:  strat.timeframe,
                conditions: strat.conditions,
              }),
              signal: AbortSignal.timeout(15_000),
            });
            setLastEvaluatedAt(strat.id, Date.now());

            if (!r.ok) {
              const errJson = await r.json().catch(() => ({}));
              const log: ExecutionLog = {
                id:           `log-${Date.now()}-${strat.id.slice(-6)}`,
                strategyId:   strat.id,
                strategyName: strat.name,
                asset:        strat.asset,
                timeframe:    strat.timeframe,
                action:       strat.action,
                status:       'error',
                at:           Date.now(),
                mode:         strat.mode,
                conditionsAll:  strat.conditions.length,
                conditionsPass: 0,
                conditionDetails: [],
                indicators:    {},
                reason:        errJson.message || `평가 실패 (status ${r.status})`,
              };
              saveLog(log);
              continue;
            }

            const d = await r.json();
            const { snapshot, evaluation } = d;

            // 시그널 발생?
            if (!evaluation.allPass) {
              // ★ 영원히 안 걸리는 전략은 **반드시** 남긴다.
              //
              // 아래 분기는 `passCount > 0` 일 때만 로그를 남긴다. 그런데
              // 엔진이 모르는 지표(MACD·볼린저밴드 등)를 고른 전략은
              // passCount 가 **언제나 0** 이라 로그조차 안 남았다. 화면에
              // 아무것도 안 뜨니 사용자는 "조건이 아직 안 맞았나 보다"
              // 하고 기다린다 — 기다려도 영원히 안 걸린다.
              const blockers: string[] = evaluation.unsupported ?? [];
              if (evaluation.neverPasses && blockers.length > 0) {
                const note = (evaluation.details ?? [])
                  .find((d: any) => d?.verdict === 'UNSUPPORTED' && d?.note)?.note;
                saveLog({
                  id:           `log-${Date.now()}-${strat.id.slice(-6)}`,
                  strategyId:   strat.id,
                  strategyName: strat.name,
                  asset:        strat.asset,
                  timeframe:    strat.timeframe,
                  action:       strat.action,
                  // 'skipped'(이번엔 안 맞음)가 아니다. 이건 **막힌** 것이다.
                  status:       'blocked',
                  at:           Date.now(),
                  mode:         strat.mode,
                  conditionsAll:  evaluation.details.length,
                  conditionsPass: evaluation.passCount,
                  conditionDetails: evaluation.details,
                  indicators:    snapshot,
                  reason:        `이 전략은 지금 설정으로는 걸리지 않습니다 — ${blockers.join(', ')}`
                               + (note ? ` · ${note}` : ''),
                });
                continue;
              }

              // skipped 로그는 너무 많이 쌓이지 않게 — 매 평가마다는 X, 
              // 조건이 1개라도 통과한 경우만 기록 (관찰용)
              if (evaluation.passCount > 0) {
                const log: ExecutionLog = {
                  id:           `log-${Date.now()}-${strat.id.slice(-6)}`,
                  strategyId:   strat.id,
                  strategyName: strat.name,
                  asset:        strat.asset,
                  timeframe:    strat.timeframe,
                  action:       strat.action,
                  status:       'skipped',
                  at:           Date.now(),
                  mode:         strat.mode,
                  conditionsAll:  evaluation.details.length,
                  conditionsPass: evaluation.passCount,
                  conditionDetails: evaluation.details,
                  indicators:    snapshot,
                  reason:        `조건 ${evaluation.passCount}/${evaluation.details.length} 통과`
                               + ((evaluation.dataMissing ?? []).length
                                   ? ` · 봉 부족으로 못 본 지표: ${evaluation.dataMissing.join(', ')}` : ''),
                };
                saveLog(log);
              }
              continue;
            }

            // 시그널 발생!
            // 쿨다운 재설정 (5분간 같은 전략 재평가 안 함)
            setLastEvaluatedAt(strat.id, Date.now() + RE_EVAL_COOLDOWN_MS);

            const price = snapshot.currentPrice;

            // 경제지표 회피 게이트 (CPI/FOMC/NFP)
            if (strat.avoidEconEvents) {
              try {
                const { checkEventWindow, parseCalendarEventsRead } = await import('@/lib/risk/eventGuard');
                const cr = await fetch('/api/calendar');
                const cd = await cr.json();
                // `data`와 `events` 둘 다 본다. 예전에는 `cd.events`만 봤는데
                // 라우트는 `data`만 줬다 — **항상 빈 배열**이었고, 그래서
                // 지표 회피가 켜져 있는데 한 번도 안 걸렸다.
                const rawEvents = (cd.data || cd.events || []).map((e: any) => ({
                  id: e.id, title: e.event || e.title, impact: e.impact,
                  date: e.date, time: e.time, at: e.dateTime ? new Date(e.dateTime).getTime() : undefined,
                  // **`time_known`을 같이 넘긴다.** 이게 빠지면 FRED 행이
                  // 점 이벤트가 된다 — 라우트는 "시각을 모른다"고 표시해
                  // 주는데(`time_known: false`), 저장된 timestamp 는
                  // `<날짜>T00:00:00Z` 라서 회피 창이 자정에 걸리고 정작
                  // 발표 시각에는 열린다. 표시를 여기서 버리면 그 표시를
                  // 만든 이유가 통째로 사라진다.
                  time_known: e.time_known,
                }));
                const read = parseCalendarEventsRead(rawEvents);
                // **확인하지 못한 것을 '회피 대상 없음'으로 넘기지 않는다.**
                // 판정과 흐름은 그대로 둔다(진입을 막는 것은 매매 정책
                // 변경이라 승인이 필요하다) — 대신 그 사실을 장부에 남겨
                // 회피가 켜져 있는데 아무것도 막지 않은 회차를 사람이
                // 구분할 수 있게 한다.
                if (read.listUnreadable || read.unreadable > 0) {
                  saveLog({
                    id: `log-${Date.now()}-${strat.id.slice(-6)}-econ`,
                    strategyId: strat.id, strategyName: strat.name,
                    asset: strat.asset, timeframe: strat.timeframe,
                    action: strat.action, status: 'error', at: Date.now(), mode: strat.mode,
                    conditionsAll: evaluation.details.length, conditionsPass: evaluation.passCount,
                    conditionDetails: evaluation.details, indicators: snapshot,
                    reason: read.listUnreadable
                      ? '경제지표 회피: 일정 목록을 받지 못했습니다 — 일정이 0건이라는 뜻이 아닙니다'
                      : `경제지표 회피: 일정 ${read.unreadable}건의 발표 시각을 읽지 못해 회피 판정에서 빠졌습니다`,
                  });
                }
                const guard = checkEventWindow(read.events, { beforeMin: 30, afterMin: 60, minImpact: 'high' });
                if (guard.blocked) {
                  saveLog({
                    id: `log-${Date.now()}-${strat.id.slice(-6)}`,
                    strategyId: strat.id, strategyName: strat.name,
                    asset: strat.asset, timeframe: strat.timeframe,
                    action: strat.action, status: 'blocked', at: Date.now(), mode: strat.mode,
                    conditionsAll: evaluation.details.length, conditionsPass: evaluation.passCount,
                    conditionDetails: evaluation.details, indicators: snapshot,
                    reason: `경제지표 회피: ${guard.reason}`,
                  });
                  continue;
                }
              } catch (e) {
                // **빈 `catch {}` 였다.** `/api/calendar` 가 실패하거나
                // 응답이 JSON 이 아니면 조용히 삼키고 그대로 진입으로
                // 내려갔다 — 회피를 켜 둔 사용자에게는 "지표 근처가
                // 아니었다"와 구분되지 않는다. 흐름은 그대로 두고
                // (막는 것은 승인 사항) 그 사실만 장부에 남긴다.
                saveLog({
                  id: `log-${Date.now()}-${strat.id.slice(-6)}-econerr`,
                  strategyId: strat.id, strategyName: strat.name,
                  asset: strat.asset, timeframe: strat.timeframe,
                  action: strat.action, status: 'error', at: Date.now(), mode: strat.mode,
                  conditionsAll: evaluation.details.length, conditionsPass: evaluation.passCount,
                  conditionDetails: evaluation.details, indicators: snapshot,
                  reason: '경제지표 회피: 일정을 확인하지 못해 회피 없이 진행했습니다 — '
                    + String((e as any)?.message ?? e).slice(0, 120),
                });
              }
            }

            // 시장상태(레짐) 게이트 — 나쁜 장에서 진입 차단
            if (strat.marketFilter && strat.marketFilter !== 'any' && snapshot.ema20 && snapshot.ema60 && price) {
              try {
                const { regimeAllowsEntry, regimeFromSnapshot } = await import('@/lib/risk/regime');
                // 국면을 **손으로 만들지 않는다.**
                //
                // 예전에는 여기서 detectRegime의 계산식을 복사해 객체를 조립했다.
                // 그러면 판정이 두 벌이 되고, 한쪽만 고쳐진다 — 실제로
                // detectRegime에 '봉이 모자라면 판정하지 않는다'를 넣었을 때
                // 이 조립본은 그 검사를 통째로 비껴갔다. `allowEntry: true`가
                // 상수로 박혀 있었으므로 계산이 무엇이든 허용이었다.
                //
                // 이 화면은 봉 배열이 아니라 스냅샷(ema20/ema60/atr)을 갖고
                // 있어 detectRegime을 그대로 부를 수 없다. 그래서 같은
                // 판정식을 쓰는 스냅샷 입구를 부른다.
                const regime = regimeFromSnapshot({
                  price, ema20: snapshot.ema20, ema60: snapshot.ema60, atr: snapshot.atr,
                });
                const gate = regimeAllowsEntry(regime, strat.action, strat.marketFilter);
                if (!gate.allowed) {
                  saveLog({
                    id: `log-${Date.now()}-${strat.id.slice(-6)}`,
                    strategyId: strat.id, strategyName: strat.name,
                    asset: strat.asset, timeframe: strat.timeframe,
                    action: strat.action, status: 'blocked', at: Date.now(), mode: strat.mode,
                    conditionsAll: evaluation.details.length, conditionsPass: evaluation.passCount,
                    conditionDetails: evaluation.details, indicators: snapshot,
                    reason: `시장상태 차단: ${gate.reason}`,
                  });
                  continue;
                }
              } catch (e) {
                // **경제지표 게이트와 같은 결함이다.** 레짐 계산이 던지면
                // 빈 `catch {}` 가 삼키고 그대로 진입으로 내려갔다 —
                // `marketFilter` 를 걸어 둔 사용자에게는 "장이 괜찮았다"와
                // 구분되지 않는다. 한 회차에 한쪽만 고치면 CLAUDE.md 가
                // 적어 둔 "경로가 둘인데 한쪽만 고침"이 된다.
                saveLog({
                  id: `log-${Date.now()}-${strat.id.slice(-6)}-regimeerr`,
                  strategyId: strat.id, strategyName: strat.name,
                  asset: strat.asset, timeframe: strat.timeframe,
                  action: strat.action, status: 'error', at: Date.now(), mode: strat.mode,
                  conditionsAll: evaluation.details.length, conditionsPass: evaluation.passCount,
                  conditionDetails: evaluation.details, indicators: snapshot,
                  reason: '시장상태 차단: 레짐을 확인하지 못해 필터 없이 진행했습니다 — '
                    + String((e as any)?.message ?? e).slice(0, 120),
                });
              }
            }

            // ── live 모드: 실제 거래소 주문 ──────────────────────
            // ── 브라우저는 주문을 내지 않는다 ──
            //
            // **여기에 실주문 코드가 있었다.** 141줄이었고, 하는 일은
            // 이랬다: 60초 타이머가 전략을 평가하고, 조건이 맞으면
            // `/api/binance/futures/order`에 `LIVE_ORDER_CONFIRMED`를
            // 붙여 실제 주문을 냈다.
            //
            // 그 전략 목록은 전략빌더가 **localStorage**에 넣어 둔 것이다.
            // 그래서:
            //
            //   · 탭을 닫으면 **진입한 포지션을 아무도 청산하지 않는다**
            //   · 다른 기기에서는 그 전략이 존재하지도 않는다
            //   · 저장소를 지우면 열린 포지션의 주인이 사라진다
            //   · 워커가 지키는 관문(마이그레이션·청산감시·지문·소유권·
            //     킬스위치)을 **하나도 지나지 않는다**
            //
            // 즉 워커와 별개인 **두 번째 실행 권한**이었다. 실제 돈이
            // 들어가기 전에 없애야 하는 종류다.
            //
            // 관문으로 막는 대신 코드를 들어냈다. 관문은 되돌릴 수 있지만
            // 없는 코드는 되돌릴 수 없다 — 그리고 `scripts/check-browser-orders.mjs`가
            // 이 파일에 주문 호출이 다시 생기면 CI에서 실패시킨다.
            //
            // 실거래·테스트넷 자동매매는 **서버 예약**(autotrade_schedules)이
            // 유일한 경로다. 워커가 돌리고, 브라우저와 무관하게 청산·보호까지
            // 책임진다. 아래 모의(paper) 경로는 거래소에 닿지 않으므로 그대로 둔다.
            if (strat.mode === 'live') {
              saveLog({
                id: `log-${Date.now()}-${strat.id.slice(-6)}`,
                strategyId: strat.id, strategyName: strat.name,
                asset: strat.asset, timeframe: strat.timeframe,
                action: strat.action, status: 'blocked', at: Date.now(), mode: 'live',
                conditionsAll: evaluation.details.length, conditionsPass: evaluation.passCount,
                conditionDetails: evaluation.details, indicators: snapshot,
                reason: '브라우저는 자동 주문을 내지 않습니다 — 탭을 닫으면 진입한 포지션을 '
                  + '아무도 청산하지 않기 때문입니다. 자동 → 예약에서 서버 실행으로 등록하세요',
              });
              continue;
            }

            // ── 모의도 브라우저가 체결하지 않는다 ──
            //
            // 예전에는 여기서 `paperBuy`/`paperSell`로 **localStorage 원화
            // 장부에** 체결했다. 그래서 모의계좌가 두 개였다 — 서버 PAPER
            // (paper_accounts · USDT · 실제 전략)와 이 로컬 장부가 서로
            // 다른 잔고를 보여 줬고, 어느 쪽이 진짜인지 알 수 없었다.
            //
            // 그리고 이 엔진은 **탭을 닫으면 멈춘다.** 진입만 하고 멈추면
            // 그 포지션을 아무도 청산하지 않는다 — 실전에서 막아 둔 것과
            // 같은 이유로 모의에서도 막는다.
            //
            // 모의 자동매매는 서버가 한다: 자동 → 예약에서 모드를 '모의'로
            // 등록하면 워커가 평가하고 `paperDispatch`가 모의 계좌에 체결한다.
            const result = { ok: false as const, reason:
              '브라우저는 모의 체결도 하지 않습니다 — 탭을 닫으면 그 포지션을 '
              + '아무도 청산하지 않기 때문입니다. 자동 → 예약에서 모드를 '
              + "'모의'로 등록하면 서버가 체결합니다" };

            const log: ExecutionLog = {
              id:           `log-${Date.now()}-${strat.id.slice(-6)}`,
              strategyId:   strat.id,
              strategyName: strat.name,
              asset:        strat.asset,
              timeframe:    strat.timeframe,
              action:       strat.action,
              status:       result.ok ? 'triggered' : 'error',
              at:           Date.now(),
              mode:         'paper',
              conditionsAll:  evaluation.details.length,
              conditionsPass: evaluation.passCount,
              conditionDetails: evaluation.details,
              indicators:    snapshot,
              // 브라우저는 체결하지 않으므로 체결 칸은 비운다.
              // **0으로 적으면 "0원에 체결됐다"로 읽힌다.**
              filledPrice:    undefined,
              filledAmount:   undefined,
              filledQuantity: undefined,
              reason:         result.reason,
            };
            saveLog(log);

            // Notification API (권한 있으면)
            if (typeof window !== 'undefined' &&
                'Notification' in window &&
                Notification.permission === 'granted' &&
                result.ok) {
              try {
                new Notification(`TRAIGO — ${strat.action === 'buy' ? '매수' : '매도'} 체결`, {
                  body: `${strat.asset} @ ${price.toLocaleString('ko-KR')} (${strat.name})`,
                  icon: '/icon-192.png',
                });
              } catch {}
            }
          } catch (e) {
            // 개별 전략 실패는 무시하고 다음
          }
        }
      } finally {
        runningRef.current = false;
      }
    };

    // 첫 실행 (10초 후 — 다른 초기화 끝난 뒤)
    const initTimer = setTimeout(tick, 10_000);
    // 이후 주기적
    intervalRef.current = setInterval(tick, POLL_INTERVAL_MS);

    return () => {
      clearTimeout(initTimer);
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, []);

  return null;
}
