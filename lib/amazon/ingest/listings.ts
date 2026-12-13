import { gunzipSync } from "node:zlib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadSpApiClient } from "@/lib/amazon/credentials";
import { isAmazonGeneratedReturnSku } from "@/lib/amazon/ignored-skus";
import { SpApiError, type SpApiClient } from "@/lib/amazon/spapi";
import { normalizeProductName } from "@/lib/cogs/apply-cogs-version";

/**
 * Amazon listings catalog — every seller SKU / ASIN the account has listed,
 * straight from the SP-API "All Listings" report (GET_MERCHANT_LISTINGS_ALL_DATA).
 *
 * Works with the roles the app already has (Inventory and Order Tracking or
 * Pricing). One report per marketplace; the home marketplace goes first so the
 * UK catalog is always refreshed even if EU marketplaces time out.
 *
 * After storing the raw rows we make sure every seller SKU has a
 * `sku_mappings` row (creating a product in `sku_catalog` named after the
 * listing title when needed) and fill in `amazon_asin` / `amazon_title`.
 * COGS are never invented — the COGS page shows these SKUs as "cost missing".
 */

export type ListingRow = {
  marketplaceId: string;
  sellerSku: string;
  asin: string | null;
  listingId: string | null;
  title: string | null;
  price: number | null;
  quantity: number | null;
  fulfillmentChannel: "fba" | "fbm";
  status: string | null;
  condition: string | null;
  openDate: string | null;
  imageUrl: string | null;
};

export type ListingsSyncResult = {
  ok: boolean;
  marketplaces: Array<{ marketplaceId: string; ok: boolean; rows: number; error?: string }>;
  listings: number;
  distinctSkus: number;
  newMappings: number;
  updatedMappings: number;
  warnings: string[];
  /** False when more marketplaces are still due. The caller should request again. */
  complete: boolean;
  /** Amazon had not finished this marketplace's report inside the time budget. */
  pending: boolean;
  /** Marketplace currently waiting on Amazon's report (when pending). */
  pendingMarketplaceId?: string | null;
  remainingMarketplaces: number;
};

class ReportStillProcessing extends Error {}

const HOME_MARKETPLACES = ["A1F83G8C2ARO7P", "ATVPDKIKX0DER"]; // UK, US first

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function num(v: string | undefined): number | null {
  if (v == null || v.trim() === "") return null;
  const n = Number(v.replace(/[^\d.,-]/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

/** Amazon dates arrive like "08/03/2024 10:58:26 MET" or "2024-03-08 10:58:26 GMT". */
function parseOpenDate(v: string | undefined): string | null {
  if (!v) return null;
  const iso = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = v.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return null;
}

function parseTsv(text: string): Array<Record<string, string>> {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 2) return [];
  const header = lines[0].split("\t").map((h) => h.trim().toLowerCase());
  return lines.slice(1).map((line) => {
    const cells = line.split("\t");
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      row[h] = (cells[i] ?? "").trim();
    });
    return row;
  });
}

function pick(row: Record<string, string>, ...keys: string[]) {
  for (const k of keys) {
    const v = row[k];
    if (v != null && v !== "") return v;
  }
  return undefined;
}

function toListing(marketplaceId: string, row: Record<string, string>): ListingRow | null {
  const sellerSku = pick(row, "seller-sku", "sku");
  if (!sellerSku) return null;
  // Amazon return/resale SKUs — not seller catalog items.
  if (isAmazonGeneratedReturnSku(sellerSku)) return null;
  const productIdType = pick(row, "product-id-type");
  const productId = pick(row, "product-id");
  const asin = pick(row, "asin1", "asin") || (productIdType === "1" && productId ? productId : null) || (productId && /^B0[A-Z0-9]{8}$/i.test(productId) ? productId : null);
  const channelRaw = (pick(row, "fulfillment-channel", "fulfilment-channel") || "DEFAULT").toUpperCase();
  return {
    marketplaceId,
    sellerSku,
    asin: asin ? asin.toUpperCase() : null,
    listingId: pick(row, "listing-id") || null,
    title: pick(row, "item-name", "title") || null,
    price: num(pick(row, "price")),
    quantity: num(pick(row, "quantity")) == null ? null : Math.round(num(pick(row, "quantity"))!),
    fulfillmentChannel: channelRaw.startsWith("AMAZON") ? "fba" : "fbm",
    status: pick(row, "status") || null,
    condition: pick(row, "item-condition") || null,
    openDate: parseOpenDate(pick(row, "open-date")),
    imageUrl: pick(row, "image-url") || null,
  };
}

