-- Keep Finance month syncs moving even when the UI is closed.
-- Hourly + ads stay on sparse schedules; only the sync worker is frequent.
select cron.alter_job(
  (select jobid from cron.job where jobname = 'portal_amazon_sync_worker' limit 1),
  schedule := '*/2 * * * *'
);
