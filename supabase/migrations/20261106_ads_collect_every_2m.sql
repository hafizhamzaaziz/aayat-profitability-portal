-- Ads reports often take 1–10 minutes. Hourly collect left Settings looking stuck
-- after the user left the page. Poll every 2 minutes instead.
select cron.unschedule(jobid) from cron.job where jobname = 'portal_ads_collect';
select cron.schedule(
  'portal_ads_collect',
  '*/2 * * * *',
  $$select ops.portal_cron_call('/api/amazon/ads/collect')$$
);
