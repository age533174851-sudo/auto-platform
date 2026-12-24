// src/lib/exchanges/positionRiskRead.ts
//
// **포지션 조회의 순서와 시각 경계 — 정본은 여기 하나다.**
//
// 왜 `binanceFutures.ts`에서 뗐는가
// ─────────────────────────────────
// 그 파일은 node 내장 `crypto`를 쓴다(서명). 그래서 검사기가 그 모듈을
// **컴파일할 수 없고**, 결국 "시각 경계가 맞는가"를 돌려서 확인할 수
// 없다. 이 저장소는 같은 함정을 `exitIntent.ts`에서 이미 겪었고 같은
// 방법으로 풀었다 — 판정을 순수 모듈로 떼서 검사기가 **실행**하게 한다.
//
// 이 파일은 네트워크를 모른다. 서명 조회와 시계를 전부 주입받는다.
//
// ★ 지키는 것 하나
// ────────────────
// `liquidationPrice`가 **관측된 시각**은 그 값을 담아 온 positionRisk
// 응답을 받은 시각이다. 그것 말고는 아무것도 그 자리에 적지 않는다:
//
//   · 요청을 보내기 **전** 시각 (왕복만큼 앞선다)
//   · 실패한 v2 요청의 시각 (성공한 관측의 시각이 아니다)
//   · 뒤이은 `/fapi/v3/account` 응답 시각 (청산가가 거기 없다)
//   · 거래소가 준 `updateTime` (문서는 그냥 "update time"이라고만 한다)

import { monotonicNowMs, monotonicSpanMs } from '../system/monotonicClock';
import { positionAmountOrNull } from '../engine/closeEvidence';

export interface SymbolPositionRisk {
  symbol: string;
  /**
   * 부호 있는 수량. 0이면 **포지션이 없다는 관측**이다.
   *
   * ★ 읽지 못한 수량이 이 자리에 0으로 들어오지 않는다. 깨진 증거는
   *   `risk: null`로 돌려보낸다 — 아래 `positionAmtOrNull` 참고.
   */
  positionAmt: number;
  /** 'isolated' | 'cross' */
  marginType: string;
  leverage: number | null;
  /** 0이면 거래소가 안 준 것이라 null */
  liquidationPrice: number | null;
  entryPrice: number | null;
  markPrice: number | null;
  /**
   * 거래소가 적어 준 **포지션 갱신 시각**. 없으면 null.
   *
   * ★ **이것을 마크가의 관측 시각으로 쓰지 마라.** 문서상 이 값은
   *   포지션의 update time이고, 마크가 호가가 만들어진 시각이라는
   *   보장이 없다 — 포지션을 사흘 안 건드렸으면 사흘 전 값이다.
   *   기준 마크가는 `readMarketSnapshot`이 시장 데이터에서 읽는다.
   *   그래서 이름도 `markPriceObservedAtMs`가 아니라 이것이다.
   *
   * ★ **청산가의 시각으로도 쓰지 마라.** 같은 이유다 — 공식 응답에
   *   `liquidationPrice` 전용 시각은 없다.
   */
  positionUpdateTimeMs: number | null;
}

/**
 * **포지션 조회가 실제로 어느 HTTP 경계에서 왔는가.**
 *
 * 이 helper는 한 번의 왕복이 아니다 — v2가 실패하면 v3를, 그 뒤 마진
 * 모드를 채우려고 `/fapi/v3/account`까지 부른다. 그래서 부르는 쪽이
 * 호출 **전에** 시각을 찍으면 그 값은 "응답을 받은 시각"이 아니라
 * "요청을 시작하기 전 시각"이고, 왕복 두세 번만큼 앞선다.
 *
 * ⑤B-0의 목적이 나중 문턱을 유도할 **정확한 관측**을 모으는 것이므로
 * 이건 이름 문제가 아니라 데이터 오염이다. 그래서 경계를 **여기서**
 * 잡는다.
 *
 * ★ `liquidationPrice`가 관측된 시각은 **positionRisk 응답 시점**이다.
 *   그 뒤 account를 더 불러도 그 시각으로 덮어쓰지 않는다 — 청산가는
 *   account 응답에 들어 있지 않다.
 *
 * ★ v2가 실패하고 v3로 갔으면 **v2의 시각을 v3 provenance로 재사용하지
 *   않는다.** 실패한 요청의 시각은 성공한 관측의 시각이 아니다.
 */
export interface PositionRiskProvenance {
  /** 어느 엔드포인트가 `liquidationPrice`를 줬는가. 못 받았으면 null */
  positionRiskSource: 'V2' | 'V3' | null;
  /** 그 요청을 **보내기 직전** 시각 */
  positionRiskRequestStartedAtMs: number | null;
  /** 그 응답을 **받은 직후** 시각 */
  positionRiskReceivedAtMs: number | null;
  /** 마진 모드·배율을 채우려고 부른 계정 조회. 안 불렀으면 null */
  accountRequestStartedAtMs: number | null;
  accountReceivedAtMs: number | null;

