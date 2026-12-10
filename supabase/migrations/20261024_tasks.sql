-- Tasks for the selected seller account. One assignee, a deadline, a status,
-- and a notes thread. Clients only see tasks assigned to them.

create or replace function public.user_can_manage_account(p_account_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.current_user_role() = 'admin'
    or (
      public.current_user_role() = 'team'
      and (
        exists (
          select 1 from public.accounts a
          where a.id = p_account_id and a.assigned_team_id = auth.uid()
        )
        or exists (
          select 1 from public.account_team_members m
          where m.account_id = p_account_id and m.team_id = auth.uid()
        )
      )
    );
$$;

revoke all on function public.user_can_manage_account(uuid) from public, anon;
grant execute on function public.user_can_manage_account(uuid) to authenticated, service_role;

create table if not exists public.tasks (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  title text not null,
  status text not null default 'todo' check (status in ('todo', 'in_progress', 'done')),
  deadline date not null,
  assignee_id uuid not null references public.users(id) on delete restrict,
  created_by uuid not null references public.users(id) on delete restrict,
  due_reminded_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists tasks_account_deadline_idx on public.tasks(account_id, deadline);
create index if not exists tasks_assignee_idx on public.tasks(assignee_id);

create table if not exists public.task_notes (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.tasks(id) on delete cascade,
  author_id uuid not null references public.users(id) on delete restrict,
  body text not null,
  created_at timestamptz not null default now()
);

create index if not exists task_notes_task_created_idx on public.task_notes(task_id, created_at);

create or replace function public.tasks_validate_assignee()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (
    select 1
    from public.users u
    where u.id = new.assignee_id
      and (
        u.role in ('admin', 'team')
        or (
          u.role = 'client'
          and (
            exists (
              select 1 from public.accounts a
              where a.id = new.account_id and a.assigned_client_id = u.id
            )
            or exists (
              select 1 from public.account_client_members m
              where m.account_id = new.account_id and m.client_id = u.id
            )
          )
        )
      )
  ) then
    raise exception 'That person cannot be assigned on this account.';
  end if;
  return new;
end;
$$;

drop trigger if exists tasks_validate_assignee on public.tasks;
create trigger tasks_validate_assignee
  before insert or update on public.tasks
  for each row execute function public.tasks_validate_assignee();

create or replace function public.tasks_guard_update()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.deadline is distinct from old.deadline then
    new.due_reminded_on := null;
  end if;
  if auth.uid() is null or public.current_user_role() in ('admin', 'team') then
    return new;
  end if;
  if old.assignee_id is distinct from auth.uid() then
    raise exception 'You can only update a task assigned to you.';
  end if;
  if new.account_id is distinct from old.account_id
     or new.title is distinct from old.title
     or new.deadline is distinct from old.deadline
     or new.assignee_id is distinct from old.assignee_id
     or new.created_by is distinct from old.created_by
     or new.due_reminded_on is distinct from old.due_reminded_on
     or new.created_at is distinct from old.created_at
     or new.status not in ('todo', 'in_progress', 'done') then
    raise exception 'You can only change the status.';
  end if;
  return new;
end;
$$;

drop trigger if exists tasks_guard_update on public.tasks;
create trigger tasks_guard_update
  before update on public.tasks
  for each row execute function public.tasks_guard_update();

alter table public.tasks enable row level security;
alter table public.task_notes enable row level security;

drop policy if exists tasks_select on public.tasks;
create policy tasks_select on public.tasks
  for select to authenticated
  using (public.user_can_manage_account(account_id) or assignee_id = auth.uid());

drop policy if exists tasks_insert on public.tasks;
create policy tasks_insert on public.tasks
  for insert to authenticated
  with check (public.user_can_manage_account(account_id) and created_by = auth.uid());

drop policy if exists tasks_update on public.tasks;
create policy tasks_update on public.tasks
  for update to authenticated
  using (public.user_can_manage_account(account_id) or assignee_id = auth.uid())
  with check (public.user_can_manage_account(account_id) or assignee_id = auth.uid());

drop policy if exists task_notes_select on public.task_notes;
create policy task_notes_select on public.task_notes
  for select to authenticated
  using (
    exists (
      select 1 from public.tasks t
      where t.id = task_id
        and (public.user_can_manage_account(t.account_id) or t.assignee_id = auth.uid())
    )
  );

drop policy if exists task_notes_insert on public.task_notes;
create policy task_notes_insert on public.task_notes
  for insert to authenticated
  with check (
    author_id = auth.uid()
    and exists (
      select 1 from public.tasks t
      where t.id = task_id
        and (public.user_can_manage_account(t.account_id) or t.assignee_id = auth.uid())
    )
  );

select cron.unschedule(jobid) from cron.job where jobname = 'portal_task_due';
select cron.schedule('portal_task_due', '0 7 * * *', $$select ops.portal_cron_call('/api/tasks/due')$$);
