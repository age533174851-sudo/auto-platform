-- Independent SPOT +1R PAPER execution. Never enroll default/manual/USDM positions.
CREATE TABLE IF NOT EXISTS public.paper_half_spot_plans (
  position_id UUID PRIMARY KEY REFERENCES public.paper_positions(id),
  user_id UUID NOT NULL,
  paper_account_id UUID NOT NULL,
  policy TEXT NOT NULL CHECK (policy='wedom-half-one-r-spot-paper-v1'),
  target NUMERIC NOT NULL CHECK (target>0 AND target::TEXT NOT IN ('NaN','Infinity','-Infinity')),
  filled NUMERIC NOT NULL DEFAULT 0 CHECK (filled>=0 AND filled<=target AND filled::TEXT NOT IN ('NaN','Infinity','-Infinity')),
  initial_stop NUMERIC NOT NULL CHECK (initial_stop>0),
  target_price NUMERIC NOT NULL CHECK (target_price>0),
  entry_at TIMESTAMPTZ NOT NULL,
  stop_updated BOOLEAN NOT NULL DEFAULT false,
  protected_stop NUMERIC,
  FOREIGN KEY(paper_account_id,user_id) REFERENCES public.paper_accounts(id,user_id)
);
ALTER TABLE public.paper_half_spot_plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.paper_half_spot_plans FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.paper_half_spot_plans TO service_role;
-- A prior deployment path may have committed this policy before the migration
-- runner recorded success. Accept only the same definition when replaying.
DO $$
BEGIN
  CREATE POLICY paper_half_spot_service ON public.paper_half_spot_plans
    FOR ALL TO service_role USING (true) WITH CHECK (true);
EXCEPTION WHEN duplicate_object THEN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname='public' AND tablename='paper_half_spot_plans'
      AND policyname='paper_half_spot_service'
      AND roles=ARRAY['service_role']::name[] AND cmd='ALL'
      AND permissive='PERMISSIVE' AND qual='true' AND with_check='true'
  ) THEN
    RAISE EXCEPTION 'PAPER_HALF_SPOT_POLICY_MISMATCH: existing policy differs';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.paper_half_spot_open(
  p_user UUID,p_account UUID,p_receipt TEXT,p_symbol TEXT,p_quantity NUMERIC,
  p_price NUMERIC,p_stop NUMERIC,p_at TIMESTAMPTZ
) RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE v_balance NUMERIC; v_signal TEXT; v_old public.paper_positions%ROWTYPE;
  v_plan public.paper_half_spot_plans%ROWTYPE; v_open RECORD;
