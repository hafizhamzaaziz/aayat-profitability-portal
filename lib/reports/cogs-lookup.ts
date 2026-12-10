/**
 * Bridged COGS lookup builder.
 *
 * Loads the account's `cogs` + `cogs_history` tables and the canonical
 * `sku_mappings` table, then produces a lookup keyed by every identifier
 * a transaction sheet might reference for the same physical product:
 *   - the seller-managed `cogs.sku`
 *   - the Amazon SKU on the linked `sku_mappings` row (if different)
 *   - the Temu SKU ID and TikTok seller SKU on that mapping row
 *   - every Temu or TikTok SKU ticked onto that Amazon row in `channel_sku_links`
 *
 * Why: the COGS table is almost always keyed by the Amazon SKU. When a Temu
 * report runs, the engine looks up by the numeric Temu SKU ID and finds
 * nothing — yielding £0 COGS for every SKU. By exposing each cost under
 * every twin identifier this lookup makes per-SKU profitability work for
 * both platforms with the same underlying data.
 *
 * Lookup is case-insensitive (lowercased keys) and version-aware (each key
 * maps to a sorted `CogsVersion[]`).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import type { CogsLookup, CogsVersion } from "./types";

type CogsRow = {
  sku: string;
  unit_cost: number | string | null;
  includes_vat: boolean | null;
  shipping_cost?: number | string | null;
  handling_cost?: number | string | null;
  effective_from: string | null;
  sku_mapping_id?: string | null;
};

type MappingRow = {
  id: string;
  amazon_sku: string | null;
  temu_sku_id: string | null;
  tiktok_seller_sku: string | null;
};

type LinkRow = {
  external_sku: string;
  sku_mapping_id: string | null;
};

const todayIso = () => new Date().toISOString().slice(0, 10);
const norm = (value: unknown) => String(value ?? "").trim().toLowerCase();

function toCogsVersion(row: CogsRow): CogsVersion {
  return {
    unitCost: Number(row.unit_cost) || 0,
    includesVat: Boolean(row.includes_vat),
    shippingCost: Number(row.shipping_cost) || 0,
    handlingCost: Number(row.handling_cost) || 0,
    effectiveFrom: String(row.effective_from || todayIso()),
  };
}

/**
 * Add a CogsVersion under `key`, dedup by effectiveFrom, keep sorted ASC.
 * Skips when the key is empty.
 */
function addVersion(lookup: CogsLookup, key: string, version: CogsVersion) {
  if (!key) return;
  const list = lookup.get(key) || [];
  // Dedup: same key + same effectiveFrom → keep first.
  if (list.some((v) => v.effectiveFrom === version.effectiveFrom)) return;
  list.push(version);
  lookup.set(key, list);
}

function sortLookup(lookup: CogsLookup) {
  lookup.forEach((versions, key) => {
    versions.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
    lookup.set(key, versions);
  });
}

/**
 * Build a CogsLookup that resolves both the seller's primary SKU and any
 * twin identifiers from `sku_mappings`. Use this in place of inline
 * cogs-fetch logic — it's the single source of truth for COGS resolution
 * across Amazon and Temu reports.
 *
 * @param accountId Account whose COGS to load.
 * @returns A `CogsLookup` keyed by lowercased identifiers.
 */
