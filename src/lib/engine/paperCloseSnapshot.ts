/** A server-only SPOT close uses a database-issued, exact numeric-text snapshot.
 * Missing migration/read failures must never fall back to an unchecked close. */
export async function readPaperCloseSnapshot(sb: any, original: any): Promise<
  { ok: true; position: any; snapshot: Record<string, unknown> } |
  { ok: false; error: string }
> {
  try {
    const { data, error } = await sb.rpc('paper_close_snapshot', { p_position_id: original.id });
    if (error) throw new Error(String(error?.message ?? error));
    const p = data?.position, snapshot = data?.snapshot;
    if (!p || p.status !== 'open' || p.market !== 'SPOT' || p.id !== original.id
        || !p.user_id || !p.paper_account_id || p.user_id !== original.user_id
        || p.paper_account_id !== original.paper_account_id
        || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
        || snapshot.id !== p.id || snapshot.user_id !== p.user_id
        || snapshot.paper_account_id !== p.paper_account_id
        || typeof snapshot.quantity !== 'string'
        || typeof snapshot.remaining_entry_fee_basis !== 'string') {
      return { ok: false, error: '현물 잔여 수량·소유 계좌를 확인하지 못해 청산하지 않았습니다' };
    }
    // Echo the token verbatim. Converting it to Number loses fractional units.
    return { ok: true, position: p, snapshot };
  } catch (e: any) {
    return { ok: false, error: `현물 잔여 수량 검증을 읽지 못해 청산하지 않았습니다: ${String(e?.message ?? e).slice(0, 160)}` };
  }
}
