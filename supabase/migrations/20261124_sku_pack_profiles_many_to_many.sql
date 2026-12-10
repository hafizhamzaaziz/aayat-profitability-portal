-- One SKU can use multiple carton profiles (e.g. 10/box and 12/box).
-- One carton can still be shared by many SKUs.
-- sku_mappings.default_pack_profile_id remains the carton used for planner /
-- stock box maths; this join table holds every allowed carton for the SKU.

create table if not exists public.sku_pack_profiles (
  account_id uuid not null references public.accounts(id) on delete cascade,
  sku_mapping_id uuid not null references public.sku_mappings(id) on delete cascade,
  pack_profile_id uuid not null references public.pack_profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (sku_mapping_id, pack_profile_id)
);

create index if not exists sku_pack_profiles_account_pack_idx
  on public.sku_pack_profiles (account_id, pack_profile_id);

create index if not exists sku_pack_profiles_account_sku_idx
  on public.sku_pack_profiles (account_id, sku_mapping_id);

alter table public.sku_pack_profiles enable row level security;

drop policy if exists "sku_pack_profiles_select_authenticated" on public.sku_pack_profiles;
create policy "sku_pack_profiles_select_authenticated"
on public.sku_pack_profiles
for select
to authenticated
using (true);

drop policy if exists "sku_pack_profiles_modify_admin_team" on public.sku_pack_profiles;
create policy "sku_pack_profiles_modify_admin_team"
on public.sku_pack_profiles
for all
to authenticated
using (public.current_user_role() in ('admin', 'team'))
with check (public.current_user_role() in ('admin', 'team'));

-- Backfill from the existing single default pointer.
insert into public.sku_pack_profiles (account_id, sku_mapping_id, pack_profile_id)
select sm.account_id, sm.id, sm.default_pack_profile_id
from public.sku_mappings sm
where sm.default_pack_profile_id is not null
on conflict do nothing;
