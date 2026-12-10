-- Manual unit-economics inputs for the Pricing page. Landing cost stays on cogs.

create table if not exists public.pricing_manual_inputs (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  sku_mapping_id uuid not null references public.sku_mappings(id) on delete cascade,
  selling_price numeric(12,4),
  fba_fee numeric(12,4),
  storage_ship numeric(12,4),
  misc_cost numeric(12,4),
  ppc_pct numeric(8,4),
  deal_pct numeric(8,4),
  channel_mode text check (channel_mode is null or channel_mode in ('fba', 'fbm')),
  temu_platform_price numeric(12,4),
  temu_shipping numeric(12,4),
  temu_ship_cost numeric(12,4),
  temu_fulfilment numeric(12,4),
  temu_deal_pct numeric(8,4),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (account_id, sku_mapping_id)
);

create index if not exists pricing_manual_inputs_account_idx
  on public.pricing_manual_inputs (account_id);

alter table public.pricing_manual_inputs enable row level security;

drop policy if exists "pricing_manual_inputs_select_authenticated" on public.pricing_manual_inputs;
create policy "pricing_manual_inputs_select_authenticated"
on public.pricing_manual_inputs
for select
to authenticated
using (true);

drop policy if exists "pricing_manual_inputs_modify_admin_team" on public.pricing_manual_inputs;
create policy "pricing_manual_inputs_modify_admin_team"
on public.pricing_manual_inputs
for all
to authenticated
using (public.current_user_role() in ('admin', 'team'))
with check (public.current_user_role() in ('admin', 'team'));

grant select, insert, update, delete on public.pricing_manual_inputs to authenticated, service_role;

notify pgrst, 'reload schema';