  // ── 지속시간 (duration) — **epoch 시각과 같은 칸에 담지 않는다** ──
  //
  //   위의 `…AtMs`는 전부 wall-clock epoch이다. provenance로는 맞지만
  //   **지연 표본으로는 위험하다** — NTP 보정이나 시계 점프가 일어나면
  //   그 순간의 차이가 음수가 되거나 몇 초씩 튄다. ⑤B-3이 그 표본으로
  //   문턱을 유도하면 보정 한 번이 문턱을 바꾼다.
  //
  //   그래서 지속시간은 **단조(monotonic) 시계**로 따로 잰다. 이 값들은
  //   duration이지 timestamp가 아니다 — 서로 빼거나 epoch과 비교하지
  //   않는다.

  /**
   * **성공한** positionRisk 왕복에 걸린 시간(ms, 단조).
   *
   * v2가 실패하고 v3로 갔으면 이것은 **v3 왕복**이다. helper 전체
   * 수행시간이 아니다 — 둘을 섞으면 지연 분포가 fallback 비용만큼
   * 통째로 오른쪽으로 밀린다.
   */
  positionRiskElapsedMs: number | null;
  /** 계정 조회 왕복(ms, 단조). 안 불렀으면 null */
  accountElapsedMs: number | null;
  /** helper 전체(실패한 v2 시도 포함, ms 단조). **위 둘과 다른 값이다** */
  helperElapsedMs: number | null;
}

const NO_PROVENANCE: PositionRiskProvenance = {
  positionRiskSource: null,
  positionRiskRequestStartedAtMs: null, positionRiskReceivedAtMs: null,
  accountRequestStartedAtMs: null, accountReceivedAtMs: null,
  positionRiskElapsedMs: null, accountElapsedMs: null, helperElapsedMs: null,
};

/**
 * 기본 단조 시계. **`Date.now()`가 아니다.**
 *
 * 정본은 `system/monotonicClock`이다 — 두 벌로 두면 한쪽만
 * `Date.now()` 폴백으로 되돌아가고, 그 줄만 조용히 오염된다.
 */
const defaultMonotonic = monotonicNowMs;

