// src/lib/engine/paperAutomationGate.ts
//
// **모의 자동매매 회차가 왜 안 돌았는지를 값으로 남긴다.**
//
// 무엇이 실제로 일어났나
// ──────────────────────
// `/api/paper/exit-monitor`가 회차를 깨우는 자리는 이 한 줄이었다:
//
//     if (uid === null && failed === 0 && plan.unknownMarks === 0) {
//       automation = await runDuePaperAutomation(sb);
//     }
//
// 열린 모의 포지션 **하나라도** 시세를 못 받으면 `unknownMarks > 0`이 되고,
// 그러면 `runDuePaperAutomation`이 **아예 불리지 않는다.** 그때 일어나는 일:
//
//   · `paper_auto_claim()`이 안 불려서 **회차 기록이 생기지 않는다**
//   · 응답은 `HTTP 200 · ok:true · automation:null`
//   · 15분 워크플로는 **초록**
//   · 화면은 마지막 회차가 낡았다는 이유로 "지연"만 띄운다
//
// 즉 사용자가 스위치를 켜 두었는데 평가도 진입도 돌지 않고, **왜 안 도는지가
// 어디에도 없다.** 심볼 하나가 조회 불가인 채로 남아 있으면 그 상태가
// 계속되고, `sweep(null)`은 모든 사용자를 훑으므로 **한 사람의 막힌 심볼이
// 전원의 회차를 막는다.**
//
// 이 파일이 하는 일
// ─────────────────
// 관문의 **규칙은 그대로 둔다.** "앞이 안 보이면 새로 진입하지 않는다"는
// 맞는 규칙이고, 약하게 만들지 않는다. 바꾸는 것은 하나다 —
// **막혔을 때 그 사실과 이유를 돌려준다.** 호출부는 그것을 회차 기록으로
// 남기고, 화면은 그것을 그린다.
//
// 모르는 것을 "정상"으로 적지 않는다: 시세를 못 읽은 것은 `0건`이 아니라
// `BLOCKED_UNREADABLE_MARKS`이고, 막힌 심볼 이름을 함께 남긴다.

/** 관문 판정. 문자열 하나로 화면·로그·회차 기록이 같은 말을 쓴다. */
export type PaperGateCode =
  /** 돌려도 된다 */
  | 'READY'
  /** 깨우는 경로가 아니다 (사용자 토큰 조회) — 고장이 아니다 */
  | 'NOT_WAKE_PATH'
  /** 보호 청산이 실패했다. 앞이 안 보이는 상태로 새로 진입하지 않는다 */
  | 'BLOCKED_FAILED_EXITS'
  /** 열린 포지션의 시세를 못 읽었다. **0건이 아니라 모르는 것이다** */
  | 'BLOCKED_UNREADABLE_MARKS';

export interface PaperGateVerdict {
  /** 회차를 평가·진입까지 돌려도 되는가 */
  ready: boolean;
  code: PaperGateCode;
  /** 사람이 읽고 바로 조치할 수 있는 한 문장 */
  message: string;
  unknownMarks: number;
  unknownSymbols: string[];
  failedExits: number;
}

const list = (xs: unknown): string[] =>
  (Array.isArray(xs) ? xs : [])
    .map((x) => String(x ?? '').trim())
    .filter(Boolean);

const count = (n: unknown): number => {
  // **`Number(null)`은 0이다.** 그래서 `Number()`부터 돌리면 `null`이
  // "0건"으로 읽히고, 집계를 못 읽은 회차가 통과한다. 이 시험이 그것을
  // 잡았다(`unknownMarks=null` → ready=true). 숫자만 숫자로 받는다.
  if (typeof n !== 'number' || !Number.isFinite(n)) return Number.NaN;
  const v = Math.floor(n);
  return v >= 0 ? v : Number.NaN;
};

