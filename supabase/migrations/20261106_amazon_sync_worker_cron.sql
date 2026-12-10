-- Background Amazon Finance sync worker: advance amazon_sync_runs every minute.
-- Settings Sync only queues a run; this cron (and a fire-and-forget kick) finish it.
select cron.unschedule(jobid) from cron.job where jobname = 'portal_amazon_sync_worker';
select cron.schedule(
  'portal_amazon_sync_worker',
  '* * * * *',
  $$select ops.portal_cron_call('/api/amazon/sync/worker')$$
);
