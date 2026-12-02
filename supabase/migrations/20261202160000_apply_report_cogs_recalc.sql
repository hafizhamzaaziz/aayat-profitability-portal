-- Patch COGS on a saved report without replacing the rest of its breakdown.
--
-- The previous client update wrote `breakdown` back in full. A COGS edit
-- therefore restored an older copy of per-SKU rollup and ads metadata, and
-- the Saved Reports page (which reads perSkuRollup) no longer matched
-- reports.net_profit. This function changes only the COGS terms, using the
-- row's current values:
--
--   implied = net_profit + total_cogs + external_expenses
--   net_profit' = implied - new_cogs - external_expenses
--   marketplace rollup = net_profit' + external_expenses
--
-- That is the same formula as `nextReportProfit` in
-- lib/reports/stored-report-cogs.ts. Ads, fees, summary lines and warnings
-- stay as they are.
--
-- Per-SKU `cogs` is signed (negative = a cost), unlike reports.total_cogs.
-- Profit subtracts the increase in positive cost, matching `nextSkuNetProfit`:
--   net_profit - ((-new_signed) - (-old_signed))
-- Subtracting the signed delta instead would raise a SKU's profit when its
-- cost rises and pull the table away from the header. Safe to re-run: a new
-- total equal to the stored total leaves profit unchanged.

create or replace function public.apply_report_cogs_recalc(
  p_report_id uuid,
  p_total_cogs numeric,
  p_cogs_snapshot jsonb,
  p_sku_cogs jsonb
) returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_total_cogs numeric;
  v_net numeric;
  v_breakdown jsonb;
  v_external numeric;
  v_new_cogs numeric;
  v_new_net numeric;
  v_market numeric;
  v_updated integer;
  v_item jsonb;
begin
  select total_cogs, net_profit, breakdown
    into v_total_cogs, v_net, v_breakdown
  from public.reports
  where id = p_report_id
  for update;

  if not found then
    raise exception 'report % not found', p_report_id;
  end if;

  if v_breakdown ? 'perSkuRollup'
     and (v_breakdown->'perSkuRollup') ? 'externalExpensesNet'
     and jsonb_typeof(v_breakdown->'perSkuRollup'->'externalExpensesNet') = 'number'
  then
    v_external := (v_breakdown->'perSkuRollup'->>'externalExpensesNet')::numeric;
  else
    v_external := 0;
  end if;

  v_new_cogs := round(coalesce(p_total_cogs, 0), 2);
  v_new_net := round(coalesce(v_net, 0) + coalesce(v_total_cogs, 0) + v_external - v_new_cogs - v_external, 2);
  v_market := round(v_new_net + v_external, 2);

  update public.reports
  set
    total_cogs = v_new_cogs,
    net_profit = v_new_net,
    cogs_snapshot = coalesce(p_cogs_snapshot, '[]'::jsonb),
    breakdown = jsonb_set(
      jsonb_set(
        coalesce(v_breakdown, '{}'::jsonb),
        '{pnl}',
        coalesce(v_breakdown->'pnl', '{}'::jsonb) || jsonb_build_object(
          'purchaseCost', v_new_cogs,
          'netProfit', v_new_net
        ),
        true
      ),
      '{perSkuRollup}',
      coalesce(v_breakdown->'perSkuRollup', '{}'::jsonb) || jsonb_build_object(
        'marketplaceNetProfitSum', v_market,
        'externalExpensesNet', round(v_external, 2)
      ),
      true
    )
  where id = p_report_id;

  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    raise exception 'not allowed to recalculate report %', p_report_id;
  end if;

  if p_sku_cogs is not null and jsonb_typeof(p_sku_cogs) = 'array' then
    for v_item in select value from jsonb_array_elements(p_sku_cogs)
    loop
      update public.report_sku_breakdowns
      set
        net_profit = round(
          net_profit - (
            (-round((v_item->>'cogs')::numeric, 2)) - (-cogs)
          ),
          2
        ),
        cogs = round((v_item->>'cogs')::numeric, 2)
      where report_id = p_report_id
        and upper(sku) = upper(v_item->>'sku');
    end loop;
  end if;
end;
$$;

revoke all on function public.apply_report_cogs_recalc(uuid, numeric, jsonb, jsonb) from public, anon;
grant execute on function public.apply_report_cogs_recalc(uuid, numeric, jsonb, jsonb) to authenticated, service_role;
