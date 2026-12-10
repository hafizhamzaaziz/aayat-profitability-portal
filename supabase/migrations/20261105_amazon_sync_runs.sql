-- Sellerboard-style resumable Amazon Finance sync runs (UI polls /api/amazon/sync/tick).
create table if not exists public.amazon_sync_runs (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  range_from date not null,
  range_to date not null,
  phase text not null default 'finance',
  cursor_date date not null,
  finance_days_total int not null default 0,
  finance_days_done int not null default 0,
  deferred_days_total int not null default 0,
  deferred_days_done int not null default 0,
  status text not null default 'running',
  last_error text,
  warnings jsonb not null default '[]'::jsonb,
  result jsonb,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint amazon_sync_runs_phase_chk check (phase in ('finance','deferred','finalize','done','failed')),
  constraint amazon_sync_runs_status_chk check (status in ('running','done','failed'))
);
create index if not exists amazon_sync_runs_account_idx on public.amazon_sync_runs(account_id, created_at desc);
create index if not exists amazon_sync_runs_status_idx on public.amazon_sync_runs(status) where status = 'running';
alter table public.amazon_sync_runs enable row level security;
drop policy if exists "amazon_sync_runs_select_staff" on public.amazon_sync_runs;
create policy "amazon_sync_runs_select_staff" on public.amazon_sync_runs for select using (
  exists (select 1 from public.users u where u.id = auth.uid() and u.role in ('admin','team'))
);
