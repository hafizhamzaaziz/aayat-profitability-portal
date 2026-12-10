import type { SupabaseClient } from "@supabase/supabase-js";

export type SyncQueueMode = "full" | "incremental";

export async function enqueueAmazonSync(input: {
  supabase: SupabaseClient;
  accountId: string;
  from: string;
  to: string;
  mode?: SyncQueueMode;
  priority?: number;
  createdBy?: string | null;
}): Promise<{ id: string; alreadyQueued: boolean }> {
  const mode = input.mode || "full";
  const priority = input.priority ?? (mode === "full" ? 10 : 80);
  const { data: existing } = await input.supabase
    .from("amazon_sync_queue")
    .select("id")
    .eq("account_id", input.accountId)
    .eq("range_from", input.from)
    .eq("range_to", input.to)
    .eq("mode", mode)
    .eq("status", "queued")
    .maybeSingle();
  if (existing?.id) return { id: String(existing.id), alreadyQueued: true };

  const { data, error } = await input.supabase
    .from("amazon_sync_queue")
    .insert({
      account_id: input.accountId,
      range_from: input.from,
      range_to: input.to,
      mode,
      priority,
      status: "queued",
      created_by: input.createdBy || null,
    })
    .select("id")
    .single();
  if (error || !data?.id) {
    // Unique index race: another enqueue won.
    if (/duplicate|unique/i.test(error?.message || "")) {
      const { data: again } = await input.supabase
        .from("amazon_sync_queue")
        .select("id")
        .eq("account_id", input.accountId)
        .eq("range_from", input.from)
        .eq("range_to", input.to)
        .eq("mode", mode)
        .eq("status", "queued")
        .maybeSingle();
      if (again?.id) return { id: String(again.id), alreadyQueued: true };
    }
    throw new Error(error?.message || "Could not queue Amazon sync.");
  }
  return { id: String(data.id), alreadyQueued: false };
}
