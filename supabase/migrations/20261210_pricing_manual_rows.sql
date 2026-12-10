-- Upcoming products that are not on COGS yet. Mapped rows keep sku_mapping_id.

alter table public.pricing_manual_inputs alter column sku_mapping_id drop not null;

alter table public.pricing_manual_inputs add column if not exists product_name text;
alter table public.pricing_manual_inputs add column if not exists manual_sku text;
alter table public.pricing_manual_inputs add column if not exists sheet text;
alter table public.pricing_manual_inputs add column if not exists landing_cost numeric(12,4);

alter table public.pricing_manual_inputs drop constraint if exists pricing_manual_inputs_sheet_check;
alter table public.pricing_manual_inputs
  add constraint pricing_manual_inputs_sheet_check
  check (sheet is null or sheet in ('amazon_fba', 'amazon_fbm', 'temu'));

notify pgrst, 'reload schema';
