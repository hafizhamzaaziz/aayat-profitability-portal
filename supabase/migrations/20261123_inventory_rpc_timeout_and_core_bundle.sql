-- Inventory page loads from Vercel bom1 against Postgres eu-west-1 and fans out
-- many PostgREST calls. Authenticated/authenticator statement_timeout is 8s, so
-- Disk IO wait cancels inventory_stock_position / inventory_demand_summary.
-- Hoist a longer timeout on the RPCs PostgREST calls, tighten the stock join,
-- and expose one core bundle so the page pays one round-trip for both heavies.

create or replace function public.inventory_stock_position(p_account_id uuid)
returns table (
  sku_mapping_id uuid,
  baseline_date date,
  baseline_at timestamptz,
  baseline_source text,
  baseline_amazon integer,
  baseline_warehouse integer,
  moves_warehouse integer,
  moves_amazon integer,
  sold_warehouse integer,
  returned_warehouse integer,
  sold_fba integer,
  last_sale_date date
)
language sql
stable
security definer
set search_path = public
set statement_timeout = '60s'
as $$
  with mappings as (
    select id from public.sku_mappings where account_id = p_account_id
  ),
  baseline as (
    select distinct on (l.sku_mapping_id)
      l.sku_mapping_id, l.level_date, l.updated_at, l.source, l.amazon_units, l.warehouse_units
    from public.inventory_levels l
    where l.account_id = p_account_id
    order by l.sku_mapping_id, l.level_date desc, l.updated_at desc
  ),
  moves as (
    select
      mv.sku_mapping_id,
      sum(case when mv.location = 'warehouse' then mv.units_delta else 0 end)::integer as moves_warehouse,
      sum(case when mv.location = 'amazon' then mv.units_delta else 0 end)::integer as moves_amazon
    from public.inventory_movements mv
    left join baseline b on b.sku_mapping_id = mv.sku_mapping_id
    where mv.account_id = p_account_id
      and mv.movement_type in ('po_receipt', 'fba_shipment_out', 'fba_received', 'customer_return', 'b2b_outbound', 'damaged', 'adjustment')
      and (b.sku_mapping_id is null or mv.created_at > b.updated_at + interval '5 seconds')
    group by mv.sku_mapping_id
  ),
  channel_hosts as (
    select
      link.platform,
      upper(link.external_sku) as external_sku_key,
      link.sku_mapping_id as host_mapping_id
    from public.channel_sku_links link
    where link.account_id = p_account_id
      and link.sku_mapping_id is not null
  ),
  source_keys as (
    select
      sm.id as source_mapping_id,
      'temu'::text as platform,
      upper(sm.temu_sku_id) as sku_key
    from public.sku_mappings sm
    where sm.account_id = p_account_id
      and nullif(trim(sm.temu_sku_id), '') is not null
    union all
    select
      sm.id,
      'tiktok',
      upper(sm.tiktok_seller_sku)
    from public.sku_mappings sm
    where sm.account_id = p_account_id
      and nullif(trim(sm.tiktok_seller_sku), '') is not null
  ),
  attributed as (
    select
      case
        when h.host_mapping_id is not null and h.host_mapping_id <> d.sku_mapping_id
          then h.host_mapping_id
        else d.sku_mapping_id
      end as sku_mapping_id,
      d.platform,
      d.channel,
      d.sold_units,
      d.returns_units,
      d.sale_date
    from public.inventory_daily_sales d
    left join source_keys sk
      on sk.source_mapping_id = d.sku_mapping_id
     and sk.platform = d.platform
    left join channel_hosts h
      on h.platform = d.platform
     and h.external_sku_key = sk.sku_key
    where d.account_id = p_account_id
  ),
  sales as (
    select
      a.sku_mapping_id,
      sum(case when a.platform = 'amazon' and a.channel = 'fba' then 0 else a.sold_units end)::integer as sold_warehouse,
      sum(case when a.platform = 'amazon' and a.channel = 'fba' then 0 else a.returns_units end)::integer as returned_warehouse,
      sum(case when a.platform = 'amazon' and a.channel = 'fba' then a.sold_units else 0 end)::integer as sold_fba,
      max(a.sale_date) as last_sale_date
    from attributed a
    left join baseline b on b.sku_mapping_id = a.sku_mapping_id
    where b.sku_mapping_id is null or a.sale_date > b.level_date
    group by a.sku_mapping_id
  )
  select
    m.id,
    b.level_date,
    b.updated_at,
    b.source,
    coalesce(b.amazon_units, 0),
    coalesce(b.warehouse_units, 0),
    coalesce(mv.moves_warehouse, 0),
    coalesce(mv.moves_amazon, 0),
    coalesce(s.sold_warehouse, 0),
    coalesce(s.returned_warehouse, 0),
    coalesce(s.sold_fba, 0),
    s.last_sale_date
  from mappings m
  left join baseline b on b.sku_mapping_id = m.id
  left join moves mv on mv.sku_mapping_id = m.id
  left join sales s on s.sku_mapping_id = m.id;
