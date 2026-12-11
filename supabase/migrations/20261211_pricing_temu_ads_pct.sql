-- Temu ads percent, stored apart from Amazon ppc_pct so the two sheets do not overwrite each other.

alter table public.pricing_manual_inputs
  add column if not exists temu_ads_pct numeric(8,4);

notify pgrst, 'reload schema';
