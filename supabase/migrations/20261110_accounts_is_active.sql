-- Soft on/off for portal accounts. Inactive accounts stay in Settings
-- but are hidden from the account switcher and skipped by sync jobs.
alter table public.accounts
  add column if not exists is_active boolean not null default true;

create index if not exists accounts_is_active_idx
  on public.accounts (is_active)
  where is_active = true;
