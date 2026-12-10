-- Replace USING(true)/WITH CHECK(true) ALL policy that Security Advisor flags.
-- Match reports / amazon_listings: authenticated can SELECT; only admin/team can write.
-- service_role (sync workers) bypasses RLS.

drop policy if exists "amazon_dashboard_snapshots_all" on public.amazon_dashboard_snapshots;

drop policy if exists "amazon_dashboard_snapshots_select_authenticated" on public.amazon_dashboard_snapshots;
create policy "amazon_dashboard_snapshots_select_authenticated"
on public.amazon_dashboard_snapshots
for select
to authenticated
using (true);

drop policy if exists "amazon_dashboard_snapshots_modify_admin_team" on public.amazon_dashboard_snapshots;
create policy "amazon_dashboard_snapshots_modify_admin_team"
on public.amazon_dashboard_snapshots
for all
to authenticated
using (current_user_role() = any (array['admin'::user_role, 'team'::user_role]))
with check (current_user_role() = any (array['admin'::user_role, 'team'::user_role]));