/**
 * 이번 회차를 평가·진입까지 돌려도 되는가 — 그리고 안 되면 왜인가.
 *
 * 규칙은 고치기 전과 같다: **깨우는 경로이고, 보호 청산 실패가 0이고,
 * 시세를 못 읽은 포지션이 0일 때만** 돌린다. 달라진 것은 막힌 이유를
 * 값으로 돌려준다는 것뿐이다.
 *
 * @param i.wakePath      cron·관리자 경로인가 (`uid === null`)
 * @param i.failedExits   이번 훑기에서 닫기에 실패한 포지션 수
 * @param i.unknownMarks  시세를 못 읽어 건드리지 못한 포지션 수
 * @param i.unknownSymbols 그 심볼들 (사람이 조치할 대상)
 */
export function paperAutomationGate(i: {
  wakePath: boolean;
  failedExits: unknown;
  unknownMarks: unknown;
  unknownSymbols?: unknown;
}): PaperGateVerdict {
  const unknownSymbols = list(i?.unknownSymbols);
  const failedExits = count(i?.failedExits);
  const unknownMarks = count(i?.unknownMarks);
  const base = {
    unknownMarks: Number.isFinite(unknownMarks) ? unknownMarks : 0,
    unknownSymbols,
    failedExits: Number.isFinite(failedExits) ? failedExits : 0,
  };

  if (!i?.wakePath) {
    return {
      ...base, ready: false, code: 'NOT_WAKE_PATH',
      message: '화면 조회는 회차를 전진시키지 않습니다 (예약·관리자 경로에서만 돕니다)',
    };
  }

  // **모르는 수를 0으로 읽지 않는다.** 숫자로 안 온 것은 차단이다.
  if (!Number.isFinite(failedExits) || !Number.isFinite(unknownMarks)) {
    return {
      ...base, ready: false, code: 'BLOCKED_UNREADABLE_MARKS',
      message: '이번 훑기의 집계를 읽지 못했습니다 — 0건이라는 뜻이 아니라서 새 진입을 멈춥니다',
    };
  }

  if (failedExits > 0) {
    return {
      ...base, ready: false, code: 'BLOCKED_FAILED_EXITS',
      message: `보호 청산 ${failedExits}건이 실패했습니다 — 닫지 못한 포지션을 둔 채로 새로 진입하지 않습니다`,
    };
  }

  if (unknownMarks > 0) {
    const names = unknownSymbols.length
      ? ` (${unknownSymbols.slice(0, 6).join(', ')}${unknownSymbols.length > 6 ? ` 외 ${unknownSymbols.length - 6}건` : ''})`
      : '';
    return {
      ...base, ready: false, code: 'BLOCKED_UNREADABLE_MARKS',
      message: `열린 포지션 ${unknownMarks}건의 시세를 읽지 못했습니다${names}`
        + ' — 손절·익절을 판정할 수 없어 새 진입을 멈춥니다. 그 종목을 닫거나 시세 출처를 고치면 다음 회차에 풀립니다',
    };
  }

  return { ...base, ready: true, code: 'READY', message: '평가·진입을 돌립니다' };
}

/**
 * 화면이 쓰는 한국어 라벨. **코드와 같은 파일에 둔다** — 화면에서 따로
 * 적으면 코드가 늘 때 라벨이 빠지고, 사용자는 `BLOCKED_…`를 그대로 본다.
 */
export const PAPER_GATE_LABEL: Record<PaperGateCode, string> = {
  READY: '평가·진입 가능',
  NOT_WAKE_PATH: '화면 조회 — 회차를 전진시키지 않음',
  BLOCKED_FAILED_EXITS: '진입 차단 · 보호 청산 실패',
  BLOCKED_UNREADABLE_MARKS: '진입 차단 · 시세 못 읽음',
};

/** 이 코드가 관문이 막은 것인가 (화면에서 눈에 띄게 그릴지 판단) */
export function isPaperGateBlock(code: unknown): boolean {
  return typeof code === 'string' && code.startsWith('BLOCKED_');
}
