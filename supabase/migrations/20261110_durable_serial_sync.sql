-- Single-flight Amazon sync: a lease lock (session advisory locks do not
-- survive Supabase's transaction pooler) plus a serial job queue.

create table if not exists public.amazon_sync_lock (
  id int primary key default 1,
  holder text,
  locked_until timestamptz,
  constraint amazon_sync_lock_singleton check (id = 1)
);

insert into public.amazon_sync_lock (id)
values (1)
on conflict (id) do nothing;

create or replace function public.try_amazon_sync_lock(p_holder text, p_ttl_seconds int)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.amazon_sync_lock
  set holder = p_holder,
      locked_until = now() + make_interval(secs => greatest(p_ttl_seconds, 30))
  where id = 1
    and (
      locked_until is null
      or locked_until < now()
      or holder = p_holder
    );
  return found;
end;
$$;

create or replace function public.release_amazon_sync_lock(p_holder text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.amazon_sync_lock
  set holder = null,
      locked_until = now()
  where id = 1
    and holder = p_holder;
end;
$$;

revoke all on function public.try_amazon_sync_lock(text, int) from public;
revoke all on function public.release_amazon_sync_lock(text) from public;
grant execute on function public.try_amazon_sync_lock(text, int) to service_role;
grant execute on function public.release_amazon_sync_lock(text) to service_role;

create table if not exists public.amazon_sync_queue (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  range_from date not null,
  range_to date not null,
  mode text not null default 'full',
  priority int not null default 100,
  status text not null default 'queued',
  run_id uuid references public.amazon_sync_runs(id) on delete set null,
  last_error text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint amazon_sync_queue_mode_chk check (mode in ('full', 'incremental')),
  constraint amazon_sync_queue_status_chk check (status in ('queued', 'claimed', 'done', 'failed', 'cancelled')),
  constraint amazon_sync_queue_range_chk check (range_from <= range_to)
);

create index if not exists amazon_sync_queue_status_idx
  on public.amazon_sync_queue (status, priority, created_at);

create unique index if not exists amazon_sync_queue_open_uidx
  on public.amazon_sync_queue (account_id, range_from, range_to, mode)
  where status = 'queued';

alter table public.amazon_sync_queue enable row level security;

drop policy if exists "amazon_sync_queue_select_staff" on public.amazon_sync_queue;
create policy "amazon_sync_queue_select_staff" on public.amazon_sync_queue
  for select using (
    exists (select 1 from public.users u where u.id = auth.uid() and u.role in ('admin', 'team'))
  );

-- Drop in-flight runs from the old parallel worker so they cannot resume in a stampede.
update public.amazon_sync_runs
set status = 'failed',
    phase = 'failed',
    last_error = 'Cancelled during durable-sync cutover. Use Sync or Sync all — accounts now run one at a time.',
    updated_at = now()
where status = 'running';

-- Sync worker every 5 minutes. Hourly and ads stay sparse.
do $$
declare
  jid bigint;
begin
  select jobid into jid from cron.job where jobname = 'portal_amazon_sync_worker' limit 1;
  if jid is not null then
    perform cron.alter_job(jid, schedule := '*/5 * * * *');
  end if;
end $$;
