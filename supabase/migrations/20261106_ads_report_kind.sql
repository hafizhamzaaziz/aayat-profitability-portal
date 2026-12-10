-- Track whether an ads_report_jobs row is Sponsored Products, Brands, or Display.
alter table public.ads_report_jobs
  add column if not exists report_kind text not null default 'sp';
comment on column public.ads_report_jobs.report_kind is 'Ads product report family: sp | sb | sd';
