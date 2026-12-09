// src/lib/strategies/store.ts
// 사용자 전략 CRUD (localStorage 기반)
// 로그인 유저용 supabase 동기화는 별도 라운드.

import type { UserStrategy } from './types';
// ★ **시각을 읽었는지 판정하는 정본.** 여기에 복제하지 않는다 —
//   `listVerdict` 가 쓰는 것과 같은 함수다 (`CLAUDE.md`: 같은 판단이 두
//   곳에 있으면 언젠가 갈린다).
import { updatedAtUnreadable } from './syncPlan';

const KEY = 'tg_user_strategies_v1';

/**
 * 저장소의 줄 하나가 **전략의 모양인가.**
 *
 * ★ 2026-12-09 실측 (이 파일을 가짜 `localStorage` 로 그대로 돌린 값).
 * 정상 3건 뒤에 줄 하나를 더 넣었다:
 *
 *   `null` → **`TypeError: Cannot read properties of null (reading 'updatedAt')`**
 *            — `listStrategies()` 가 던진다. `StrategyBuilderPage` 는 그걸
 *            감싸지 않으므로 전략 목록 화면이 통째로 죽는다
 *   `'x'` · `5` · `[]` → 던지지는 않지만 **그 줄이 전략인 척 목록에 남는다**
 *            (`id` 가 `undefined` 인 칸). 그 목록은 `AutoTradeEngine` 과
 *            `risk/guard` 의 `.filter(s => s.enabled)` 로 그대로 흘러간다
 *
 * 저장소는 브라우저가 들고 있는 JSON 이다 — 예전 스키마, 반쯤 쓰인 값,
 * 다른 탭이 덮어쓴 값이 들어올 수 있다. **읽는 쪽이 모양을 본다.**
 */
function usableRow(v: unknown): v is UserStrategy {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return false;
  const id = (v as Record<string, unknown>).id;
  return typeof id === 'string' && id.trim() !== '';
}

function readAllCounted(): { strategies: UserStrategy[]; dropped: number } {
  if (typeof window === 'undefined') return { strategies: [], dropped: 0 };
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return { strategies: [], dropped: 0 };
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { strategies: [], dropped: 0 };
    const strategies = parsed.filter(usableRow);
    return { strategies, dropped: parsed.length - strategies.length };
  } catch { return { strategies: [], dropped: 0 }; }
}

function readAll(): UserStrategy[] {
  return readAllCounted().strategies;
}

/**
 * 저장에 **성공했는가.**
 *
 * ★ 예전에는 `catch {}` 였다. 그래서 `localStorage` 가 꽉 차거나 막혀
 * 쓰기가 실패해도 **부르는 쪽은 성공으로 알았다.** 실측 (쓰기를 던지게
 * 만든 상태):
 *
 *   `saveStrategy(...)`        → 저장된 객체를 돌려줬다. 실제 목록에는 없다
 *   `toggleEnabled('a', false)` → `{enabled:false}` 를 돌려줬다.
 *                                 **저장소에는 `enabled: true` 가 그대로**
 *
 * 두 번째가 비싸다. `risk/guard.autoDisableAllStrategies` 가 **일일 손실
 * 한도에 도달하면 활성 전략을 전부 끄는** 함수인데, 그 반환값을 보지
 * 않는다. 쓰기가 실패하면 **"자동매매 정지"를 실행했는데 전략은 켜진
 * 채로 남고 아무도 모른다.**
 */
function writeAll(list: UserStrategy[]): boolean {
  if (typeof window === 'undefined') return false;
  try { window.localStorage.setItem(KEY, JSON.stringify(list)); return true; }
  catch { return false; }
}

/**
 * 목록과 **그 목록이 온전한지**를 같이 돌려준다.
 *
 * `dropped` 는 전략의 모양이 아니어서 뺀 줄 수다. **0 으로 뭉개지 않는다** —
 * 화면이 "이게 전부"라고 그리면 사용자는 없다고 새로 만들고, 그러면 같은
 * 전략이 둘이 된다.
 *
 * ★ **정정해 둔다 — 내가 틀렸던 것.** 처음에는 "깨진 `updatedAt` 한 줄이
 *   비교 함수를 `NaN` 으로 만들어 목록 전체가 뒤섞인다"고 의심했다.
 *   실제로 돌려 보니 **그렇지 않았다**: n=4·10·22·23·30·60 에서 정상 줄의
 *   최신순은 전부 유지되고 깨진 줄만 맨 뒤로 갔다. 그래서 그것은 결함으로
 *   보고하지 않는다. 다만 **읽은 시각만 정렬하고 못 읽은 것은 뒤에 모으는**
 *   규율은 `listVerdict` 와 같게 둔다 — 엔진 구현에 기대지 않기 위해서다.
 */