$$;

create or replace function public.inventory_demand_summary(p_account_id uuid)
returns table (
  sku_mapping_id uuid,
  channel text,
  units_7 numeric,
  units_30 numeric,
  units_90 numeric,
  units_365 numeric,
  first_sale_date date,
  last_sale_date date
)
language sql
stable
security definer
set search_path = public
set statement_timeout = '60s'
as $$
  with amazon_keys as (
    select sm.id as sku_mapping_id,
      upper(trim(replace(sm.amazon_sku, chr(160), ' '))) as sku_key
    from public.sku_mappings sm
    where sm.account_id = p_account_id
      and nullif(trim(sm.amazon_sku), '') is not null
  ),
  temu_keys as (
    select sm.id as sku_mapping_id,
      upper(trim(replace(sm.temu_sku_id, chr(160), ' '))) as sku_key
    from public.sku_mappings sm
    where sm.account_id = p_account_id
      and nullif(trim(sm.temu_sku_id), '') is not null
  ),
  facts as (
    select
      k.sku_mapping_id,
      coalesce(f.channel, 'fbm') as channel,
      f.sale_date,
      f.qty
    from public.inventory_sales_facts_cache f
    join amazon_keys k
      on k.sku_key = upper(trim(replace(coalesce(f.sku, ''), chr(160), ' ')))
    where f.account_id = p_account_id
      and lower(f.platform) like 'amazon%'
      and f.qty > 0
      and f.sale_date >= current_date - 366
    union all
    select
      k.sku_mapping_id,
      'temu',
      f.sale_date,
      f.qty
    from public.inventory_sales_facts_cache f
    join temu_keys k
      on k.sku_key = upper(trim(replace(coalesce(f.sku, ''), chr(160), ' ')))
    where f.account_id = p_account_id
      and lower(f.platform) like 'temu%'
      and f.qty > 0
      and f.sale_date >= current_date - 366
    union all
    select d.sku_mapping_id, 'tiktok', d.sale_date, d.sold_units
    from public.inventory_daily_sales d
    where d.account_id = p_account_id
      and d.platform = 'tiktok'
      and d.sold_units > 0
      and d.sale_date >= current_date - 366
  )
  select
    sku_mapping_id,
    channel,
    sum(case when sale_date >= current_date - 7 and sale_date < current_date then qty else 0 end),
    sum(case when sale_date >= current_date - 30 and sale_date < current_date then qty else 0 end),
    sum(case when sale_date >= current_date - 90 and sale_date < current_date then qty else 0 end),
    sum(case when sale_date >= current_date - 365 and sale_date < current_date then qty else 0 end),
    min(sale_date),
    max(sale_date)
  from facts
  group by sku_mapping_id, channel;
$$;

create or replace function public.inventory_workspace_core(p_account_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
set statement_timeout = '60s'
as $$
  select jsonb_build_object(
    'position', coalesce((
      select jsonb_agg(to_jsonb(p))
      from public.inventory_stock_position(p_account_id) p
    ), '[]'::jsonb),
    'demand', coalesce((
      select jsonb_agg(to_jsonb(d))
      from public.inventory_demand_summary(p_account_id) d
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.inventory_stock_position(uuid) from public, anon;
grant execute on function public.inventory_stock_position(uuid) to authenticated, service_role;

revoke all on function public.inventory_demand_summary(uuid) from public, anon;
grant execute on function public.inventory_demand_summary(uuid) to authenticated, service_role;

revoke all on function public.inventory_workspace_core(uuid) from public, anon;
grant execute on function public.inventory_workspace_core(uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
