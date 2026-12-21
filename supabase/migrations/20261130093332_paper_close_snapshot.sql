-- Additive SPOT close guard. No rows are changed by installing these functions.
-- Numeric text is echoed unchanged: JSON/JavaScript rounding must not weaken CAS.
CREATE OR REPLACE FUNCTION public.paper_close_snapshot_key(p_position public.paper_positions)
RETURNS JSONB LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'id', p_position.id, 'user_id', p_position.user_id,
    'paper_account_id', p_position.paper_account_id,
    'market', p_position.market, 'side', p_position.side,
    'status', p_position.status,
    'entry_price', p_position.entry_price::TEXT,
    'fill_price', p_position.fill_price::TEXT,
    'quantity', p_position.quantity::TEXT,
    'notional', p_position.notional::TEXT,
    'leverage', p_position.leverage::TEXT,
    'margin', p_position.margin::TEXT,
    'entry_fee', p_position.entry_fee::TEXT,
    'remaining_entry_fee_basis', p_position.remaining_entry_fee_basis::TEXT
  )
$$;

CREATE OR REPLACE FUNCTION public.paper_close_snapshot(p_position_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object('position', to_jsonb(pp),
                           'snapshot', public.paper_close_snapshot_key(pp))
    FROM public.paper_positions pp
   WHERE pp.id = p_position_id AND pp.status = 'open' AND pp.market = 'SPOT'
     AND pp.user_id IS NOT NULL AND pp.paper_account_id IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public.paper_settle_close_checked(
  p_position_id UUID, p_exit_price NUMERIC, p_exit_reason TEXT,
  p_exit_fee NUMERIC, p_gross_pnl NUMERIC, p_realized_pnl NUMERIC,
  p_pnl_pct NUMERIC, p_event_effective_at TIMESTAMPTZ,
  p_expected_snapshot JSONB
)
RETURNS TABLE (settled BOOLEAN, owner_id UUID, settled_pnl NUMERIC, settled_pnl_pct NUMERIC)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner UUID;
  v_account UUID;
  v_locked UUID;
  v_challenge UUID;
  v_position public.paper_positions%ROWTYPE;
BEGIN
  IF p_expected_snapshot IS NULL OR jsonb_typeof(p_expected_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'paper_close_snapshot_required: 잔여 수량 확인 없이 정산하지 않습니다';
  END IF;

  -- Identity lookup only. All money writers use account -> challenge -> position.
  SELECT pp.user_id, pp.paper_account_id INTO v_owner, v_account
    FROM public.paper_positions pp
   WHERE pp.id = p_position_id AND pp.status = 'open' AND pp.market = 'SPOT';
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::NUMERIC, NULL::NUMERIC;
    RETURN;
  END IF;
  IF v_owner IS NULL OR v_account IS NULL THEN
    RAISE EXCEPTION 'paper_close_scope_required: 현물 청산 계좌를 추정하지 않습니다';
  END IF;

  SELECT a.id INTO v_locked FROM public.paper_accounts a
   WHERE a.id = v_account AND a.user_id = v_owner FOR UPDATE;
  IF v_locked IS NULL THEN
    RAISE EXCEPTION 'paper_close_scope_changed: 소유 계좌를 확인하지 못했습니다';
  END IF;
  SELECT c.id INTO v_challenge FROM public.paper_challenges c
   WHERE c.paper_account_id = v_account FOR UPDATE;
  SELECT pp.* INTO v_position FROM public.paper_positions pp
   WHERE pp.id = p_position_id FOR UPDATE;

  -- Compare after any lock wait, while a partial sell cannot change the lot.
  -- Do not recalculate a second PnL formula in SQL. Reuse the original settlement.
  IF public.paper_close_snapshot_key(v_position) IS DISTINCT FROM p_expected_snapshot THEN
    RAISE EXCEPTION 'paper_close_snapshot_changed: 잔여 수량 또는 원가가 바뀌었습니다 — 다시 평가해야 합니다';
  END IF;
  RETURN QUERY SELECT s.* FROM public.paper_settle_close(
    p_position_id, p_exit_price, p_exit_reason, p_exit_fee, p_gross_pnl,
    p_realized_pnl, p_pnl_pct, p_event_effective_at) s;
END
$$;

REVOKE ALL ON FUNCTION public.paper_close_snapshot_key(public.paper_positions) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.paper_close_snapshot(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.paper_settle_close_checked(UUID, NUMERIC, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TIMESTAMPTZ, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.paper_close_snapshot_key(public.paper_positions) TO service_role;
GRANT EXECUTE ON FUNCTION public.paper_close_snapshot(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.paper_settle_close_checked(UUID, NUMERIC, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TIMESTAMPTZ, JSONB) TO service_role;

-- Existing PostgREST processes must see the functions before the web is released.
-- Delivery happens at transaction commit, after the service-only ACL is installed.
SELECT pg_notify('pgrst', 'reload schema');
