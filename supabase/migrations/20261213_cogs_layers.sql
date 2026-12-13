-- FIFO cost layers. A receipt prices only the units received.
-- Older stock keeps the layer it already sits in.

create table if not exists public.cogs_layers (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  sku text not null,
  sku_mapping_id uuid references public.sku_mappings(id) on delete set null,
  received_on date not null,
  unit_cost numeric(12,4) not null,
  qty_received integer not null check (qty_received >= 0),
  qty_remaining integer not null check (qty_remaining >= 0),
  source text not null check (source in ('opening', 'purchase_order', 'adjustment')),
  source_id uuid,
  created_at timestamptz not null default now()
);

create index if not exists cogs_layers_account_sku_idx
  on public.cogs_layers (account_id, sku, received_on);

create unique index if not exists cogs_layers_po_sku_uidx
  on public.cogs_layers (account_id, source_id, sku)
  where source = 'purchase_order' and source_id is not null;

alter table public.cogs_layers enable row level security;

drop policy if exists "cogs_layers_select_authenticated" on public.cogs_layers;
create policy "cogs_layers_select_authenticated"
on public.cogs_layers
for select
to authenticated
using (true);

drop policy if exists "cogs_layers_modify_admin_team" on public.cogs_layers;
create policy "cogs_layers_modify_admin_team"
on public.cogs_layers
for all
to authenticated
using (public.current_user_role() in ('admin', 'team'))
with check (public.current_user_role() in ('admin', 'team'));

grant select, insert, update, delete on public.cogs_layers to authenticated, service_role;
