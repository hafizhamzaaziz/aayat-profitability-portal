-- Prevent duplicate Amazon ad-spend rows (UI poll + cron could finalize twice).
-- Keep one row per (report_id, sku) for amazon_sku source rows.
delete from public.report_ad_spend a
using public.report_ad_spend b
where a.report_id = b.report_id
  and coalesce(a.sku, '') = coalesce(b.sku, '')
  and coalesce(a.source_kind, 'amazon_sku') = 'amazon_sku'
  and coalesce(b.source_kind, 'amazon_sku') = 'amazon_sku'
  and a.id > b.id;

create unique index if not exists report_ad_spend_amazon_sku_uidx
  on public.report_ad_spend (report_id, coalesce(sku, ''))
  where coalesce(source_kind, 'amazon_sku') = 'amazon_sku';
