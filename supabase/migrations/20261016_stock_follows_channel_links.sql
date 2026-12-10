-- A Temu or TikTok daily sale stored on its own product row should reduce the
-- Amazon SKU's 3PL stock once that channel SKU is ticked on the Amazon row.
-- Sales on or before the stock-count date stay inside the count.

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
  attributed as (
    select
      case
        when link.sku_mapping_id is not null and link.sku_mapping_id <> d.sku_mapping_id then link.sku_mapping_id
        else d.sku_mapping_id
      end as sku_mapping_id,
      d.platform,
      d.channel,
      d.sold_units,
      d.returns_units,
      d.sale_date
    from public.inventory_daily_sales d
    join public.sku_mappings sm on sm.id = d.sku_mapping_id
    left join public.channel_sku_links link
      on link.account_id = d.account_id
     and link.platform = d.platform
     and link.sku_mapping_id is not null
     and upper(link.external_sku) = upper(
       case
         when d.platform = 'temu' then sm.temu_sku_id
         when d.platform = 'tiktok' then sm.tiktok_seller_sku
         else null
       end
     )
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

revoke all on function public.inventory_stock_position(uuid) from public, anon;
grant execute on function public.inventory_stock_position(uuid) to authenticated, service_role;
