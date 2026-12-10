-- Disk IO budget was still draining after auto Finance sync was turned off in
-- app code, because pg_cron kept hitting the portal every 1–2 minutes:
--   portal_amazon_sync_worker  (* * * * * or */5)
--   portal_ads_collect         (*/2 * * * *)
-- Those routes always touch Postgres (lock / queue / ads_report_jobs) even when
-- there is nothing to do. Unschedule them until Disk IO recovers; Settings Sync
-- and manual Ads sync can kick the worker/collect routes on demand.

select cron.unschedule(jobid)
from cron.job
where jobname in ('portal_amazon_hourly', 'portal_amazon_sync_worker', 'portal_ads_collect');

-- Cancel any leftover auto queue work so a future worker start is quiet.
update public.amazon_sync_queue
set
  status = 'cancelled',
  last_error = 'Paused to reduce Disk IO. Use Sync in Settings when needed.',
  updated_at = now()
where status in ('queued', 'claimed');

update public.amazon_sync_runs
set
  status = 'failed',
  phase = 'failed',
  last_error = 'Paused to reduce Disk IO.',
  updated_at = now()
where status = 'running';
