import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireStaffAccountAccess } from "@/lib/auth/require-account";
import { tickAmazonSyncRun } from "@/lib/amazon/ingest/sync-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Each tick is a tiny Finance / Deferred / Finalize slice — keep well under Hobby limits.
export const maxDuration = 60;

/**
 * POST /api/amazon/sync/tick
 *   { runId }
 *
 * Advances one slice of a resumable Amazon sync run. Safe to call repeatedly;
 * transient failures leave status=running so the UI can retry.
 */
export async function POST(request: NextRequest) {
  const userClient = createClient();
  const {
    data: { user },
  } = await userClient.auth.getUser();
  if (!user) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  let body: { runId?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const runId = String(body.runId || "").trim();
  if (!runId) return Response.json({ ok: false, error: "Missing runId" }, { status: 400 });

  const admin = createAdminClient();
  const { data: runRow, error: runError } = await admin
    .from("amazon_sync_runs")
    .select("id, account_id")
    .eq("id", runId)
    .maybeSingle();
  if (runError || !runRow) {
    return Response.json({ ok: false, error: runError?.message || "Sync run not found" }, { status: 404 });
  }

  const access = await requireStaffAccountAccess(userClient, user.id, String(runRow.account_id));
  if (!access.account) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });

  const { data: account, error: acctError } = await admin
    .from("accounts")
    .select("id, vat_rate, cogs_vat_reclaim_pct")
    .eq("id", runRow.account_id)
    .single();
  if (acctError || !account) {
    return Response.json({ ok: false, error: "Account not found" }, { status: 404 });
  }

  try {
    const result = await tickAmazonSyncRun({
      supabase: admin,
      runId,
      vatRatePct: Number(account.vat_rate ?? 20),
      cogsVatReclaimPct: Number(account.cogs_vat_reclaim_pct ?? 100),
    });
    return Response.json(result, { status: result.ok || !result.done ? 200 : 502 });
  } catch (err) {
    return Response.json(
      { ok: false, done: false, error: err instanceof Error ? err.message : String(err) },
      { status: 502 }
    );
  }
}
