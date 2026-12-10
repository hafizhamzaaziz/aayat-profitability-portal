import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createNotification } from "@/lib/notifications/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/amazon/sync/stop-all
 *
 * Cancels queued Finance jobs, fails in-flight Finance runs, and fails
 * outstanding Ads report jobs that have not been ingested yet.
 */
export async function POST() {
  const userClient = createClient();
  const {
    data: { user },
  } = await userClient.auth.getUser();
  if (!user) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await userClient.from("users").select("role").eq("id", user.id).maybeSingle();
  if (!profile || !["admin", "team"].includes(String(profile.role))) {
    return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }

  const admin = createAdminClient();
  const stoppedAt = new Date().toISOString();
  const stopMessage = "Stopped by admin from Settings.";

  const { data: cancelledQueue, error: queueErr } = await admin
    .from("amazon_sync_queue")
    .update({ status: "cancelled", last_error: stopMessage, updated_at: stoppedAt })
    .in("status", ["queued", "claimed"])
    .select("id");
  if (queueErr) return Response.json({ ok: false, error: queueErr.message }, { status: 502 });

  const { data: stoppedRuns, error: runsErr } = await admin
    .from("amazon_sync_runs")
    .update({
      status: "failed",
      phase: "failed",
      last_error: stopMessage,
      updated_at: stoppedAt,
    })
    .eq("status", "running")
    .select("id");
  if (runsErr) return Response.json({ ok: false, error: runsErr.message }, { status: 502 });

  // Ads: kill anything not yet ingested (requested / downloaded / mid-finalize).
  const { data: stoppedAds, error: adsErr } = await admin
    .from("ads_report_jobs")
    .update({ status: "failed", error: stopMessage, updated_at: stoppedAt })
    .in("status", ["requested", "completed", "finalizing"])
    .select("id");
  if (adsErr) return Response.json({ ok: false, error: adsErr.message }, { status: 502 });

  // Drop any leftover lock so the next sync can start cleanly.
  try {
    await admin.from("amazon_sync_lock").update({ holder: null, locked_until: stoppedAt }).eq("id", 1);
  } catch {
    // non-fatal
  }

  const queueCount = cancelledQueue?.length || 0;
  const runCount = stoppedRuns?.length || 0;
  const adsCount = stoppedAds?.length || 0;

  try {
    await createNotification(admin, {
      userId: user.id,
      title: "All Amazon syncs stopped",
      body: `Cancelled ${queueCount} Finance queue job(s), stopped ${runCount} running Finance sync(s), and failed ${adsCount} pending Ads report(s).`,
      level: "warning",
      link: "/settings",
      eventKey: `amazon-sync-stop-all:${user.id}:${stoppedAt.slice(0, 16)}`,
    });
  } catch {
    // non-fatal
  }

  return Response.json({
    ok: true,
    cancelledQueue: queueCount,
    stoppedRuns: runCount,
    stoppedAdsJobs: adsCount,
  });
}
