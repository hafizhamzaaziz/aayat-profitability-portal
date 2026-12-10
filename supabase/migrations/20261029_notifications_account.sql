alter table public.notifications
  add column if not exists account_id uuid references public.accounts(id) on delete cascade;

create index if not exists notifications_user_account_created_idx
  on public.notifications(user_id, account_id, created_at desc);

update public.notifications n
set account_id = sub.account_id
from (
  select id, substring(link from 'accountId=([0-9a-fA-F-]{36})')::uuid as account_id
  from public.notifications
  where account_id is null
    and link ~ 'accountId=[0-9a-fA-F-]{36}'
) sub
where n.id = sub.id
  and exists (select 1 from public.accounts a where a.id = sub.account_id);
