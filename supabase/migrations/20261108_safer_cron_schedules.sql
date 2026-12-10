-- Prevent DB death spiral: sync worker every 10m, ads collect every 15m (was * * * * * / */2).
select cron.unschedule(jobid) from cron.job where jobname in ('portal_amazon_sync_worker', 'portal_ads_collect');

select cron.schedule(
  'portal_amazon_sync_worker',
  '*/10 * * * *',
  $$select ops.portal_cron_call('/api/amazon/sync/worker')$$
);

select cron.schedule(
  'portal_ads_collect',
  '*/15 * * * *',
  $$select ops.portal_cron_call('/api/amazon/ads/collect')$$
);
