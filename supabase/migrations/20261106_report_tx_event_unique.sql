-- Safe Finance slice upserts: never delete-then-insert across separate statements
-- (a timeout after delete was wiping Rexo October Order rows permanently).
delete from public.report_transactions a
using public.report_transactions b
where a.report_id = b.report_id
  and a.amazon_event_id is not null
  and a.amazon_event_id = b.amazon_event_id
  and a.id > b.id;

create unique index if not exists report_transactions_report_event_uidx
  on public.report_transactions (report_id, amazon_event_id)
  where amazon_event_id is not null;