const LISTINGS_REPORT_TYPE = "GET_MERCHANT_LISTINGS_ALL_DATA";

async function findExistingListingsReport(
  client: SpApiClient,
  marketplaceId: string
): Promise<{ reportId: string; processingStatus: string; reportDocumentId?: string } | null> {
  try {
    const since = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const listed = await client.listReports({
      reportTypes: [LISTINGS_REPORT_TYPE],
      processingStatuses: ["DONE", "IN_PROGRESS", "IN_QUEUE"],
      createdSince: since,
      pageSize: 20,
    });
    const matches = (listed.reports || [])
      .filter((r) => (r.marketplaceIds || []).includes(marketplaceId))
      .sort((a, b) => String(b.createdTime || "").localeCompare(String(a.createdTime || "")));
    // Prefer a finished report, then the newest in-flight one.
    const done = matches.find((r) => r.processingStatus === "DONE" && r.reportDocumentId);
    if (done) {
      return {
        reportId: done.reportId,
        processingStatus: done.processingStatus,
        reportDocumentId: done.reportDocumentId,
      };
    }
    const inflight = matches.find(
      (r) => r.processingStatus === "IN_PROGRESS" || r.processingStatus === "IN_QUEUE"
    );
    if (inflight) {
      return {
        reportId: inflight.reportId,
        processingStatus: inflight.processingStatus,
        reportDocumentId: inflight.reportDocumentId,
      };
    }
  } catch {
    // Listing existing reports is best-effort — fall through to createReport.
  }
  return null;
}

