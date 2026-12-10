-- Permanent: no Amazon Finance / Ads / listings auto-sync via pg_cron.
-- Manual Settings → Sync still works (worker is kicked on demand and self-chains).
-- Keepalive (weekly SP-API ping) is NOT a data sync; leave it unless ops remove it.

select cron.unschedule(jobid)
from cron.job
where jobname in (
  'portal_amazon_hourly',
  'portal_amazon_sync_worker',
  'portal_ads_collect'
);

-- Kill any leftover automatic queue / stuck runs so nothing resumes on the next kick.
update public.amazon_sync_queue
set
  status = 'cancelled',
  last_error = 'Automatic Amazon sync is disabled. Use Sync in Settings when needed.',
  updated_at = now()
where status in ('queued', 'claimed');

update public.amazon_sync_runs
set
  status = 'failed',
  phase = 'failed',
  last_error = 'Automatic Amazon sync is disabled.',
  updated_at = now()
where status = 'running';

update public.ads_report_jobs
set
  status = 'failed',
  error = coalesce(error, 'Automatic Ads collect cron is disabled. Start Ads Sync from Settings.'),
  updated_at = now()
where status in ('requested', 'processing');
