import { NextRequest } from "next/server";
import { requireCronAuth } from "@/lib/auth/cron";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Automatic Finance sync for every account is off.
 * Settings → Sync / Sync all accounts still enqueue work; the sync worker runs those jobs.
 *
 *   GET /api/amazon/hourly   Authorization: Bearer ${CRON_SECRET}
 */
export async function GET(request: NextRequest) {
  const denied = requireCronAuth(request);
  if (denied) return denied;

  return Response.json({
    ok: true,
    disabled: true,
    reason: "Automatic Amazon Finance sync is off. Use manual Sync in Settings.",
  });
}