export async function buildBridgedCogsLookup(
  supabase: SupabaseClient,
  accountId: string
): Promise<CogsLookup> {
  const [cogsRes, historyRes, mappingsRes, linksRes] = await Promise.all([
    fetchAllRows<CogsRow>((from, to) =>
      supabase
        .from("cogs")
        .select("sku, unit_cost, includes_vat, shipping_cost, handling_cost, effective_from, sku_mapping_id")
        .eq("account_id", accountId)
        .order("sku", { ascending: true })
        .range(from, to)
    ),
    fetchAllRows<CogsRow>((from, to) =>
      supabase
        .from("cogs_history")
        .select("sku, unit_cost, includes_vat, shipping_cost, handling_cost, effective_from")
        .eq("account_id", accountId)
        .order("effective_from", { ascending: true })
        .order("sku", { ascending: true })
        .range(from, to)
    ),
    fetchAllRows<MappingRow>((from, to) =>
      supabase
        .from("sku_mappings")
        .select("id, amazon_sku, temu_sku_id, tiktok_seller_sku")
        .eq("account_id", accountId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllRows<LinkRow>((from, to) =>
      supabase
        .from("channel_sku_links")
        .select("external_sku, sku_mapping_id")
        .eq("account_id", accountId)
        .not("sku_mapping_id", "is", null)
        .order("external_sku", { ascending: true })
        .range(from, to)
    ),
  ]);

  if (cogsRes.error) throw cogsRes.error;
  if (historyRes.error) throw historyRes.error;
  if (mappingsRes.error) throw mappingsRes.error;
  if (linksRes.error) throw linksRes.error;

  const mappings = (mappingsRes.data || []) as MappingRow[];
  const extrasByMapping = new Map<string, string[]>();
  for (const link of (linksRes.data || []) as LinkRow[]) {
    if (!link.sku_mapping_id) continue;
    const ext = norm(link.external_sku);
    if (!ext) continue;
    const list = extrasByMapping.get(link.sku_mapping_id) || [];
    if (!list.includes(ext)) list.push(ext);
    extrasByMapping.set(link.sku_mapping_id, list);
  }

  // Build two index views over `sku_mappings` keyed by:
  //   - mapping.id         → sister identifiers
  //   - lowercased amazon_sku/temu_sku_id → sister identifiers
  const sistersById = new Map<string, string[]>();
  const sistersByIdent = new Map<string, string[]>();

  for (const m of mappings) {
    const ids: string[] = [];
    if (m.amazon_sku) ids.push(norm(m.amazon_sku));
    if (m.temu_sku_id) ids.push(norm(m.temu_sku_id));
    if (m.tiktok_seller_sku) ids.push(norm(m.tiktok_seller_sku));
    for (const extra of extrasByMapping.get(m.id) || []) {
      if (!ids.includes(extra)) ids.push(extra);
    }
    if (ids.length === 0) continue;
    sistersById.set(m.id, ids);
    for (const id of ids) {
      const existing = sistersByIdent.get(id) || [];
      // Deduplicate while preserving order.
      for (const sister of ids) {
        if (sister !== id && !existing.includes(sister)) existing.push(sister);
      }
      sistersByIdent.set(id, existing);
    }
  }

  const lookup: CogsLookup = new Map();

  const addRowToLookup = (row: CogsRow, isHistory: boolean) => {
    const primary = norm(row.sku);
    if (!primary) return;
    const version = toCogsVersion(row);

    addVersion(lookup, primary, version);

    // Bridge through mapping_id (most reliable — set explicitly when COGS is
    // saved or imported).
    const mapId = row.sku_mapping_id ? String(row.sku_mapping_id) : "";
    const sistersFromMap = mapId ? sistersById.get(mapId) || [] : [];
    for (const sister of sistersFromMap) addVersion(lookup, sister, version);

    // Fallback: bridge by identifier match (handles cases where the mapping
    // exists but `cogs.sku_mapping_id` was never set, e.g. legacy rows).
    const sistersFromIdent = sistersByIdent.get(primary) || [];
    for (const sister of sistersFromIdent) addVersion(lookup, sister, version);

    void isHistory; // sort step gives us correct ordering regardless
  };

  for (const row of (historyRes.data || []) as CogsRow[]) addRowToLookup(row, true);

  // Current-cogs rows are only added when no history version already exists
  // for that key — matches the behaviour the workbench used previously.
  for (const row of (cogsRes.data || []) as CogsRow[]) {
    const key = norm(row.sku);
    if (!key) continue;
    if (!lookup.has(key)) addRowToLookup(row, false);
    else {
      // Lookup may already have history versions under this key. Add the
      // current row only if its effectiveFrom isn't already present.
      addRowToLookup(row, false);
    }
  }

  sortLookup(lookup);
  return lookup;
}