export async function readPositionRiskWithProvenance(
  symbol: string,
  /** 서명 조회. **주입받는다** — 이 파일은 네트워크를 모른다 */
  signed: (path: string, params?: Record<string, string | number>) => Promise<any>,
  /** 지금 시각(epoch). **시험이 고정한다** — 전역 `Date.now`를 바꾸지 않는다 */
  nowMs: () => number = () => Date.now(),
  /**
   * 단조 시계. duration 전용이고 epoch이 아니다. 못 쓰면 null을 준다.
   */
  monotonicMs: () => number | null = defaultMonotonic,
): Promise<{
  risk: SymbolPositionRisk | null; error: string | null;
  provenance: PositionRiskProvenance;
}> {
  const sym = symbol.toUpperCase().replace('/', '');
  const prov: PositionRiskProvenance = { ...NO_PROVENANCE };
  /** 두 단조 눈금의 차. 하나라도 없으면 **null이고 0이 아니다** */
  const span = monotonicSpanMs;
  const helperT0 = monotonicMs();

  /**
   * **못 읽은 수량을 0으로 적지 않는다.**
   *
   *   `parseFloat('bad') || 0`은 `NaN || 0`이므로 **0**이다. 그러면
   *   거래소가 깨진 본문을 줬을 때 앱은 "포지션 없음"을 관측한 것으로
   *   읽는다. 그 뒤 손절 복구는 `수량 0 → 보호할 것이 없다`로 조용히
   *   끝나고, **경고도 남지 않는다.** 실제로 그 자리가 비어 있었다.
   *
   *   그래서 읽을 수 없으면 `null`이고, 부르는 쪽은 그 관측을
   *   **쓰지 않는다**(`risk: null`).
   *
   *   `Number`를 쓰는 이유: `parseFloat('0.003XYZ')`는 0.003을 주지만
   *   그건 우리가 이해한 본문이 아니다. 앞부분만 맞는 쓰레기를
   *   수량으로 인정하지 않는다.
   */
  //
  //   ★ **10진수로 적힌 값만 받는다.** `Number('0x10')`은 16이다. 예전에는
  //     여기만 10진수 검사가 없어 `binanceFutures.qtyEvidence`("같은 규칙"이라고
  //     적혀 있다)와 답이 갈렸다. 판정은 정본 `positionAmountOrNull` 한 곳이다.
  const positionAmtOrNull = positionAmountOrNull;
  /**
   * **양수 관측값만 받는다 — 배율·청산가·진입가·마크가.**
   *
   *   예전에는 배율이 `parseInt`, 가격이 `parseFloat`이었다. 둘 다 앞부분만
   *   숫자여도 값을 준다 — `parseInt('100abc')`·`parseInt('100.9')`는 **100**이다.
   *   그 배율이 `futuresApplyLeverage`의 되읽기 값으로 가서, 깨진 본문이
   *   Exact100X의 「배율 100배 확인(되읽음)」이 됐다. 0·음수는 값이 아니라
   *   '못 받았음'이다.
   */
  const positiveOrNull = (raw: unknown): number | null => {
    const n = positionAmountOrNull(raw);
    return n != null && n > 0 ? n : null;
  };

  const shape = (row: any, extra?: { marginType?: string; leverage?: number | null }) => {
    const amt = positionAmtOrNull(row.positionAmt);
    if (amt === null) return null;
    return {
      symbol: String(row.symbol ?? sym),
      positionAmt: amt,
      marginType: String(extra?.marginType ?? row.marginType ?? '').toLowerCase(),
      // 0은 값이 아니라 '못 받았음'이다. v3는 계정 조회가 채운 값을 쓴다
      leverage: extra?.leverage != null ? extra.leverage : positiveOrNull(row.leverage),
      liquidationPrice: positiveOrNull(row.liquidationPrice),
      entryPrice: positiveOrNull(row.entryPrice),
      markPrice: positiveOrNull(row.markPrice),
      // 버리지 않고 보존하되 **마크가 시각이 아니다**(위 주석).
      positionUpdateTimeMs: (() => {
        const u = Number(row.updateTime);
        return Number.isFinite(u) && u > 0 ? u : null;
      })(),
    } as SymbolPositionRisk;
  };
  // 헤지 모드에서는 같은 심볼에 LONG/SHORT 두 줄이 온다. 열려 있는 쪽을
  // 고르고, 둘 다 0이면 첫 줄(설정값은 같다)을 쓴다.
  // **거절한 이유를 들고 간다.** `pick`이 null을 주는 까닭이 둘이다 —
  // 요청 심볼의 줄이 없는 것과, 전량 종료를 적으려는 자리에서 다리 하나를
  // 못 읽은 것. 부르는 쪽이 그 둘을 같은 문장으로 적으면 **왜 미확인인지**
  // 알 수 없고, 수량 때문임을 못박은 시험이 빨개진다.
  let pickWhy = '';
  const pick = (data: any) => {
    pickWhy = '';
    const rows = Array.isArray(data) ? data : [data];
    // ── 두 수정이 같은 버그를 각자 고쳤다. 둘 다 남긴다 ──
    //
    // main: 깨진 줄을 `NaN !== 0`으로 "열려 있음"이라 고르면 멀쩡한
    //       반대쪽 줄이 있어도 깨진 줄이 이긴다.
    // #436: ① 심볼이 다른 0을 요청 심볼의 종료 증거로 쓰지 않는다.
    //       ② 헤지 계좌에서 어느 한 다리라도 수량을 못 읽으면,
    //          다른 다리의 0으로 전량 종료를 확정하지 않는다.
    //
    // ①②는 main에 없던 것이고 **더 닫는 쪽**이다. 못 읽은 것을
    // 통과로 보지 않는 것이 이 파일의 규칙이다.
    const mine = rows.filter((r: any) => String(r?.symbol ?? '').toUpperCase() === sym);
    if (!mine.length) { pickWhy = '요청 심볼의 줄이 없습니다'; return null; }

    // 열려 있는 쪽을 **읽을 수 있는 수량으로만** 고른다 (main).
    const open = mine.find((r: any) => {
      const a = positionAmtOrNull(r?.positionAmt);
      return a !== null && a !== 0;
    });
    if (open) return open;

    // 여기 오면 "읽을 수 있는 0" 말고는 없다 — 즉 **전량 종료를 적으려는
    // 자리**다. 그런데 어느 한 다리를 못 읽었다면 그 0은 전량 종료의
    // 증거가 아니다. 못 읽은 것을 통과로 보지 않는다 (#436 ②).
    //
    // **거절은 이 자리에서만 한다.** 앞서 한 번은 다리 하나가 깨지면
    // 무조건 거절했는데, 그러면 반대쪽에 읽을 수 있는 노출이 있어도
    // 가려졌다 — main의 시험이 그것을 잡았다. 노출을 본 것은 참인
    // 관측이므로 버리지 않는다.
    if (mine.some((r: any) => positionAmtOrNull(r?.positionAmt) === null)) {
      pickWhy = '수량 증거가 유효하지 않습니다';
      return null;
    }
    return mine[0];
  };

  let v2Err = '';
  // ── v2 ──
  //
  //   실패하면 아래 v3가 **자기 시각을 새로 찍는다.** 여기서 찍은 값은
  //   실패한 요청의 것이므로 성공한 관측에 붙이지 않는다.
  const v2Started = nowMs();
  const v2T0 = monotonicMs();
  try {
    const raw = await signed('/fapi/v2/positionRisk', { symbol: sym });
    const v2Received = nowMs();
    const v2T1 = monotonicMs();
    const row = pick(raw);
    const shaped = row ? shape(row) : null;
    // 수량을 못 읽었으면 **v2를 관측으로 쓰지 않는다.** v3가 멀쩡한
    // 본문을 줄 수 있으므로 버리지 않고 넘어가고, 둘 다 못 읽으면
    // 아래에서 `risk: null`로 끝난다.
    if (row && row.marginType != null && !shaped) {
      v2Err = '수량 증거가 유효하지 않습니다';
    }
    if (shaped && row.marginType != null) {
      return {
        risk: shaped, error: null,
        provenance: {
          ...prov, positionRiskSource: 'V2',
          positionRiskRequestStartedAtMs: v2Started,
          positionRiskReceivedAtMs: v2Received,
          positionRiskElapsedMs: span(v2T0, v2T1),
          helperElapsedMs: span(helperT0, v2T1),
        },
      };
    }
    v2Err = row ? 'v2 마진 모드 누락' : 'v2 수량/심볼 누락 또는 비정상';
  } catch (e: any) { v2Err = String(e?.message || e); }

  // v3 + 계정 조회. v3에는 marginType·leverage가 없다.
  const v3Started = nowMs();
  // ★ **단조 눈금도 새로 찍는다.** 실패한 v2 시도의 시간을 성공한 v3
  //   왕복에 포함하면 지연 분포가 fallback 비용만큼 밀린다.
  const v3T0 = monotonicMs();
  try {
    const raw3 = await signed('/fapi/v3/positionRisk', { symbol: sym });
    // ★ **청산가가 관측된 시각은 여기다.** 아래 account 응답으로
    //   덮어쓰지 않는다 — 청산가는 그 응답에 들어 있지 않다.
    const v3Received = nowMs();
    const v3T1 = monotonicMs();
    const row = pick(raw3);
    if (!row) {
      return { risk: null,
        error: `포지션 ${pickWhy || '수량/심볼을 확인할 수 없습니다'} (v2: ${v2Err || '없음'})`,
        provenance: { ...prov } };
    }
    const p3: PositionRiskProvenance = {
      ...prov, positionRiskSource: 'V3',
      positionRiskRequestStartedAtMs: v3Started,
      positionRiskReceivedAtMs: v3Received,
      // 성공한 v3 왕복만. 실패한 v2 시도는 들어가지 않는다.
      positionRiskElapsedMs: span(v3T0, v3T1),
    };

    let marginType: string | undefined;
    let leverage: number | null | undefined;
    p3.accountRequestStartedAtMs = nowMs();
    const acctT0 = monotonicMs();
    try {
      const acct: any = await signed('/fapi/v3/account');
      p3.accountReceivedAtMs = nowMs();
      p3.accountElapsedMs = span(acctT0, monotonicMs());
      const p = (acct?.positions || []).find((x: any) => String(x?.symbol) === sym);
      if (p) {
        // v3 계정은 isolated 여부를 boolean으로 준다
        marginType = p.isolated === true ? 'isolated' : p.isolated === false ? 'cross' : undefined;
        leverage = positiveOrNull(p.leverage);
      }
    } catch { /* marginType은 빈 값 → 검사가 '확인 못 함'으로 잡는다 */ }

    p3.helperElapsedMs = span(helperT0, monotonicMs());
    const shaped3 = shape(row, { marginType, leverage });
    if (!shaped3) {
      // 못 읽은 수량은 **관측이 아니다.** 0으로 적으면 손절 복구가
      // "보호할 것 없음"으로 조용히 끝난다.
      return {
        risk: null,
        error: `포지션 수량 증거가 유효하지 않습니다 (v2: ${v2Err || '없음'})`,
        provenance: p3,
      };
    }
    return {
      risk: shaped3,
      // 마진 모드를 못 채웠으면 그 사실을 남긴다. 값만 비워 두면 또
      // "왜 확인 못 했지"가 된다.
      error: marginType ? null : `마진 모드를 계정 조회에서 못 찾았습니다 (v2: ${v2Err || '없음'})`,
      provenance: p3,
    };
  } catch (e: any) {
    return {
      risk: null,
      error: `포지션 조회 실패 — v2: ${v2Err || '시도 안 함'} / v3: ${String(e?.message || e)}`,
      provenance: { ...prov },
    };
  }
}
