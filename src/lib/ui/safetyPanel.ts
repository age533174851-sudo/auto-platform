// src/lib/ui/safetyPanel.ts
//
// 안전 제어판(SafetyDashboard)이 서버 응답을 **어떻게 읽어 적는가**.
//
// 예전 화면은 `status?.killSwitch?.active`가 참이 아니면 전부 초록
// 「자동매매 정상 운영 중」이었다. 상태 요청이 실패해도(`catch {}`),
// 401·403·500이 `{ error }`를 돌려줘도 같은 초록이 나왔다. 그리고
// 「🛑 전체 정지」는 응답을 보지 않아 403을 받아도 아무 말이 없었다.
//
// 이 스위치(`/api/safety`)는 **서버 인스턴스 메모리의 웹훅 차단 플래그**다
// (`lib/safety` · `webhook/tradingview`가 본다). 꺼져 있다는 것이 자동매매
// 전체가 정상이라는 근거가 아니므로, 꺼짐을 「정상 운영 중」으로 적지 않는다.

export type SafetyKill = 'ACTIVE' | 'INACTIVE' | 'UNKNOWN';

export interface SafetyStatusView {
  kill: SafetyKill;
  headline: string;
  reason: string | null;
  activatedAt: string | null;
  /** 못 읽었으면 null — 0으로 적지 않는다 */
  dailyLossKRW: number | null;
  consecutiveLoss: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonNeg = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;

const count = (v: unknown): number | null => {
  const n = nonNeg(v);
  return n != null && Number.isInteger(n) ? n : null;
};

export const SAFETY_HEADLINE: Record<SafetyKill, string> = {
  ACTIVE: '🚨 긴급 정지 활성화됨',
  INACTIVE: '긴급 정지 꺼짐 — 웹훅 신호를 막지 않는 중',
  UNKNOWN: '긴급 정지 상태를 확인하지 못했습니다',
};

/** `/api/safety?action=status` 응답 하나를 화면이 쓸 모양으로 읽는다 */
export function readSafetyStatus(httpOk: boolean, body: unknown): SafetyStatusView {
  const ks = httpOk && isObj(body) && isObj(body.killSwitch) ? body.killSwitch : null;
  if (!ks || typeof ks.active !== 'boolean') {
    return { kill: 'UNKNOWN', headline: SAFETY_HEADLINE.UNKNOWN, reason: null,
      activatedAt: null, dailyLossKRW: null, consecutiveLoss: null };
  }
  const b = body as Record<string, unknown>;
  const kill: SafetyKill = ks.active ? 'ACTIVE' : 'INACTIVE';
  return {
    kill,
    headline: SAFETY_HEADLINE[kill],
    reason: typeof ks.reason === 'string' && ks.reason ? ks.reason : null,
    activatedAt: typeof ks.activatedAt === 'string' && ks.activatedAt ? ks.activatedAt : null,
    dailyLossKRW: nonNeg(b.dailyLossKRW),
    consecutiveLoss: count(b.consecutiveLoss),
  };
}

/**
 * 정지/해제 요청의 결과. **서버가 돌려준 상태가 요청과 같을 때만** 성공이다.
 * 응답을 보지 않으면 403도 「눌렀다」와 같은 모양이 된다.
 */
export function killActionResult(on: boolean, httpStatus: number, body: unknown): { ok: boolean; text: string } {
  const verb = on ? '정지' : '해제';
  const state = isObj(body) && body.ok === true && isObj(body.state) ? body.state : null;
  if (httpStatus >= 200 && httpStatus < 300 && state && state.active === on) {
    return { ok: true, text: on ? '긴급 정지를 켰습니다' : '긴급 정지를 해제했습니다' };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return { ok: false,
      text: `관리자 권한이 확인되지 않아 ${verb}하지 못했습니다 — 상태는 바뀌지 않았습니다` };
  }
  return { ok: false,
    text: `${verb}하지 못했습니다 (HTTP ${httpStatus}) — 상태가 바뀌었는지 다시 읽어 확인하세요` };
}
