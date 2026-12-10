import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireStaffAccountAccess } from "@/lib/auth/require-account";
import { startAmazonSyncRun } from "@/lib/amazon/ingest/sync-run";
import { enqueueAmazonSync } from "@/lib/amazon/ingest/sync-queue";
import { kickAmazonSyncWorker } from "@/lib/amazon/ingest/kick-sync-worker";
import { assertAccountActive } from "@/lib/accounts/active";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/amazon/sync/start
 *   { accountId, from, to }
 *
 * If another account is already syncing, this request is queued.
 * Otherwise a run starts immediately. The single-flight worker advances it.
 * The browser only polls progress — it does not tick.
 */
export async function POST(request: NextRequest) {
  const userClient = createClient();
  const {
    data: { user },
  } = await userClient.auth.getUser();
  if (!user) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  let body: { accountId?: string; from?: string; to?: string; forceRefresh?: boolean };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const accountId = String(body.accountId || "").trim();
  const from = String(body.from || "").trim();
  const to = String(body.to || "").trim();
  if (!accountId) return Response.json({ ok: false, error: "Missing accountId" }, { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return Response.json({ ok: false, error: "from/to must be YYYY-MM-DD" }, { status: 400 });
  }
  if (from > to) return Response.json({ ok: false, error: "from must be on or before to" }, { status: 400 });

  const access = await requireStaffAccountAccess(userClient, user.id, accountId);
  if (!access.account) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });

  try {
    const admin = createAdminClient();
    await assertAccountActive(admin, accountId);
    const { count } = await admin
      .from("amazon_sync_runs")
      .select("id", { count: "exact", head: true })
      .eq("status", "running");

    if ((count || 0) > 0) {
      const queued = await enqueueAmazonSync({
        supabase: admin,
        accountId,
        from,
        to,
        mode: "full",
        priority: 10,
        createdBy: user.id,
      });
      kickAmazonSyncWorker();
      return Response.json({ ok: true, queued: true, queueId: queued.id, background: true });
    }

    const run = await startAmazonSyncRun({
      supabase: admin,
      accountId,
      from,
      to,
      createdBy: user.id,
      forceRefresh: body.forceRefresh !== false,
    });
    kickAmazonSyncWorker();
    return Response.json({ ok: true, queued: false, run, background: true });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 502 }
    );
  }
}
