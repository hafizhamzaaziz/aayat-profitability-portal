-- Temu base price is entered. Platform price is derived from it.
-- Existing rows that only have a platform price are converted once.

alter table public.pricing_manual_inputs
  add column if not exists temu_base_price numeric(12,4);

update public.pricing_manual_inputs
set temu_base_price = ((temu_platform_price * 0.85) - 2) / 1.2
where temu_base_price is null
  and temu_platform_price is not null;
