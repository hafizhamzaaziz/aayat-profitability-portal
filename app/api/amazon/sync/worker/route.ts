import { NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireCronAuth } from "@/lib/auth/cron";
import { startAmazonSyncRun, tickAmazonSyncRun } from "@/lib/amazon/ingest/sync-run";
import { refreshAmazonDashboardSnapshots } from "@/lib/dashboard/amazon-range-metrics";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Pro allows 300s. Hobby caps this; slices stay small either way. */
export const maxDuration = 300;

const BUDGET_MS = 240_000;
const MAX_TICKS = 4;
const LOCK_TTL_SECONDS = 300;

/**
 * Single-flight Amazon Finance worker for **manual** Sync only.
 * Automatic pg_cron for this route is permanently off. After a Settings Sync
 * kick, unfinished work self-chains so the job can finish without a cron.
 *
 *   GET|POST /api/amazon/sync/worker
 *   Authorization: Bearer ${CRON_SECRET}
 */
async function handle(request: NextRequest) {
  const denied = requireCronAuth(request);
  if (denied) return denied;

  // Default-on pause for unattended crons. Manual Sync kicks still need the
  // worker; they pass ?manual=1 (or header) from kickAmazonSyncWorker.
  const url = new URL(request.url);
  const manual =
    url.searchParams.get("manual") === "1" ||
    request.headers.get("x-amazon-sync-manual") === "1";
  if (!manual && process.env.ALLOW_AMAZON_SYNC_CRON !== "1") {
    return Response.json({
      ok: true,
      paused: true,
      reason: "Automatic Amazon sync cron is disabled. Use Sync in Settings.",
    });
  }

  if (process.env.PAUSE_BACKGROUND_CRONS === "1") {
    return Response.json({ ok: true, paused: true, reason: "PAUSE_BACKGROUND_CRONS=1" });
  }

  const admin = createAdminClient();
  const holder = `worker:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const { data: locked, error: lockError } = await admin.rpc("try_amazon_sync_lock", {
    p_holder: holder,
    p_ttl_seconds: LOCK_TTL_SECONDS,
  });
  if (lockError) return Response.json({ ok: false, error: lockError.message }, { status: 502 });
  if (!locked) {
    return Response.json({ ok: true, busy: true, reason: "Another sync worker holds the lease." });
  }

  const started = Date.now();
  try {
    const result = await advanceOne(admin, started);
    // Continue only while real queued/running work remains (manual Sync path).
    const unfinished = manual && Number(result.processed || 0) > 0 && result.done !== true;
    let moreQueued = false;
    if (manual && result.done === true) {
      const { data: more } = await admin
        .from("amazon_sync_queue")
        .select("id")
        .eq("status", "queued")
        .limit(1)
        .maybeSingle();
      moreQueued = Boolean(more?.id);
    }
    if (unfinished || moreQueued) {
      const { kickAmazonSyncWorker } = await import("@/lib/amazon/ingest/kick-sync-worker");
      kickAmazonSyncWorker();
    }
    return Response.json({ ok: true, busy: false, elapsedMs: Date.now() - started, ...result });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 502 }
    );
  } finally {
    try {
      await admin.rpc("release_amazon_sync_lock", { p_holder: holder });
    } catch {
      // lease expires on its own
    }
  }
}

async function advanceOne(admin: ReturnType<typeof createAdminClient>, started: number) {
  let { data: run } = await admin
    .from("amazon_sync_runs")
    .select("*")
    .eq("status", "running")
    .order("updated_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  let startedFromQueue = false;
  if (!run) {
    const { data: job } = await admin
      .from("amazon_sync_queue")
      .select("*")
      .eq("status", "queued")
      .order("priority", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (!job) return { processed: 0, reason: "No running syncs or queued jobs." };

    const { data: jobAccount } = await admin
      .from("accounts")
      .select("is_active")
      .eq("id", String(job.account_id))
      .maybeSingle();
    if (jobAccount?.is_active === false) {
      await admin
        .from("amazon_sync_queue")
        .update({
          status: "cancelled",
          last_error: "Account is inactive.",
          updated_at: new Date().toISOString(),
        })
        .eq("id", job.id);
      return { processed: 0, reason: "Skipped inactive account; cancelled queue job." };
    }

    const claimed = await admin
      .from("amazon_sync_queue")
      .update({ status: "claimed", updated_at: new Date().toISOString() })
      .eq("id", job.id)
      .eq("status", "queued")
      .select("id")
      .maybeSingle();
    if (!claimed.data?.id) return { processed: 0, reason: "Queue job was claimed elsewhere." };

    try {
      const startedRun = await startAmazonSyncRun({
        supabase: admin,
        accountId: String(job.account_id),
        from: String(job.range_from),
        to: String(job.range_to),
        createdBy: job.created_by ? String(job.created_by) : null,
        forceRefresh: job.mode !== "incremental",
      });
      await admin
        .from("amazon_sync_queue")
        .update({ run_id: startedRun.id, updated_at: new Date().toISOString() })
        .eq("id", job.id);
      run = startedRun;
      startedFromQueue = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await admin
        .from("amazon_sync_queue")
        .update({ status: "failed", last_error: message, updated_at: new Date().toISOString() })
        .eq("id", job.id);
      return { processed: 0, error: message };
    }
  }

  const runId = String(run.id);
  const accountId = String(run.account_id);
  const { data: account } = await admin
    .from("accounts")
    .select("vat_rate, cogs_vat_reclaim_pct, is_active")
    .eq("id", accountId)
    .maybeSingle();
  if (!account) return { processed: 1, runId, ok: false, error: "Account not found" };
  if (account.is_active === false) {
    await admin
      .from("amazon_sync_runs")
      .update({
        status: "failed",
        phase: "failed",
        last_error: "Account is inactive.",
        updated_at: new Date().toISOString(),
      })
      .eq("id", runId)
      .eq("status", "running");
    await admin
      .from("amazon_sync_queue")
      .update({
        status: "cancelled",
        last_error: "Account is inactive.",
        updated_at: new Date().toISOString(),
      })
      .eq("run_id", runId)
      .in("status", ["claimed", "queued"]);
    return { processed: 1, runId, ok: false, error: "Account is inactive." };
  }

  let ticks = 0;
  let lastMessage = "";
  let done = false;
  let ok = true;
  let phase: string | undefined;

  while (ticks < MAX_TICKS && Date.now() - started < BUDGET_MS) {
    ticks += 1;
    const tick = await tickAmazonSyncRun({
      supabase: admin,
      runId,
      vatRatePct: Number(account.vat_rate ?? 20),
      cogsVatReclaimPct: Number(account.cogs_vat_reclaim_pct ?? 100),
    });
    lastMessage = tick.message;
    done = tick.done;
    ok = tick.ok;
    phase = tick.run?.phase;
    if (tick.done || !tick.ok) break;
  }

  if (done) {
    await admin
      .from("amazon_sync_queue")
      .update({
        status: ok ? "done" : "failed",
        last_error: ok ? null : lastMessage,
        updated_at: new Date().toISOString(),
      })
      .eq("run_id", runId)
      .in("status", ["claimed", "queued"]);
    const spanDays =
      (Date.parse(`${run.range_to}T00:00:00Z`) - Date.parse(`${run.range_from}T00:00:00Z`)) / 86400000;
    if (ok && spanDays <= 7) {
      await refreshAmazonDashboardSnapshots(admin, accountId).catch(() => {});
    }
  }

  return { processed: 1, runId, accountId, ticks, done, ok, startedFromQueue, message: lastMessage, phase };
}

export async function GET(request: NextRequest) {
  return handle(request);
}

export async function POST(request: NextRequest) {
  return handle(request);
}
