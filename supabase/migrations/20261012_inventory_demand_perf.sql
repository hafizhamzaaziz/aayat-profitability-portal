-- The demand query matched every sales row against every SKU with a string
-- comparison, which timed out once an account had a full catalog. Match Amazon
-- and Temu on their own keys instead.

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

create or replace function public.inventory_daily_units(p_account_id uuid, p_days integer default 90)
returns table (sku_mapping_id uuid, sale_date date, channel text, units numeric)
language sql
stable
security definer
set search_path = public
as $$
  with amazon_keys as (
    select sm.id,
      upper(trim(replace(sm.amazon_sku, chr(160), ' '))) as sku_key
    from public.sku_mappings sm
    where sm.account_id = p_account_id
      and nullif(trim(sm.amazon_sku), '') is not null
  ),
  temu_keys as (
    select sm.id,
      upper(trim(replace(sm.temu_sku_id, chr(160), ' '))) as sku_key
    from public.sku_mappings sm
    where sm.account_id = p_account_id
      and nullif(trim(sm.temu_sku_id), '') is not null
  )
  select k.id,
    f.sale_date,
    coalesce(f.channel, 'fbm'),
    sum(f.qty)
  from public.inventory_sales_facts_cache f
  join amazon_keys k
    on k.sku_key = upper(trim(replace(coalesce(f.sku, ''), chr(160), ' ')))
  where f.account_id = p_account_id
    and lower(f.platform) like 'amazon%'
    and f.qty > 0
    and f.sale_date >= current_date - greatest(1, p_days)
  group by k.id, f.sale_date, 3
  union all
  select k.id,
    f.sale_date,
    'temu',
    sum(f.qty)
  from public.inventory_sales_facts_cache f
  join temu_keys k
    on k.sku_key = upper(trim(replace(coalesce(f.sku, ''), chr(160), ' ')))
  where f.account_id = p_account_id
    and lower(f.platform) like 'temu%'
    and f.qty > 0
    and f.sale_date >= current_date - greatest(1, p_days)
  group by k.id, f.sale_date
  union all
  select d.sku_mapping_id, d.sale_date, 'tiktok', sum(d.sold_units)
  from public.inventory_daily_sales d
  where d.account_id = p_account_id
    and d.platform = 'tiktok'
    and d.sold_units > 0
    and d.sale_date >= current_date - greatest(1, p_days)
  group by d.sku_mapping_id, d.sale_date;
$$;
