import type { SupabaseClient } from "@supabase/supabase-js";

/** Active account IDs. Missing `is_active` (pre-migration clients) treated as active. */
export async function listActiveAccountIds(
  supabase: SupabaseClient,
  accountIds?: string[]
): Promise<Set<string>> {
  let query = supabase.from("accounts").select("id, is_active");
  if (accountIds && accountIds.length > 0) {
    query = query.in("id", accountIds);
  }
  const { data, error } = await query;
  if (error) throw error;
  const active = new Set<string>();
  for (const row of data || []) {
    if (row.is_active === false) continue;
    active.add(String(row.id));
  }
  return active;
}

export async function assertAccountActive(supabase: SupabaseClient, accountId: string): Promise<void> {
  const { data, error } = await supabase.from("accounts").select("id, is_active, name").eq("id", accountId).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Account not found.");
  if (data.is_active === false) {
    throw new Error(`"${data.name || "Account"}" is inactive. Activate it in Settings before syncing.`);
  }
}
