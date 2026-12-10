-- Backfill ads metadata for reports that already applied an ads upload in
-- their breakdown and per-SKU rows, but have no report_ad_meta row.
--
-- This is the state left when a same-period overwrite deleted report_ad_meta
-- and did not finish writing the replacement. The original ads file is not
-- stored, so per-SKU spend is reconstructed from the allocation already
-- saved on report_sku_breakdowns (advertising_alloc is negative). Blank-SKU
-- spend is stored as 0 because that amount is already folded into the SKU
-- rows; putting it back on the meta row would make the next Recompute
-- distribute it a second time.
--
-- Idempotent: reports that already have report_ad_meta are skipped.
-- Review the preview select, then run the insert block. Do not apply this
-- to production until that preview has been checked.

-- Preview. Expect one row per affected report, with sku_alloc close to the
-- ads total already stored on the breakdown.
select
  r.id,
  r.platform,
  r.period_start,
  r.breakdown->'adsOverride'->>'sourceFilename' as source_filename,
  (r.breakdown->'adsOverride'->>'adReportTotal')::numeric as ads_total,
  coalesce((
    select round(sum(-s.advertising_alloc), 2)
    from public.report_sku_breakdowns s
    where s.report_id = r.id
      and s.advertising_alloc <> 0
  ), 0) as sku_alloc
from public.reports r
where r.platform = 'amazon'
  and jsonb_typeof(r.breakdown->'adsOverride'->'adReportTotal') = 'number'
  and not exists (
    select 1 from public.report_ad_meta m where m.report_id = r.id
  )
order by r.period_start, r.id;

-- Apply. The temp table freezes the target set so spend rows are only
-- written for reports that were missing meta when this script started.
begin;

create temp table backfill_ad_reports on commit drop as
select r.id
from public.reports r
where r.platform = 'amazon'
  and jsonb_typeof(r.breakdown->'adsOverride'->'adReportTotal') = 'number'
  and not exists (
    select 1 from public.report_ad_meta m where m.report_id = r.id
  )
  and not exists (
    select 1 from public.report_ad_spend s where s.report_id = r.id
  );

insert into public.report_ad_meta (
  report_id,
  account_id,
  source_filename,
  total_spend_exvat,
  blank_sku_spend,
  matched_sku_count,
  unmatched_sku_count
)
select
  r.id,
  r.account_id,
  r.breakdown->'adsOverride'->>'sourceFilename',
  round((r.breakdown->'adsOverride'->>'adReportTotal')::numeric, 2),
  0,
  coalesce((
    select count(*)
    from public.report_sku_breakdowns s
    where s.report_id = r.id
      and s.advertising_alloc <> 0
  ), 0)::integer,
  0
from public.reports r
where r.id in (select id from backfill_ad_reports);

insert into public.report_ad_spend (
  report_id,
  account_id,
  sku,
  spend_exvat,
  matched,
  source_kind
)
select
  s.report_id,
  s.account_id,
  s.sku,
  round(-s.advertising_alloc, 2),
  true,
  'amazon_sku'
from public.report_sku_breakdowns s
where s.report_id in (select id from backfill_ad_reports)
  and s.advertising_alloc <> 0;

commit;
