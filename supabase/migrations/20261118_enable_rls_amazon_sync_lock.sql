-- Fix Supabase advisor rls_disabled_in_public.
-- amazon_sync_lock was created without RLS; access is only via security-definer
-- RPCs / service_role. With RLS on and no anon/authenticated policies, PostgREST
-- clients cannot read or write the lock row.

alter table if exists public.amazon_sync_lock enable row level security;
alter table if exists public.amazon_sync_lock force row level security;

revoke all on table public.amazon_sync_lock from public;
revoke all on table public.amazon_sync_lock from anon;
revoke all on table public.amazon_sync_lock from authenticated;
grant select, update, insert on table public.amazon_sync_lock to service_role;

-- Catch-all: enable RLS on any other public base tables that still lack it.
do $$
declare
  r record;
begin
  for r in
    select c.relname as table_name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and not c.relrowsecurity
  loop
    execute format('alter table public.%I enable row level security', r.table_name);
  end loop;
end $$;