async function downloadListingsDocument(
  client: SpApiClient,
  marketplaceId: string,
  documentId: string
): Promise<ListingRow[]> {
  const doc = await client.getReportDocument(documentId);
  const response = await fetch(doc.url);
  if (!response.ok) throw new Error(`Could not download listings report (${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const raw = doc.compressionAlgorithm === "GZIP" ? gunzipSync(bytes) : bytes;
  return parseTsv(raw.toString("utf8"))
    .map((row) => toListing(marketplaceId, row))
    .filter((r): r is ListingRow => !!r);
}

async function fetchListingsReport(client: SpApiClient, marketplaceId: string, maxWaitMs: number): Promise<ListingRow[]> {
  const started = Date.now();
  // Reuse an in-flight / recently finished report. Creating a new one every
  // client round was why multi-marketplace accounts never got past "16 steps left".
  let reportId = "";
  let documentId = "";
  const existing = await findExistingListingsReport(client, marketplaceId);
  if (existing?.processingStatus === "DONE" && existing.reportDocumentId) {
    return downloadListingsDocument(client, marketplaceId, existing.reportDocumentId);
  }
  if (existing) {
    reportId = existing.reportId;
  } else {
    const created = await client.createReport({
      reportType: LISTINGS_REPORT_TYPE,
      marketplaceIds: [marketplaceId],
    });
    reportId = created.reportId;
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (Date.now() - started > maxWaitMs) break;
    await sleep(attempt === 0 ? 2500 : 3000);
    const status = await client.getReport(reportId);
    if (status.processingStatus === "DONE" && status.reportDocumentId) {
      documentId = status.reportDocumentId;
      break;
    }
    if (status.processingStatus === "FATAL" || status.processingStatus === "CANCELLED") {
      throw new Error(`Listings report ${status.processingStatus}`);
    }
  }
  if (!documentId) throw new ReportStillProcessing(`Listings report for ${marketplaceId} is still processing`);
  return downloadListingsDocument(client, marketplaceId, documentId);
}

/**
 * Pull the listings catalog for every marketplace on the connection (or the
 * subset given), store it, and make sure each SKU has a mapping row.
 */
export async function syncAmazonListings(input: {
  supabase: SupabaseClient;
  accountId: string;
  marketplaceIds?: string[];
  /** Stop requesting further marketplaces after this many ms (function budget). */
  budgetMs?: number;
  /** How many marketplaces to attempt in this call. The HTTP route uses 1 so it finishes inside the host limit. */
  maxMarketplaces?: number;
  /** Keep listings already stored. Only insert seller SKUs that are not in the portal yet. */
  newSkusOnly?: boolean;
}): Promise<ListingsSyncResult> {
  const startedAt = Date.now();
  const budget = input.budgetMs ?? 200_000;
  const { supabase, accountId } = input;
  const warnings: string[] = [];
  const { client, marketplaceIds: connected } = await loadSpApiClient(accountId);

  let wanted = (input.marketplaceIds?.length ? input.marketplaceIds : connected).filter(Boolean);
  // Accounts that never ran a successful Sellers smoke test can have an empty
  // marketplace_ids array — sync would report "up to date" with zero rows.
  if (wanted.length === 0 && !input.marketplaceIds?.length) {
    try {
      const parts = await client.getMarketplaceParticipations();
      wanted = (parts.payload || [])
        .filter((p) => p.participation?.isParticipating)
        .map((p) => p.marketplace.id)
        .filter(Boolean);
      if (wanted.length > 0) {
        const { updateMarketplaceIds } = await import("@/lib/amazon/credentials");
        await updateMarketplaceIds(accountId, wanted);
        warnings.push(`Discovered ${wanted.length} marketplace(s) via Sellers API and saved them on the connection.`);
      }
    } catch (err) {
      warnings.push(
        `Could not discover marketplaces: ${err instanceof SpApiError ? err.message : err instanceof Error ? err.message : String(err)}`
      );
    }
    if (wanted.length === 0) {
      wanted = [...HOME_MARKETPLACES];
      const { updateMarketplaceIds } = await import("@/lib/amazon/credentials");
      await updateMarketplaceIds(accountId, wanted);
      warnings.push(`No marketplace IDs on the connection — defaulted to Amazon.co.uk / Amazon.com.`);
    }
  }

  // Home marketplaces first, then the stalest ones, so a run that hits the
  // time budget still rotates through every marketplace over a few runs.
  const { data: staleness } = await supabase.from("amazon_listings").select("marketplace_id, synced_at").eq("account_id", accountId);
  const lastSynced = new Map<string, string>();
  for (const r of staleness || []) {
    const prev = lastSynced.get(String(r.marketplace_id));
    if (!prev || String(r.synced_at) > prev) lastSynced.set(String(r.marketplace_id), String(r.synced_at));
  }
  const freshCutoff = new Date(Date.now() - 20 * 60 * 60 * 1000).toISOString();
  const homeIsStale = (id: string) => HOME_MARKETPLACES.includes(id) && (lastSynced.get(id) || "") < freshCutoff;
  const ordered = [...wanted].sort((a, b) => {
    const homeDiff = Number(homeIsStale(b)) - Number(homeIsStale(a));
    if (homeDiff !== 0) return homeDiff;
    return (lastSynced.get(a) || "").localeCompare(lastSynced.get(b) || "");
  });
  // A full-account refresh skips marketplaces pulled in the last 20 hours.
  // An explicit marketplace list always runs.
  const queue = input.marketplaceIds?.length ? ordered : ordered.filter((id) => (lastSynced.get(id) || "") < freshCutoff);

  const marketplaces: ListingsSyncResult["marketplaces"] = [];
  const all: ListingRow[] = [];
  let complete = true;
  let pending = false;
  let pendingMarketplaceId: string | null = null;
  const cap = input.maxMarketplaces && input.maxMarketplaces > 0 ? input.maxMarketplaces : queue.length;
  let taken = 0;
  for (const marketplaceId of queue) {
    if (taken >= cap) {
      complete = false;
      break;
    }
    if (Date.now() - startedAt > budget) {
      complete = false;
      warnings.push(`Stopped before ${marketplaceId}: time budget reached. Remaining marketplaces refresh on the next run.`);
      break;
    }
    taken += 1;
    try {
      // Leave time to upsert + map after download; Amazon reports often need 1–3 minutes
      // across several client rounds that reuse the same report id.
      const rows = await fetchListingsReport(client, marketplaceId, Math.max(12_000, budget - (Date.now() - startedAt) - 6000));
      all.push(...rows);
      marketplaces.push({ marketplaceId, ok: true, rows: rows.length });
    } catch (err) {
      if (err instanceof ReportStillProcessing) {
        pending = true;
        complete = false;
        pendingMarketplaceId = marketplaceId;
        marketplaces.push({ marketplaceId, ok: false, rows: 0, error: "Amazon is still preparing this report." });
        break;
      }
      const message = err instanceof SpApiError ? `SP-API ${err.status}: ${err.message}` : err instanceof Error ? err.message : String(err);
      marketplaces.push({ marketplaceId, ok: false, rows: 0, error: message });
      if (err instanceof SpApiError && err.status === 403) {
        warnings.push("Amazon refused the listings report (403). The app needs the Inventory and Order Tracking or Pricing role.");
        break;
      }
      if (err instanceof SpApiError && err.status === 429) {
        complete = false;
        marketplaces[marketplaces.length - 1] = {
          marketplaceId,
          ok: false,
          rows: 0,
          error: "Amazon is rate-limiting report downloads. Wait a minute, then run listings sync again.",
        };
        warnings.push("Amazon rate-limited report requests; remaining marketplaces refresh on the next run.");
        break;
      }
    }
  }

  // ---- Store raw listings (replace per marketplace that succeeded) ----
  const okMarketplaces = marketplaces.filter((m) => m.ok).map((m) => m.marketplaceId);
  const syncedAt = new Date().toISOString();
  if (okMarketplaces.length > 0) {
    let rows = all
      .filter((r) => !isAmazonGeneratedReturnSku(r.sellerSku))
      .map((r) => ({
      account_id: accountId,
      marketplace_id: r.marketplaceId,
      seller_sku: r.sellerSku,
      asin: r.asin,
      listing_id: r.listingId,
      title: r.title,
      price: r.price,
      quantity: r.quantity,
      fulfillment_channel: r.fulfillmentChannel,
      status: r.status,
      condition: r.condition,
      open_date: r.openDate,
      image_url: r.imageUrl,
      synced_at: syncedAt,
    }));
    if (input.newSkusOnly) {
      const have = new Set<string>();
      for (let from = 0; ; from += 1000) {
        const { data: storedSkus, error: storedError } = await supabase
          .from("amazon_listings")
          .select("marketplace_id, seller_sku")
          .eq("account_id", accountId)
          .in("marketplace_id", okMarketplaces)
          .range(from, from + 999);
        if (storedError) throw new Error(`Could not read stored listings: ${storedError.message}`);
        for (const row of storedSkus || []) have.add(`${row.marketplace_id}|${String(row.seller_sku).trim().toUpperCase()}`);
        if (!storedSkus || storedSkus.length < 1000) break;
      }
      rows = rows.filter((row) => !have.has(`${row.marketplace_id}|${row.seller_sku.trim().toUpperCase()}`));
    }
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabase.from("amazon_listings").upsert(rows.slice(i, i + 500), { onConflict: "account_id,marketplace_id,seller_sku" });
      if (error) throw new Error(`Could not store listings: ${error.message}`);
    }
    // A new-product check must not delete listings that were already on the portal.
    if (!input.newSkusOnly) {
      const { error: delError } = await supabase
        .from("amazon_listings")
        .delete()
        .eq("account_id", accountId)
        .in("marketplace_id", okMarketplaces)
        .lt("synced_at", syncedAt);
      if (delError) warnings.push(`Could not prune removed listings: ${delError.message}`);
    }
  }

  // ---- Ensure every SKU has a mapping (never invents a cost) ----
  // Prefer rows from this pull; also fold in stored listings so a previous
  // invocation that timed out mid-mapping can finish without re-downloading.
  const bySku = new Map<string, ListingRow>();
  const activeSkus = new Set<string>();
  const preferListing = (prev: ListingRow | undefined, next: ListingRow) => {
    if (!prev) return true;
    if (HOME_MARKETPLACES.includes(next.marketplaceId) && !HOME_MARKETPLACES.includes(prev.marketplaceId)) return true;
    if (prev.status !== "Active" && next.status === "Active") return true;
    return false;
  };
  const absorb = (r: ListingRow) => {
    if (isAmazonGeneratedReturnSku(r.sellerSku)) return;
    const key = r.sellerSku.trim().toUpperCase();
    if (r.status === "Active") activeSkus.add(key);
    if (preferListing(bySku.get(key), r)) bySku.set(key, r);
  };
  for (const r of all) absorb(r);

  // Recovery / continuation: map SKUs already sitting in amazon_listings.
  {
    const { data: stored } = await supabase
      .from("amazon_listings")
      .select("marketplace_id, seller_sku, asin, title, price, quantity, fulfillment_channel, status, condition, open_date, image_url")
      .eq("account_id", accountId)
      .limit(8000);
    for (const row of stored || []) {
      absorb({
        marketplaceId: String(row.marketplace_id),
        sellerSku: String(row.seller_sku),
        asin: row.asin ? String(row.asin) : null,
        listingId: null,
        title: row.title ? String(row.title) : null,
        price: row.price == null ? null : Number(row.price),
        quantity: row.quantity == null ? null : Number(row.quantity),
        fulfillmentChannel: row.fulfillment_channel === "fba" ? "fba" : "fbm",
        status: row.status ? String(row.status) : null,
        condition: row.condition ? String(row.condition) : null,
        openDate: row.open_date ? String(row.open_date) : null,
        imageUrl: row.image_url ? String(row.image_url) : null,
      });
    }
  }

  let newMappings = 0;
  let updatedMappings = 0;
  let mappingsRemaining = 0;
  if (bySku.size > 0) {
    const { data: mappings, error: mapError } = await supabase
      .from("sku_mappings")
      .select("id, amazon_sku, amazon_asin, amazon_title, sku_catalog_id")
      .eq("account_id", accountId)
      .not("amazon_sku", "is", null);
    if (mapError) throw new Error(`Could not read SKU mappings: ${mapError.message}`);
    const mappingBySku = new Map((mappings || []).map((m) => [String(m.amazon_sku).trim().toUpperCase(), m]));

    const { data: catalog, error: catError } = await supabase.from("sku_catalog").select("id, product_name").eq("account_id", accountId);
    if (catError) throw new Error(`Could not read product catalog: ${catError.message}`);
    const catalogByName = new Map((catalog || []).map((c) => [normalizeProductName(c.product_name).toLowerCase(), String(c.id)]));

    const toCreate: Array<{ key: string; listing: ListingRow; productName: string }> = [];
    // Title/ASIN patches are nice-to-have — skip when the clock is tight so we
    // never burn the whole Hobby ~60s budget on thousands of single-row updates.
    const canPatch = Date.now() - startedAt < budget - 15_000;
    for (const [key, listing] of bySku) {
      const existing = mappingBySku.get(key);
      if (existing) {
        if (input.newSkusOnly || !canPatch) continue;
        const patch: Record<string, unknown> = {};
        // Keep amazon_sku casing identical to Seller Central (lookups are case-insensitive).
        if (listing.sellerSku && listing.sellerSku !== existing.amazon_sku) {
          patch.amazon_sku = listing.sellerSku;
        }
        if (!existing.amazon_asin && listing.asin) patch.amazon_asin = listing.asin;
        if (listing.title && listing.title !== existing.amazon_title) patch.amazon_title = listing.title;
        if (Object.keys(patch).length > 0) {
          patch.updated_at = new Date().toISOString();
          const { error } = await supabase.from("sku_mappings").update(patch).eq("id", existing.id);
          if (!error) updatedMappings += 1;
        }
        continue;
      }
      const productName = normalizeProductName(listing.title || listing.sellerSku).slice(0, 200) || listing.sellerSku;
      toCreate.push({ key, listing, productName });
    }

    // Batch-create missing catalog products, then batch-insert mappings.
    // One-row-at-a-time inserts were timing out Hobby functions on ~3k SKU accounts.
    const missingNames = Array.from(
      new Set(toCreate.map((c) => c.productName).filter((name) => !catalogByName.has(name.toLowerCase())))
    );
    for (let i = 0; i < missingNames.length; i += 100) {
      if (Date.now() - startedAt > budget - 8_000) {
        mappingsRemaining = toCreate.length - newMappings;
        warnings.push("Stopped mid-mapping to stay inside the server time limit — press Sync again to continue.");
        break;
      }
      const chunk = missingNames.slice(i, i + 100).map((product_name) => ({ account_id: accountId, product_name }));
      const { data: created, error } = await supabase.from("sku_catalog").insert(chunk).select("id, product_name");
      if (error) {
        warnings.push(`Could not create products: ${error.message}`);
        break;
      }
      for (const row of created || []) {
        catalogByName.set(normalizeProductName(row.product_name).toLowerCase(), String(row.id));
      }
    }

    const mappingRows: Array<Record<string, unknown>> = [];
    for (const item of toCreate) {
      const catalogId = catalogByName.get(item.productName.toLowerCase());
      if (!catalogId) continue;
      mappingRows.push({
        account_id: accountId,
        sku_catalog_id: catalogId,
        amazon_sku: item.listing.sellerSku,
        amazon_asin: item.listing.asin,
        amazon_title: item.listing.title,
        source: "amazon_listings",
        is_planned: activeSkus.has(item.key),
      });
    }
    for (let i = 0; i < mappingRows.length; i += 200) {
      if (Date.now() - startedAt > budget - 5_000) {
        mappingsRemaining = mappingRows.length - i;
        if (!warnings.some((w) => w.includes("mid-mapping"))) {
          warnings.push("Stopped mid-mapping to stay inside the server time limit — press Sync again to continue.");
        }
        break;
      }
      const chunk = mappingRows.slice(i, i + 200);
      const { error: insError } = await supabase.from("sku_mappings").insert(chunk);
      if (insError) {
        warnings.push(`Could not map SKUs: ${insError.message}`);
        mappingsRemaining = mappingRows.length - i;
        break;
      }
      newMappings += chunk.length;
    }
  }

  const anyOk = okMarketplaces.length > 0;
  const marketsDone = complete && !pending && Math.max(0, queue.length - marketplaces.filter((m) => m.ok).length) === 0;
  // Only treat "nothing due" as success when we already have synced marketplaces
  // on file — empty marketplace_ids used to hit queue.length===0 and fake success.
  const alreadyFresh = queue.length === 0 && lastSynced.size > 0;
  const mappingsDone = mappingsRemaining === 0;
  const finishedAll = (anyOk || alreadyFresh) && marketsDone && mappingsDone && !pending;
  const patch: Record<string, unknown> = {};
  if (finishedAll || (alreadyFresh && mappingsDone)) {
    patch.listings_synced_at = syncedAt;
    patch.listings_sync_error = null;
  } else if (anyOk || newMappings > 0) {
    // Partial progress — clear the stale "empty marketplace" error so COGS UI recovers.
    patch.listings_sync_error = null;
  } else if (!pending && !anyOk && !alreadyFresh) {
    patch.listings_sync_error = marketplaces.find((m) => m.error)?.error || "No marketplace could be refreshed.";
  }
  if (Object.keys(patch).length > 0) {
    await supabase.from("account_amazon_credentials").update(patch).eq("account_id", accountId).eq("provider", "sp-api");
  }

  const refreshed = marketplaces.filter((m) => m.ok).length;
  // When Amazon is still preparing a report, that marketplace is still due — don't
  // subtract the failed attempt from the remaining count.
  const marketsLeft = Math.max(0, queue.length - refreshed);
  const remaining = marketsLeft + (mappingsRemaining > 0 ? 1 : 0);
  return {
    ok: anyOk || pending || alreadyFresh || newMappings > 0,
    marketplaces,
    listings: all.length,
    distinctSkus: bySku.size,
    newMappings,
    updatedMappings,
    warnings:
      alreadyFresh && mappingsDone && marketsLeft === 0
        ? ["Listings are already up to date."]
        : warnings,
    complete: (alreadyFresh || (complete && !pending && refreshed === Math.max(queue.length, refreshed))) && mappingsDone,
    pending,
    pendingMarketplaceId,
    remainingMarketplaces: remaining,
  };
}