BEGIN
  SELECT a.balance INTO v_balance FROM public.paper_accounts a
    WHERE a.id=p_account AND a.user_id=p_user AND NOT a.is_default FOR UPDATE;
  IF v_balance IS NULL THEN RAISE EXCEPTION 'INDEPENDENT_ACCOUNT_REQUIRED'; END IF;
  IF p_receipt IS NULL OR p_receipt !~ '^[A-Za-z0-9_-]{1,80}$'
    OR p_symbol IS NULL OR p_symbol !~ '^[A-Z0-9]{3,24}$' THEN RAISE EXCEPTION 'ENTRY_RECEIPT_REQUIRED'; END IF;
  v_signal:='half-entry:'||p_account::TEXT||':'||p_receipt;
  SELECT * INTO v_old FROM public.paper_positions p WHERE p.signal_id=v_signal;
  IF v_old.id IS NOT NULL THEN
    SELECT * INTO v_plan FROM public.paper_half_spot_plans h WHERE h.position_id=v_old.id;
    IF v_old.user_id IS DISTINCT FROM p_user OR v_old.paper_account_id IS DISTINCT FROM p_account
      OR v_old.symbol IS DISTINCT FROM p_symbol OR v_old.open_quantity IS DISTINCT FROM p_quantity
      OR v_old.fill_price IS DISTINCT FROM p_price OR v_plan.initial_stop IS DISTINCT FROM p_stop
      THEN RAISE EXCEPTION 'ENTRY_RECEIPT_CONFLICT'; END IF;
    RETURN jsonb_build_object('paper',true,'code','DUPLICATE','positionId',v_old.id);
  END IF;
  IF p_quantity IS NULL OR p_quantity<=0 OR p_quantity::TEXT IN ('NaN','Infinity','-Infinity')
    OR p_price IS NULL OR p_price<=0 OR p_price::TEXT IN ('NaN','Infinity','-Infinity')
    OR p_stop IS NULL OR p_stop<=0 OR p_stop>=p_price OR p_stop::TEXT IN ('NaN','Infinity','-Infinity')
    OR p_at IS NULL OR p_at>clock_timestamp() OR p_at<clock_timestamp()-interval '60 seconds'
    THEN RAISE EXCEPTION 'FINITE_PAPER_ENTRY_REQUIRED'; END IF;
  IF EXISTS(SELECT 1 FROM public.paper_positions p WHERE p.paper_account_id=p_account AND p.status='open')
    THEN RAISE EXCEPTION 'ONE_INDEPENDENT_ENTRY_ONLY'; END IF;
  -- The research-1 preset caps capital and worst planned loss including entry/exit costs.
  IF p_quantity*p_price>v_balance OR
    p_quantity*(p_price-p_stop*(1-0.0002)*(1-0.0005)+p_price*0.0005)>v_balance*0.01
    THEN RAISE EXCEPTION 'PAPER_ENTRY_RISK_LIMIT'; END IF;
  SELECT * INTO v_open FROM public.paper_open_position(p_user,v_signal,'wedom-half-one-r-spot-paper-v1',
    NULL,p_symbol,'SPOT','LONG',p_price,p_price,p_quantity,p_quantity*p_price,1,p_quantity*p_price,
    p_stop,NULL,0,p_quantity*p_price*0.0005,'ISOLATED',p_at,p_account);
  IF v_open.status<>'OPENED' THEN RAISE EXCEPTION 'PAPER_ENTRY_NOT_OPENED: %',v_open.status; END IF;
  INSERT INTO public.paper_half_spot_plans(position_id,user_id,paper_account_id,policy,target,initial_stop,target_price,entry_at)
    VALUES(v_open.position_id,p_user,p_account,'wedom-half-one-r-spot-paper-v1',p_quantity/2,p_stop,2*p_price-p_stop,p_at);
  RETURN jsonb_build_object('paper',true,'code','OPENED','positionId',v_open.position_id);
