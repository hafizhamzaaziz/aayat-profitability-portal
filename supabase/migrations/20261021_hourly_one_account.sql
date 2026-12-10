-- The hourly Amazon sync was doing every seller in one function and hitting
-- Vercel's execution limit, so later accounts never finished. Each run now
-- claims one account. The clock runs every 10 minutes so a full pass is
-- still about hourly.

alter table public.account_amazon_credentials
  add column if not exists hourly_attempted_at timestamptz;

select cron.unschedule(jobid) from cron.job where jobname = 'portal_amazon_hourly';
select cron.schedule(
  'portal_amazon_hourly',
  '*/10 * * * *',
  $$select ops.portal_cron_call('/api/amazon/hourly')$$
);
