-- Temu and TikTok SKUs uploaded by hand, then ticked onto one Amazon SKU.
-- Several channel SKUs may point at the same Amazon mapping. Each channel SKU
-- belongs to at most one Amazon SKU. A null sku_mapping_id means "uploaded, not linked yet".

create table if not exists public.channel_sku_links (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  platform text not null check (platform in ('temu', 'tiktok')),
  external_sku text not null,
  sku_mapping_id uuid references public.sku_mappings(id) on delete set null,
  temu_goods_id text,
  label text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists channel_sku_links_account_platform_sku_uidx
  on public.channel_sku_links (account_id, platform, external_sku);
create index if not exists channel_sku_links_mapping_idx
  on public.channel_sku_links (sku_mapping_id) where sku_mapping_id is not null;

alter table public.channel_sku_links enable row level security;
drop policy if exists channel_sku_links_select_authenticated on public.channel_sku_links;
create policy channel_sku_links_select_authenticated on public.channel_sku_links
  for select to authenticated using (true);
drop policy if exists channel_sku_links_modify_admin_team on public.channel_sku_links;
create policy channel_sku_links_modify_admin_team on public.channel_sku_links
  for all to authenticated
  using (public.current_user_role() in ('admin', 'team'))
  with check (public.current_user_role() in ('admin', 'team'));

-- Bring across links that already live on sku_mappings (one Temu / one TikTok per row).
insert into public.channel_sku_links (account_id, platform, external_sku, sku_mapping_id, temu_goods_id)
select m.account_id,
       'temu',
       upper(trim(m.temu_sku_id)),
       m.id,
       nullif(upper(trim(c.temu_goods_id)), '')
from public.sku_mappings m
left join public.sku_catalog c on c.id = m.sku_catalog_id
where m.temu_sku_id is not null and trim(m.temu_sku_id) <> ''
on conflict (account_id, platform, external_sku) do nothing;

insert into public.channel_sku_links (account_id, platform, external_sku, sku_mapping_id)
select m.account_id, 'tiktok', upper(trim(m.tiktok_seller_sku)), m.id
from public.sku_mappings m
where m.tiktok_seller_sku is not null and trim(m.tiktok_seller_sku) <> ''
on conflict (account_id, platform, external_sku) do nothing;
