// src/lib/strategies/store.ts
// 사용자 전략 CRUD (localStorage 기반)
// 로그인 유저용 supabase 동기화는 별도 라운드.

import type { UserStrategy } from './types';

const KEY = 'tg_user_strategies_v1';

function readAll(): UserStrategy[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function writeAll(list: UserStrategy[]): void {
  if (typeof window === 'undefined') return;
  try { window.localStorage.setItem(KEY, JSON.stringify(list)); } catch {}
}

export function listStrategies(): UserStrategy[] {
  return readAll().sort((a, b) => b.updatedAt - a.updatedAt);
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
  writeAll(list);
  return updated;
}

export function deleteStrategy(id: string): void {
  writeAll(readAll().filter(s => s.id !== id));
}

export function toggleEnabled(id: string, enabled: boolean): UserStrategy | null {
  const list = readAll();
  const idx = list.findIndex(s => s.id === id);
  if (idx < 0) return null;
  list[idx] = { ...list[idx], enabled, updatedAt: Date.now() };
  writeAll(list);
  return list[idx];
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
