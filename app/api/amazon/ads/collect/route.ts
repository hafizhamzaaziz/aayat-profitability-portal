import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireStaffAccountAccess } from "@/lib/auth/require-account";
import { requireCronAuth } from "@/lib/auth/cron";
import { collectAdsSync } from "@/lib/amazon/ads/ingest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Poll + download + ingest outstanding Amazon Ads report jobs.
 *
 * Only the UI may call this after a **manual** Ads Sync (POST with accountId).
 * Automatic cron / GET collect is permanently disabled.
 */
async function runForAccount(accountId: string) {
  const admin = createAdminClient();
  return collectAdsSync({ supabase: admin, accountId });
}

export async function POST(request: NextRequest) {
  const userClient = createClient();
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  let body: { accountId?: string };
  try {
    body = (await request.json()) as { accountId?: string };
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const accountId = String(body.accountId || "").trim();
  if (!accountId) return Response.json({ ok: false, error: "Missing accountId" }, { status: 400 });

  const access = await requireStaffAccountAccess(userClient, user.id, accountId);
  if (!access.account) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });

  try {
    const result = await runForAccount(accountId);
    return Response.json(result);
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 502 }
    );
  }
}

/**
 * Former cron entry point — permanently disabled. Ads jobs only advance via
 * POST from Settings after the user starts Ads Sync.
 */
export async function GET(request: NextRequest) {
  const denied = requireCronAuth(request);
  if (denied) return denied;

  return Response.json({
    ok: true,
    paused: true,
    disabled: true,
    reason: "Automatic Amazon Ads collect cron is disabled. Use Ads Sync in Settings.",
  });
}
