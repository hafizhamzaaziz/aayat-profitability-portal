import type { SupabaseClient } from "@supabase/supabase-js";
import { createNotification } from "@/lib/notifications/server";
import type { AmazonSyncRunRow } from "./sync-run";

function asWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((w) => String(w)).filter(Boolean);
}

/**
 * Prefer Finalized lines for months inside the sync range.
 * Neighbor months can be rebuilt (grace / purchase-date re-bucket) — using the
 * last Finalized warning alone misreports profit for the month the user asked for.
 */
function summarizeFinalizedForRange(warnings: string[], rangeFrom: string, rangeTo: string): string | null {
  const parsed = warnings
    .map((w) => {
      const m = String(w).match(/^Finalized (\d{4}-\d{2}):\s*(.+)$/i);
      return m ? { month: m[1], detail: m[2].trim(), raw: String(w) } : null;
    })
    .filter(Boolean) as Array<{ month: string; detail: string; raw: string }>;
  if (parsed.length === 0) return null;

  const fromMonth = String(rangeFrom || "").slice(0, 7);
  const toMonth = String(rangeTo || "").slice(0, 7);
  const inRange = parsed.filter((p) => p.month >= fromMonth && p.month <= toMonth);
  const chosen = inRange.length > 0 ? inRange : parsed;
  if (chosen.length === 1) return chosen[0].raw;
  return chosen.map((p) => `Finalized ${p.month}: ${p.detail}`).join(" · ");
}

/** Notify the user who started the run when it finishes (success or hard failure). */
export async function notifyAmazonSyncRunFinished(input: {
  supabase: SupabaseClient;
  run: AmazonSyncRunRow & { created_by?: string | null };
}): Promise<void> {
  const { supabase, run } = input;
  const userId = run.created_by ? String(run.created_by) : "";
  if (!userId) return;
  if (run.status !== "done" && run.status !== "failed") return;
  // Don't ping the user when a newer Sync superseded this run.
  if (run.status === "failed" && String(run.last_error || "").includes("Superseded")) return;

  const { data: account } = await supabase.from("accounts").select("name").eq("id", run.account_id).maybeSingle();
  const accountName = account?.name || "Account";
  const range = `${run.range_from} → ${run.range_to}`;
  const link = `/settings?accountId=${run.account_id}`;
  const warnings = asWarnings(run.warnings);
  const finalized = summarizeFinalizedForRange(warnings, run.range_from, run.range_to);

  if (run.status === "done") {
    await createNotification(supabase, {
      userId,
      accountId: run.account_id,
      title: `Amazon sync complete — ${accountName}`,
      body: finalized
        ? `${range}. ${finalized}`
        : `${range}. Finance re-pulled and P&L rebuilt. Open Reports to review the sp_api month.`,
      level: "success",
      link,
      eventKey: `amazon-sync-done:${run.id}`,
    });
    return;
  }

  await createNotification(supabase, {
    userId,
    accountId: run.account_id,
    title: `Amazon sync failed — ${accountName}`,
    body: `${range}. ${run.last_error || "Unknown error."}`,
    level: "error",
    link,
    eventKey: `amazon-sync-failed:${run.id}`,
  });
}
