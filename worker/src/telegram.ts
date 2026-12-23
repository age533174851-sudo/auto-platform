// worker/src/telegram.ts — 단일 상주 프로세스라 in-memory 쿨다운 OK
const lastSent = new Map<string, number>();
const inFlight = new Set<string>();

function creds(channel: 'money' | 'system') {
  const tk = channel === 'money' ? process.env.TELEGRAM_MONEY_BOT_TOKEN : process.env.TELEGRAM_SYSTEM_BOT_TOKEN;
  const ch = channel === 'money' ? process.env.TELEGRAM_MONEY_CHAT_ID : process.env.TELEGRAM_SYSTEM_CHAT_ID;
  return { token: tk || process.env.TELEGRAM_BOT_TOKEN || '', chat: ch || process.env.TELEGRAM_CHAT_ID || '' };
}

// 발송 실패해도 절대 throw 안 함 (호출측 킬스위치 로직 보호)
export async function alert(
  channel: 'money' | 'system',
  severity: 'critical' | 'warning' | 'info',
  title: string,
  fields?: Record<string, string | number>,
  dedup?: string,
): Promise<{ ok: boolean; throttled?: boolean }> {
  try {
    if (severity === 'info') return { ok: true };
    const key = dedup || `${severity}:${channel}:${title}`;
    const cd = severity === 'critical' ? 180000 : 300000;
    const now = Date.now();
    if (inFlight.has(key) || (lastSent.has(key) && now - (lastSent.get(key) as number) < cd)) return { ok: false, throttled: true };

    const { token, chat } = creds(channel);
    if (!token || !chat) return { ok: false };
    const icon = severity === 'critical' ? '🚨' : '⚠️';
    let text = `${icon} <b>TRAIGO ${severity === 'critical' ? 'EMERGENCY' : 'WARNING'}</b>\n\n<b>${title}</b>`;
    if (fields) for (const [k, v] of Object.entries(fields)) text += `\n${k}: ${v}`;
    // 전송 중 중복만 막는다. 실패한 시도에 성공 쿨다운을 남기지 않는다.
    inFlight.add(key);
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }),
        signal: AbortSignal.timeout(5000),
      });
      // **Telegram 이 접수했다고 말할 때만 보냈다고 적는다.**
      //
      // 예전에는 `r.ok` 만 봤다. Telegram 은 `200 {"ok":false,"description":…}`
      // 으로 거절한다 — 그때도 "보냈다"로 적고 **쿨다운까지 걸었다.** 가지 않은
      // 경고가 다음 3~5분 동안 재시도조차 못 하게 막는 쪽이 더 나쁘다.
      //
      // 같은 판정을 앱 쪽 `src/lib/notify/alerts.ts:rawSend` 가 이미 한다.
      // 본문을 못 읽거나(`null`) 글자 `"true"` 이면 접수가 아니다.
      const body = await r.json().catch(() => null);
      const accepted = r.ok && (body as any)?.ok === true;
      if (accepted) lastSent.set(key, now);
      return { ok: accepted };
    } finally {
      inFlight.delete(key);
    }
  } catch { return { ok: false }; }
}