export function listStrategiesVerdict(): {
  strategies: UserStrategy[];
  /** 전략의 모양이 아니어서 목록에서 뺀 줄 수 */
  dropped: number;
  /** 수정 시각을 읽지 못해 최신순에서 뺀 전략 수 */
  undated: number;
} {
  const { strategies, dropped } = readAllCounted();
  const dated = strategies.filter(s => !updatedAtUnreadable(s));
  const undated = strategies.filter(s => updatedAtUnreadable(s));
  return {
    strategies: [
      ...dated.sort((a, b) => b.updatedAt - a.updatedAt),
      ...undated,
    ],
    dropped,
    undated: undated.length,
  };
}

export function listStrategies(): UserStrategy[] {
  return listStrategiesVerdict().strategies;
}

export interface SaveOptions {
  /**
   * `updatedAt` 을 **지금 시각으로 다시 찍지 않는다.**
   *
   * 서버에서 내려받은 전략에 쓴다. 예전에는 `pullStrategies` 가 그냥
   * `saveStrategy(r)` 를 불렀고, 그래서 서버가 준 시각이 **이 브라우저의
   * 지금 시각으로 덮였다**(실측: 차이 96,175,285,850ms). 그러면 다음
   * 기기에서 `updatedAt` 을 비교할 때 "서버가 더 새롭다"가 거짓이 되어
   * **서버의 더 새 변경이 조용히 안 내려온다.**
   */
  keepUpdatedAt?: boolean;
}

/**
 * 전략 하나를 저장한다.
 *
 * 기본은 `updatedAt` 을 지금으로 찍는다 — 사용자가 직접 고친 것이기
 * 때문이다. `keepUpdatedAt` 은 그 반대로, 남이 적은 시각을 그대로 둔다.
 *
 * `keepUpdatedAt` 인데 `updatedAt` 이 유한한 수가 아니면 **아무것도 쓰지
 * 않고 `null` 을 돌려준다.** 모르는 시각을 지금으로 지어내면 그 전략이
 * "방금 고친 것"이 되어 다른 기기의 진짜 변경을 이긴다.
 */
export function saveStrategy(s: UserStrategy, opts?: SaveOptions): UserStrategy | null {
  const list = readAll();
  const idx = list.findIndex(x => x.id === s.id);
  const now = Date.now();
  let updated: UserStrategy;
  if (opts?.keepUpdatedAt) {
    const at = Number(s?.updatedAt);
    if (!Number.isFinite(at)) return null;
    updated = { ...s, updatedAt: at };
  } else {
    updated = { ...s, updatedAt: now };
  }
  if (idx >= 0) list[idx] = updated;
  else          list.push({ ...updated, createdAt: updated.createdAt || now });
  // **쓰기가 실패하면 저장된 객체를 돌려주지 않는다.** `sync.ts` 는 이미
  // `saveStrategy(...) != null` 로 `merged` 를 센다 — 지금까지는 쓰기가
  // 실패해도 "내려받아 저장했다"로 세어졌다.
  if (!writeAll(list)) return null;
  return updated;
}

/** 지웠는가. `false` 면 **저장소에는 아직 남아 있다.** */
export function deleteStrategy(id: string): boolean {
  return writeAll(readAll().filter(s => s.id !== id));
}

/**
 * 켜거나 끈다.
 *
 * `null` 은 **"그렇게 되지 않았다"**다 — 그 전략이 없거나, 쓰기가 실패해
 * 저장소의 값이 그대로다. 둘을 구분하지 않는 이유는 부르는 쪽이 할 일이
 * 같기 때문이다: **됐다고 믿지 않는다.** 특히 끄는 쪽에서, 안 꺼진 것을
 * 꺼졌다고 적으면 그 봇은 계속 돈다.
 */
export function toggleEnabled(id: string, enabled: boolean): UserStrategy | null {
  const list = readAll();
  const idx = list.findIndex(s => s.id === id);
  if (idx < 0) return null;
  const next = { ...list[idx], enabled, updatedAt: Date.now() };
  list[idx] = next;
  if (!writeAll(list)) return null;
  return next;
}

export function duplicateStrategy(id: string): UserStrategy | null {
  const list = readAll();
  const src  = list.find(s => s.id === id);
  if (!src) return null;
  const now = Date.now();
  const copy: UserStrategy = {
    ...src,
    // **`newStrategyId()`를 쓴다.** 여기만 'str-' + 밀리초였다 — 난수가
    // 없어서 두 사람이 같은 밀리초에 복제하면 id가 겹친다. 그러면 서버
    // upsert에서 한쪽 전략이 소리 없이 사라진다.
    id:        newStrategyId(),
    name:      `${src.name} (복사)`,
    enabled:   false,
    createdAt: now,
    updatedAt: now,
  };
  list.push(copy);
  writeAll(list);
  return copy;
}

export function newStrategyId(): string {
  return 'str-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}
