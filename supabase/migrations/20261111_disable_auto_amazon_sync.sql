-- Manual Finance / Ads sync only.
-- Remove the hourly auto-enqueue that rotated every account through a 3-day Finance pull.
-- Keep portal_amazon_sync_worker (runs Settings Sync / Sync-all queues),
-- portal_ads_collect (finishes Ads jobs that were started manually),
-- and portal_keepalive (OAuth token refresh).

select cron.unschedule(jobid)
from cron.job
where jobname = 'portal_amazon_hourly';

-- Drop any auto-queued incremental jobs the hourly cron already left waiting.
update public.amazon_sync_queue
set
  status = 'cancelled',
  last_error = 'Automatic Finance sync is off. Use Sync in Settings.',
  updated_at = now()
where status in ('queued', 'claimed')
  and mode = 'incremental'
  and created_by is null;
