-- 3PL on-hand split by carton. Does not change sku_pack_profiles or preferred cartons.
-- SKU totals stay on inventory_levels so existing position RPCs keep working.

create table if not exists public.inventory_level_cartons (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  sku_mapping_id uuid not null references public.sku_mappings(id) on delete cascade,
  pack_profile_id uuid references public.pack_profiles(id) on delete set null,
  level_date date not null,
  warehouse_units integer not null default 0 check (warehouse_units >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists inventory_level_cartons_assigned_uidx
  on public.inventory_level_cartons (account_id, sku_mapping_id, pack_profile_id, level_date)
  where pack_profile_id is not null;

create unique index if not exists inventory_level_cartons_unassigned_uidx
  on public.inventory_level_cartons (account_id, sku_mapping_id, level_date)
  where pack_profile_id is null;

create index if not exists inventory_level_cartons_account_sku_date_idx
  on public.inventory_level_cartons (account_id, sku_mapping_id, level_date desc);

alter table public.inventory_level_cartons enable row level security;

drop policy if exists "inventory_level_cartons_select_authenticated" on public.inventory_level_cartons;
create policy "inventory_level_cartons_select_authenticated"
on public.inventory_level_cartons
for select
to authenticated
using (true);

drop policy if exists "inventory_level_cartons_modify_admin_team" on public.inventory_level_cartons;
create policy "inventory_level_cartons_modify_admin_team"
on public.inventory_level_cartons
for all
to authenticated
using (public.current_user_role() in ('admin', 'team'))
with check (public.current_user_role() in ('admin', 'team'));

-- Additive backfill: latest positive 3PL count becomes one lot on the preferred carton
-- (or unassigned when no preferred is set). Existing links are not touched.
insert into public.inventory_level_cartons (
  account_id, sku_mapping_id, pack_profile_id, level_date, warehouse_units
)
select distinct on (l.account_id, l.sku_mapping_id)
  l.account_id,
  l.sku_mapping_id,
  m.default_pack_profile_id,
  l.level_date,
  l.warehouse_units
from public.inventory_levels l
join public.sku_mappings m on m.id = l.sku_mapping_id
where l.warehouse_units > 0
  and not exists (
    select 1
    from public.inventory_level_cartons c
    where c.account_id = l.account_id
      and c.sku_mapping_id = l.sku_mapping_id
  )
order by l.account_id, l.sku_mapping_id, l.level_date desc, l.updated_at desc;
