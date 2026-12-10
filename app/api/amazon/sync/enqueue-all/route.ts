import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { enqueueAmazonSync } from "@/lib/amazon/ingest/sync-queue";
import { kickAmazonSyncWorker } from "@/lib/amazon/ingest/kick-sync-worker";
import { createNotification } from "@/lib/notifications/server";
import { listActiveAccountIds } from "@/lib/accounts/active";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/amazon/sync/enqueue-all
 *   { from, to }
 *
 * Queues a full-month Finance sync for every connected SP-API account.
 * The worker runs them one at a time.
 */
export async function POST(request: NextRequest) {
  const userClient = createClient();
  const {
    data: { user },
  } = await userClient.auth.getUser();
  if (!user) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  const { data: profile } = await userClient.from("users").select("role").eq("id", user.id).maybeSingle();
  if (!profile || !["admin", "team"].includes(String(profile.role))) {
    return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }

  let body: { from?: string; to?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const from = String(body.from || "").trim();
  const to = String(body.to || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    return Response.json({ ok: false, error: "from/to must be YYYY-MM-DD and from <= to" }, { status: 400 });
  }

  const admin = createAdminClient();
  const { data: creds, error } = await admin
    .from("account_amazon_credentials")
    .select("account_id")
    .eq("provider", "sp-api")
    .not("refresh_token_encrypted", "is", null);
  if (error) return Response.json({ ok: false, error: error.message }, { status: 502 });

  const connectedIds = Array.from(new Set((creds || []).map((row) => String(row.account_id)).filter(Boolean)));
  const activeIds = await listActiveAccountIds(admin, connectedIds);
  const accountIds = connectedIds.filter((id) => activeIds.has(id));
  const skippedInactive = connectedIds.length - accountIds.length;
  let queued = 0;
  let alreadyQueued = 0;
  const failures: string[] = [];
  for (const accountId of accountIds) {
    try {
      const result = await enqueueAmazonSync({
        supabase: admin,
        accountId,
        from,
        to,
        mode: "full",
        priority: 20,
        createdBy: user.id,
      });
      if (result.alreadyQueued) alreadyQueued += 1;
      else queued += 1;
    } catch (err) {
      failures.push(`${accountId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  kickAmazonSyncWorker();

  try {
    await createNotification(admin, {
      userId: user.id,
      title: `Finance sync queued — ${queued + alreadyQueued} account${queued + alreadyQueued === 1 ? "" : "s"}`,
      body:
        `${from} → ${to}. Queued ${queued}` +
        `${alreadyQueued ? ` (${alreadyQueued} already waiting)` : ""}. ` +
        "Accounts run one at a time. Watch the bell for live progress and a notification when each finishes.",
      level: failures.length && queued === 0 && alreadyQueued === 0 ? "error" : "info",
      link: "/settings",
      eventKey: `amazon-sync-all:${from}:${to}:${user.id}:${new Date().toISOString().slice(0, 13)}`,
    });
  } catch {
    // non-fatal
  }

  return Response.json({
    ok: failures.length === 0,
    accounts: accountIds.length,
    skippedInactive,
    queued,
    alreadyQueued,
    failures,
    background: true,
  });
}
