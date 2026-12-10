import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { startAdsSync } from "@/lib/amazon/ads/ingest";
import { kickAdsCollect } from "@/lib/amazon/ads/kick-collect";
import { createNotification } from "@/lib/notifications/server";
import { listActiveAccountIds } from "@/lib/accounts/active";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/amazon/ads/sync/enqueue-all
 *   { from, to, countryCodes: string[] }
 *
 * Requests Ads reports for every active Ads-connected account, limited to the
 * selected marketplaces. Collection continues in the background.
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

  let body: { from?: string; to?: string; countryCodes?: string[] };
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
  const countryCodes = Array.from(
    new Set(
      (Array.isArray(body.countryCodes) ? body.countryCodes : [])
        .map((c) => String(c || "").trim().toUpperCase())
        .filter(Boolean)
    )
  );
  if (countryCodes.length === 0) {
    return Response.json(
      { ok: false, error: "Select at least one Ads marketplace (e.g. UK)." },
      { status: 400 }
    );
  }

  const admin = createAdminClient();
  const { data: creds, error } = await admin
    .from("account_amazon_credentials")
    .select("account_id")
    .eq("provider", "ads-api")
    .not("refresh_token_encrypted", "is", null);
  if (error) return Response.json({ ok: false, error: error.message }, { status: 502 });

  const connectedIds = Array.from(new Set((creds || []).map((row) => String(row.account_id)).filter(Boolean)));
  if (connectedIds.length === 0) {
    return Response.json({ ok: false, error: "No Amazon Ads accounts are connected." }, { status: 400 });
  }
  const activeIds = await listActiveAccountIds(admin, connectedIds);
  const accountIds = connectedIds.filter((id) => activeIds.has(id));
  const skippedInactive = connectedIds.length - accountIds.length;
  if (accountIds.length === 0) {
    return Response.json({
      ok: false,
      error: "All Ads-connected accounts are inactive. Activate accounts in Settings first.",
      skippedInactive,
    }, { status: 400 });
  }

  const { data: accounts } = await admin.from("accounts").select("id, name, vat_rate, cogs_vat_reclaim_pct, is_active").in("id", accountIds);
  const byId = new Map((accounts || []).map((a) => [String(a.id), a]));

  let started = 0;
  let jobsRequested = 0;
  const failures: string[] = [];

  for (const accountId of accountIds) {
    const account = byId.get(accountId);
    if (!account) {
      failures.push(`${accountId}: account row missing`);
      continue;
    }
    try {
      const result = await startAdsSync({
        supabase: admin,
        accountId,
        vatRatePct: Number(account.vat_rate ?? 20),
        cogsVatReclaimPct: Number(account.cogs_vat_reclaim_pct ?? 100),
        options: { from, to, countryCodes },
      });
      if (!result.jobsRequested) {
        failures.push(`${account.name || accountId}: no matching Ads profiles for ${countryCodes.join(", ")}`);
        continue;
      }
      started += 1;
      jobsRequested += Number(result.jobsRequested || 0);
    } catch (err) {
      failures.push(`${account.name || accountId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  kickAdsCollect();

  try {
    await createNotification(admin, {
      userId: user.id,
      title: `Ads sync queued — ${started} account${started === 1 ? "" : "s"}`,
      body:
        `${from} → ${to} · ${countryCodes.join(", ")}. Requested ${jobsRequested.toLocaleString("en-GB")} report(s). ` +
        "Amazon generates them in the background; the bell shows progress until they finish." +
        (failures.length ? ` ${failures.length} account(s) failed to start.` : ""),
      level: failures.length && started === 0 ? "error" : failures.length ? "warning" : "info",
      link: "/settings",
      eventKey: `ads-sync-all:${from}:${to}:${user.id}:${new Date().toISOString().slice(0, 13)}`,
    });
  } catch {
    // non-fatal
  }

  return Response.json({
    ok: started > 0 && failures.length === 0,
    accounts: accountIds.length,
    skippedInactive,
    countryCodes,
    started,
    jobsRequested,
    failures,
    background: true,
  });
}