END $$;
REVOKE ALL ON FUNCTION public.paper_half_spot_open(UUID,UUID,TEXT,TEXT,NUMERIC,NUMERIC,NUMERIC,TIMESTAMPTZ) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.paper_half_spot_open(UUID,UUID,TEXT,TEXT,NUMERIC,NUMERIC,NUMERIC,TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION public.paper_half_spot_step(
  p_user UUID,p_account UUID,p_position UUID,p_action TEXT,p_price NUMERIC,p_at TIMESTAMPTZ,
  p_quantity NUMERIC DEFAULT NULL,p_receipt TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE
  v_pos public.paper_positions%ROWTYPE;
  v_plan public.paper_half_spot_plans%ROWTYPE;
  v_old public.paper_sell_events%ROWTYPE;
  v_account UUID; v_challenge UUID; v_count INT; v_sell RECORD;
  v_id TEXT; v_code TEXT; v_stop NUMERIC;
BEGIN
  IF p_action NOT IN ('EVALUATE','FILL','PROTECT') OR p_action IS NULL THEN
    RAISE EXCEPTION 'INVALID_PAPER_ACTION';
  END IF;
  -- All money paths share account -> challenge -> position lock ordering.
  SELECT a.id INTO v_account FROM public.paper_accounts a
    WHERE a.id=p_account AND a.user_id=p_user AND NOT a.is_default FOR UPDATE;
  IF v_account IS NULL THEN RAISE EXCEPTION 'INDEPENDENT_ACCOUNT_REQUIRED'; END IF;
  SELECT c.id INTO v_challenge FROM public.paper_challenges c WHERE c.paper_account_id=p_account FOR UPDATE;
  SELECT * INTO v_pos FROM public.paper_positions p WHERE p.id=p_position FOR UPDATE;
  IF v_pos.id IS NULL OR v_pos.user_id IS DISTINCT FROM p_user
    OR v_pos.paper_account_id IS DISTINCT FROM p_account OR v_pos.market IS DISTINCT FROM 'SPOT'
    OR v_pos.side IS DISTINCT FROM 'LONG' OR v_pos.leverage IS DISTINCT FROM 1
    OR v_pos.strategy_id IS DISTINCT FROM 'wedom-half-one-r-spot-paper-v1' THEN
    RAISE EXCEPTION 'EXACT_OWNED_PAPER_POSITION_REQUIRED';
  END IF;
  IF v_pos.status<>'open' THEN RETURN jsonb_build_object('paper',true,'code','CLOSED'); END IF;
  IF v_pos.fill_price IS NULL OR v_pos.fill_price<=0 OR v_pos.quantity<=0
    OR v_pos.stop_loss IS NULL OR v_pos.stop_loss<=0
    OR v_pos.remaining_entry_fee_basis IS NULL OR v_pos.remaining_entry_fee_basis<0
    OR v_pos.fill_price::TEXT IN ('NaN','Infinity','-Infinity')
    OR v_pos.quantity::TEXT IN ('NaN','Infinity','-Infinity')
    OR v_pos.stop_loss::TEXT IN ('NaN','Infinity','-Infinity')
    OR v_pos.remaining_entry_fee_basis::TEXT IN ('NaN','Infinity','-Infinity')
    THEN RAISE EXCEPTION 'FINITE_REMAINING_COST_REQUIRED'; END IF;
  SELECT * INTO v_plan FROM public.paper_half_spot_plans h WHERE h.position_id=p_position;
  IF v_plan.position_id IS NOT NULL AND (v_plan.user_id IS DISTINCT FROM p_user
    OR v_plan.paper_account_id IS DISTINCT FROM p_account) THEN RAISE EXCEPTION 'PLAN_SCOPE_CHANGED'; END IF;
  -- Replay a specific receipt before quote freshness/quantity checks; it changes no money.
  IF p_action='FILL' THEN
    IF p_receipt IS NULL OR p_receipt !~ '^[A-Za-z0-9_-]{1,80}$' THEN RAISE EXCEPTION 'RECEIPT_REQUIRED'; END IF;
    v_id:='half:'||p_position::TEXT||':'||p_receipt;
    SELECT * INTO v_old FROM public.paper_sell_events e
      WHERE e.paper_account_id=p_account AND e.client_sell_id=v_id;
    IF v_old.id IS NOT NULL THEN
      IF v_old.user_id IS DISTINCT FROM p_user OR v_old.sold_quantity IS DISTINCT FROM p_quantity
        OR v_old.exit_price IS DISTINCT FROM p_price OR v_old.event_effective_at IS DISTINCT FROM p_at
        OR NOT EXISTS(SELECT 1 FROM public.paper_sell_event_lots l WHERE l.sell_id=v_old.id AND l.position_id=p_position)
        THEN RAISE EXCEPTION 'RECEIPT_CONFLICT'; END IF;
      v_code:='REPLAYED';
    END IF;
  END IF;
  IF v_code IS NULL THEN
    IF p_price IS NULL OR p_price<=0 OR p_price::TEXT IN ('NaN','Infinity','-Infinity')
      OR p_at IS NULL OR p_at>clock_timestamp() OR p_at<clock_timestamp()-interval '60 seconds'
      THEN RAISE EXCEPTION 'FRESH_PRICE_REQUIRED'; END IF;
    IF v_plan.position_id IS NULL THEN RAISE EXCEPTION 'ATOMIC_ENTRY_PLAN_REQUIRED'; END IF;
    IF p_at<v_plan.entry_at THEN RAISE EXCEPTION 'PRE_ENTRY_PRICE_REFUSED'; END IF;
    IF v_pos.quantity IS DISTINCT FROM v_pos.open_quantity-v_plan.filled THEN
      RAISE EXCEPTION 'POSITION_QUANTITY_CHANGED';
    END IF;
    IF p_action='FILL' THEN
      IF p_quantity IS NULL OR p_quantity<=0 OR p_quantity::TEXT IN ('NaN','Infinity','-Infinity')
        OR p_quantity>v_plan.target-v_plan.filled THEN RAISE EXCEPTION 'HALF_FILL_QUANTITY_REQUIRED'; END IF;
      IF p_price<v_plan.target_price THEN RAISE EXCEPTION 'ONE_R_NOT_REACHED'; END IF;
      -- Reuse canonical NUMERIC lot allocation/account/fee/challenge accounting.
      -- The symbol aggregate is safe only after this exact owned sole lot is proven.
      SELECT count(*) INTO v_count FROM public.paper_positions p
        WHERE p.user_id=p_user AND p.paper_account_id=p_account AND p.market='SPOT'
          AND p.symbol=v_pos.symbol AND p.status='open';
      IF v_count<>1 THEN RAISE EXCEPTION 'MIXED_HOLDING_REFUSED'; END IF;
      SELECT * INTO v_sell FROM public.paper_sell_holding(p_user,p_account,'SPOT',v_pos.symbol,
        NULL,p_quantity,p_price,0.0005,v_id,p_at);
      IF v_sell.out_status<>'SOLD' OR v_sell.out_sold_qty IS DISTINCT FROM p_quantity
        OR v_sell.out_lots<>1 THEN RAISE EXCEPTION 'PAPER_FILL_NOT_SETTLED'; END IF;
      UPDATE public.paper_half_spot_plans SET filled=filled+v_sell.out_sold_qty
        WHERE position_id=p_position RETURNING * INTO v_plan;
      SELECT * INTO v_pos FROM public.paper_positions p WHERE p.id=p_position;
    ELSIF p_action='PROTECT' THEN
      IF v_plan.filled<>v_plan.target OR v_pos.quantity<=0 THEN RAISE EXCEPTION 'HALF_FILL_INCOMPLETE'; END IF;
      -- Remaining entry basis + prospective exit fee/slippage. No realized-profit subsidy.
      v_stop:=greatest(v_pos.stop_loss,
        (v_pos.fill_price+v_pos.remaining_entry_fee_basis/v_pos.quantity)/((1-0.0005)*(1-0.0002)));
      IF p_price<=v_stop THEN
        RETURN jsonb_build_object('paper',true,'code','EXIT_REQUIRED','reason','본전 보호가 현재가 이상입니다');
      END IF;
      UPDATE public.paper_positions SET stop_loss=v_stop WHERE id=p_position;
      UPDATE public.paper_half_spot_plans SET stop_updated=true,protected_stop=v_stop
        WHERE position_id=p_position RETURNING * INTO v_plan;
      v_pos.stop_loss:=v_stop;
    END IF;
  END IF;
  v_code:=COALESCE(v_code,CASE WHEN v_plan.stop_updated THEN 'PAPER_STOP_UPDATED'
    WHEN v_plan.filled=v_plan.target THEN 'HALF_FILLED' WHEN v_plan.filled>0 THEN 'PARTIAL'
    WHEN p_price>=v_plan.target_price THEN 'WAIT_FILL' ELSE 'WAIT_TARGET' END);
  IF p_action='EVALUATE' AND v_plan.filled<v_plan.target AND p_price>=v_plan.target_price
    THEN v_code:='WAIT_FILL'; END IF;
  IF v_plan.stop_updated AND (v_plan.protected_stop IS NULL OR v_pos.stop_loss IS NULL
    OR v_pos.stop_loss<v_plan.protected_stop) THEN v_code:='PROTECTION_CHANGED'; END IF;
  RETURN jsonb_build_object('paper',true,'code',v_code,'policy',v_plan.policy,'target',v_plan.target::TEXT,
    'filled',v_plan.filled::TEXT,'toFill',(v_plan.target-v_plan.filled)::TEXT,
    'remaining',v_pos.quantity::TEXT,'stop',v_pos.stop_loss::TEXT,'targetPrice',v_plan.target_price::TEXT);
END $$;
REVOKE ALL ON FUNCTION public.paper_half_spot_step(UUID,UUID,UUID,TEXT,NUMERIC,TIMESTAMPTZ,NUMERIC,TEXT) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.paper_half_spot_step(UUID,UUID,UUID,TEXT,NUMERIC,TIMESTAMPTZ,NUMERIC,TEXT) TO service_role;
SELECT pg_notify('pgrst','reload schema');
