import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { requireStaffAccountAccess } from "@/lib/auth/require-account";
import { loadSpApiClient, updateMarketplaceIds, updateSyncStatus } from "@/lib/amazon/credentials";
import { SpApiError } from "@/lib/amazon/spapi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UK_MARKETPLACE = "A1F83G8C2ARO7P";

/**
 * "Test SP-API" smoke check for an account's stored connection.
 *
 *   GET /api/amazon/test?accountId=<uuid>
 *
 * What it does:
 *   1. Calls getMarketplaceParticipations to confirm refresh_token → access_token
 *      flow + a real signed SP-API call work end-to-end. Persists the
 *      discovered marketplace_ids back to the credential row so subsequent
 *      data pulls know which marketplaces to ask about.
 *      If Sellers API returns 403 Unauthorized (missing Selling Partner Insights
 *      role / grant), fall back to marketplace_ids already stored on the
 *      credential so Finance/Orders accounts are not stuck red forever.
 *   2. Calls listOrders (last 30 days, page size 1) just to count orders
 *      reachable via SP-API — proves we can actually read seller data, not
 *      just metadata.
 *   3. Writes last_synced_at / last_sync_error so the connection panel shows
 *      live sync health.
 *
 * Returns a JSON payload safe to display in the UI (no tokens included).
 */
export async function GET(request: NextRequest) {
  const accountId = request.nextUrl.searchParams.get("accountId");
  if (!accountId) return Response.json({ ok: false, error: "Missing accountId" }, { status: 400 });

  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  const access = await requireStaffAccountAccess(supabase, user.id, accountId);
  if (!access.account) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });

  try {
    const { client, sellingPartnerId, marketplaceIds: storedMarketplaceIds, region } =
      await loadSpApiClient(accountId);

    // 1. Marketplace participations (preferred), with stored-ID fallback
    let marketplaces: Array<{
      id: string;
      name: string;
      country: string;
      currency: string;
      participating: boolean;
      suspended: boolean;
    }> = [];
    let activeMarketplaceIds: string[] = [];
    let sellersApiWarning: string | null = null;

    try {
      const parts = await client.getMarketplaceParticipations();
      marketplaces = (parts.payload || []).map((p) => ({
        id: p.marketplace.id,
        name: p.marketplace.name,
        country: p.marketplace.countryCode,
        currency: p.marketplace.defaultCurrencyCode,
        participating: p.participation.isParticipating,
        suspended: p.participation.hasSuspendedListings,
      }));
      activeMarketplaceIds = marketplaces.filter((m) => m.participating).map((m) => m.id);
      if (activeMarketplaceIds.length > 0) {
        await updateMarketplaceIds(accountId, activeMarketplaceIds);
      }
    } catch (err) {
      const sellersDenied =
        err instanceof SpApiError &&
        err.status === 403 &&
        /marketplaceParticipations/i.test(err.path || err.message);

      if (!sellersDenied) throw err;

      activeMarketplaceIds =
        storedMarketplaceIds.length > 0 ? storedMarketplaceIds : [UK_MARKETPLACE];
      // Persist the fallback so Finance / listings syncs have a marketplace to use
      // even when Sellers API stays 403 (common until Selling Partner Insights is granted).
      if (storedMarketplaceIds.length === 0) {
        await updateMarketplaceIds(accountId, activeMarketplaceIds);
      }
      marketplaces = activeMarketplaceIds.map((id) => ({
        id,
        name: id === UK_MARKETPLACE ? "Amazon.co.uk (stored)" : id,
        country: id === UK_MARKETPLACE ? "GB" : "?",
        currency: id === UK_MARKETPLACE ? "GBP" : "?",
        participating: true,
        suspended: false,
      }));
      sellersApiWarning =
        "Sellers API (marketplaceParticipations) returned 403 Unauthorized. " +
        "Using stored marketplace IDs to continue the smoke test. " +
        "Re-authorize the seller or enable Selling Partner Insights on the SP-API app to clear this.";
    }

    // 2. Count orders in the last 30 days
    const createdAfter = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    let orderSample: { id: string; status: string; purchaseDate: string } | null = null;
    let orderCountSample = 0;
    let ordersError: string | null = null;
    if (activeMarketplaceIds.length > 0) {
      try {
        const orders = await client.listOrders({
          marketplaceIds: activeMarketplaceIds.slice(0, 5),
          createdAfter,
          maxResultsPerPage: 10,
        });
        const list = orders.payload?.Orders || [];
        orderCountSample = list.length;
        const first = list[0];
        if (first) {
          orderSample = {
            id: first.AmazonOrderId,
            status: first.OrderStatus,
            purchaseDate: first.PurchaseDate,
          };
        }
      } catch (err) {
        ordersError =
          err instanceof SpApiError
            ? `${err.status}: ${err.message}`
            : err instanceof Error
            ? err.message
            : String(err);
      }
    }

    // Orders failure with Sellers fallback still means tokens work for some
    // roles; only hard-fail when we couldn't prove any usable SP-API access.
    if (sellersApiWarning && ordersError) {
      const message = `${sellersApiWarning} Orders also failed: ${ordersError}`;
      await updateSyncStatus(accountId, { ok: false, error: message }).catch(() => {});
      return Response.json({ ok: false, error: message }, { status: 502 });
    }

    await updateSyncStatus(accountId, { ok: true });
    return Response.json({
      ok: true,
      region,
      sellingPartnerId,
      marketplaces,
      warning: sellersApiWarning,
      sampleOrders: {
        windowDays: 30,
        countOnFirstPage: orderCountSample,
        first: orderSample,
        error: ordersError,
      },
    });
  } catch (err) {
    const message =
      err instanceof SpApiError
        ? `${err.status}: ${err.message} :: ${err.body.slice(0, 500)}`
        : err instanceof Error
        ? err.message
        : String(err);
    await updateSyncStatus(accountId, { ok: false, error: message }).catch(() => {});
    return Response.json({ ok: false, error: message }, { status: 502 });
  }
}
