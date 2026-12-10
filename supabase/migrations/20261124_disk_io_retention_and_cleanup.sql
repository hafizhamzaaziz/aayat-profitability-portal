-- Free/Nano Disk IO budget was exhausted by large jsonb tables
-- (report_transactions ~594MB, audit_events ~150MB) plus background sync.
-- Keep a tight retention policy and drop a duplicate index so inventory
-- stays responsive without needing Micro compute.

-- Duplicate index on inventory_sales_facts_cache (advisor lint)
drop index if exists public.inv_sales_facts_account_date_idx;

create schema if not exists ops;

create or replace function ops.purge_disk_bloat(
  p_audit_days integer default 14,
  p_tx_days integer default 180,
  p_batch integer default 25000
)
returns jsonb
language plpgsql
security definer
set search_path = public, ops
set statement_timeout = '180s'
as $$
declare
  v_audit integer := 0;
  v_tx integer := 0;
  v_n integer;
begin
  -- Audit log: keep recent only (admin UI is recent-first).
  delete from public.audit_events
  where created_at < now() - make_interval(days => greatest(p_audit_days, 1));
  get diagnostics v_audit = row_count;

  -- Transaction line items: report totals / SKU breakdowns remain.
  -- Drill-down for periods older than retention will be empty until re-synced.
  loop
    delete from public.report_transactions
    where ctid in (
      select ctid
      from public.report_transactions
      where transaction_date < (current_date - greatest(p_tx_days, 30))
      limit greatest(p_batch, 1000)
    );
    get diagnostics v_n = row_count;
    v_tx := v_tx + v_n;
    exit when v_n = 0;
  end loop;

  analyze public.audit_events;
  analyze public.report_transactions;
  analyze public.inventory_sales_facts_cache;
  analyze public.inventory_daily_sales;
  analyze public.sku_mappings;

  return jsonb_build_object(
    'audit_deleted', v_audit,
    'transactions_deleted', v_tx,
    'audit_days', p_audit_days,
    'tx_days', p_tx_days
  );
end;
$$;

revoke all on function ops.purge_disk_bloat(integer, integer, integer) from public, anon, authenticated;
grant execute on function ops.purge_disk_bloat(integer, integer, integer) to service_role;

-- Weekly Sunday 04:00 UTC cleanup (low traffic). Safe if already exists.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'portal_disk_bloat_purge') then
    perform cron.unschedule('portal_disk_bloat_purge');
  end if;
  perform cron.schedule(
    'portal_disk_bloat_purge',
    '0 4 * * 0',
    $cron$select ops.purge_disk_bloat(14, 180, 25000)$cron$
  );
exception
  when undefined_table then
    -- pg_cron unavailable in some environments; retention still callable manually
    null;
  when undefined_function then
    null;
end $$;

-- Compact helper: TRUNCATE+reinsert reclaim file space after large deletes
-- (plain VACUUM cannot run via SQL editor transaction wrappers).
create or replace function ops.compact_heavy_tables()
returns jsonb
language plpgsql
security definer
set search_path = public, ops
set statement_timeout = '300s'
as $$
declare
  v_audit_before bigint;
  v_tx_before bigint;
  v_audit_after bigint;
  v_tx_after bigint;
  v_audit_n integer;
  v_tx_n integer;
begin
  v_audit_before := pg_total_relation_size('public.audit_events');
  v_tx_before := pg_total_relation_size('public.report_transactions');

  create temporary table audit_events_keep on commit drop as
    select * from public.audit_events;
  truncate public.audit_events;
  insert into public.audit_events select * from audit_events_keep;
  get diagnostics v_audit_n = row_count;

  create temporary table report_transactions_keep on commit drop as
    select * from public.report_transactions;
  truncate public.report_transactions;
  insert into public.report_transactions select * from report_transactions_keep;
  get diagnostics v_tx_n = row_count;

  analyze public.audit_events;
  analyze public.report_transactions;

  v_audit_after := pg_total_relation_size('public.audit_events');
  v_tx_after := pg_total_relation_size('public.report_transactions');

  return jsonb_build_object(
    'audit_rows', v_audit_n,
    'tx_rows', v_tx_n,
    'audit_before', pg_size_pretty(v_audit_before),
    'audit_after', pg_size_pretty(v_audit_after),
    'tx_before', pg_size_pretty(v_tx_before),
    'tx_after', pg_size_pretty(v_tx_after)
  );
end;
$$;

revoke all on function ops.compact_heavy_tables() from public, anon, authenticated;
grant execute on function ops.compact_heavy_tables() to service_role;
