-- Per-SKU shipping (FBM) and handling (FBA+FBM). Always ex-VAT / non-VAT.
alter table public.cogs
  add column if not exists shipping_cost numeric(12,2) not null default 0,
  add column if not exists handling_cost numeric(12,2) not null default 0;

alter table public.cogs_history
  add column if not exists shipping_cost numeric(12,2) not null default 0,
  add column if not exists handling_cost numeric(12,2) not null default 0;

alter table public.report_sku_breakdowns
  add column if not exists shipping_cost numeric(14,2) not null default 0,
  add column if not exists handling_cost numeric(14,2) not null default 0;
