/**
 * Shared COGS persistence logic.
 *
 * This is the single source of truth for writing a SKU cost into the
 * `cogs` table (upsert on `account_id,sku`) + the `cogs_history` table
 * (upsert on `account_id,sku,effective_from`), resolving/creating the
 * product + `sku_mappings` row, and recalculating saved reports from a
 * given effective date.
 *
 * Both the COGS page (`cogs-table.tsx`) and the report workbench's
 * "missing SKU" modal call into this module so the two flows persist
 * costs identically.
 */

import type { createClient } from "@/lib/supabase/client";
import { buildBridgedCogsLookup } from "@/lib/reports/cogs-lookup";
import { purchaseCostFromStoredRows } from "@/lib/reports/stored-report-cogs";
import { fetchAllRows } from "@/lib/supabase/fetch-all";

type SupabaseClient = ReturnType<typeof createClient>;

export type CogsVersion = {
  unitCost: number;
  includesVat: boolean;
  shippingCost: number;
  handlingCost: number;
  effectiveFrom: string;
};

export type ApplyCogsInput = {
  productName: string;
  sku: string;
  unitCost: number;
  includesVat: boolean;
  /** Per-unit FBM shipping entered ex-VAT (reclaim like COGS). Defaults to 0. */
  shippingCost?: number;
  /** Per-unit handling for FBA and FBM. Non-VAT (no reclaim). Defaults to 0. */
  handlingCost?: number;
  effectiveFrom: string;
  /** Existing product row. Skips creating a new Amazon SKU mapping. */
  mappingId?: string | null;
};

export function normalizeProductName(input: unknown) {
  return String(input ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeSku(input: unknown) {
  return String(input ?? "")
    .replace(/\u00a0/g, " ")
    .trim()
    .toUpperCase();
}

async function removeCatalogIfUnused(supabase: SupabaseClient, catalogId: string) {
  const { count } = await supabase
    .from("sku_mappings")
    .select("id", { count: "exact", head: true })
    .eq("sku_catalog_id", catalogId);
  if (Number(count || 0) === 0) {
    await supabase.from("sku_catalog").delete().eq("id", catalogId);
  }
}

/** Set the catalogue name for an existing product, including Temu-only rows. */
export async function renameMappingProduct(
  supabase: SupabaseClient,
  accountId: string,
  mappingId: string,
  productName: string
) {
  const name = normalizeProductName(productName);
  if (!name) throw new Error("Enter a product name.");
  const { data: mapping, error: mappingError } = await supabase
    .from("sku_mappings")
    .select("id, sku_catalog_id")
    .eq("id", mappingId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (mappingError) throw mappingError;
  if (!mapping?.sku_catalog_id) throw new Error("Product not found.");
  const currentId = String(mapping.sku_catalog_id);
  const { data: existing, error: existingError } = await supabase
    .from("sku_catalog")
    .select("id")
    .eq("account_id", accountId)
    .eq("product_name", name)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing?.id && String(existing.id) !== currentId) {
    const { error } = await supabase.from("sku_mappings").update({ sku_catalog_id: String(existing.id) }).eq("id", mappingId).eq("account_id", accountId);
    if (error) throw error;
    await removeCatalogIfUnused(supabase, currentId);
    return;
  }
  if (String(existing?.id || "") === currentId) return;
  const { error } = await supabase.from("sku_catalog").update({ product_name: name }).eq("id", currentId).eq("account_id", accountId);
  if (error) throw error;
}

/** Save a Temu goods ID on a product, and on the matching uploaded Temu SKU when one exists. */
export async function setMappingTemuGoodsId(
  supabase: SupabaseClient,
  accountId: string,
  mappingId: string,
  goodsId: string
) {
  const goods = normalizeSku(goodsId).replace(/\.0+$/, "");
  const { data: mapping, error: mappingError } = await supabase
    .from("sku_mappings")
    .select("id, sku_catalog_id, temu_sku_id")
    .eq("id", mappingId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (mappingError) throw mappingError;
  if (!mapping?.sku_catalog_id) throw new Error("Product not found.");
  const temuSku = normalizeSku(mapping.temu_sku_id).replace(/\.0+$/, "");
  if (!temuSku) throw new Error("This product has no Temu SKU.");
  const { error: catalogError } = await supabase
    .from("sku_catalog")
    .update({ temu_goods_id: goods || null })
    .eq("id", String(mapping.sku_catalog_id))
    .eq("account_id", accountId);
  if (catalogError) throw catalogError;
  const { error: linkError } = await supabase
    .from("channel_sku_links")
    .update({ temu_goods_id: goods || null, updated_at: new Date().toISOString() })
    .eq("account_id", accountId)
    .eq("platform", "temu")
    .eq("external_sku", temuSku);
  if (linkError) throw linkError;
}

/**
 * Resolve (or create) the product + `sku_mappings` row for a SKU and return
 * the mapping id. Renames/moves the catalog entry to keep product names in
 * sync, mirroring the COGS page behaviour exactly.
 */
export async function upsertProductAndMapping(
  supabase: SupabaseClient,
  accountId: string,
  sku: string,
  productName: string
) {
  // Preserve Amazon Seller Central casing; match existing rows case-insensitively.
  const normalizedSku = sku.replace(/\u00a0/g, " ").trim();
  const normalizedName = normalizeProductName(productName);
  if (!normalizedName) throw new Error("Product name is required.");

  const { data: existingMapping } = await supabase
    .from("sku_mappings")
    .select("id, sku_catalog_id, amazon_sku")
    .eq("account_id", accountId)
    .ilike("amazon_sku", normalizedSku.replace(/%/g, "\\%").replace(/_/g, "\\_"))
    .maybeSingle();

  if (existingMapping?.id && existingMapping?.sku_catalog_id) {
    if (existingMapping.amazon_sku && existingMapping.amazon_sku !== normalizedSku) {
      const { error: caseFixError } = await supabase
        .from("sku_mappings")
        .update({ amazon_sku: normalizedSku })
        .eq("id", String(existingMapping.id));
      if (caseFixError) throw caseFixError;
    }

    const { data: existingCatalogByName, error: existingCatalogByNameError } = await supabase
      .from("sku_catalog")
      .select("id")
      .eq("account_id", accountId)
      .eq("product_name", normalizedName)
      .maybeSingle();
    if (existingCatalogByNameError) throw existingCatalogByNameError;

    const currentCatalogId = String(existingMapping.sku_catalog_id);
    if (existingCatalogByName?.id && String(existingCatalogByName.id) !== currentCatalogId) {
      const { error: moveError } = await supabase
        .from("sku_mappings")
        .update({ sku_catalog_id: String(existingCatalogByName.id) })
        .eq("id", String(existingMapping.id));
      if (moveError) throw moveError;
      await removeCatalogIfUnused(supabase, currentCatalogId);
    } else {
      const { error: renameError } = await supabase
        .from("sku_catalog")
        .update({ product_name: normalizedName })
        .eq("id", currentCatalogId);
      if (renameError) throw renameError;
    }
    return String(existingMapping.id);
  }

  const { data: existingCatalog } = await supabase
    .from("sku_catalog")
    .select("id")
    .eq("account_id", accountId)
    .eq("product_name", normalizedName)
    .maybeSingle();
  const catalogId =
    existingCatalog?.id ||
    (
      await supabase
        .from("sku_catalog")
        .insert({ account_id: accountId, product_name: normalizedName })
        .select("id")
        .single()
    ).data?.id;
  if (!catalogId) throw new Error("Failed to resolve product catalog for COGS.");

  const { data: reusableMapping } = await supabase
    .from("sku_mappings")
    .select("id")
    .eq("account_id", accountId)
    .eq("sku_catalog_id", String(catalogId))
    .is("amazon_sku", null)
    .limit(1)
    .maybeSingle();
  if (reusableMapping?.id) {
    const { error: patchErr } = await supabase
      .from("sku_mappings")
      .update({ amazon_sku: normalizedSku })
      .eq("id", String(reusableMapping.id));
    if (!patchErr) return String(reusableMapping.id);
  }

  const { data: mappingBySku, error: mappingBySkuError } = await supabase
    .from("sku_mappings")
    .select("id")
    .eq("account_id", accountId)
    .ilike("amazon_sku", normalizedSku.replace(/%/g, "\\%").replace(/_/g, "\\_"))
    .maybeSingle();
  if (mappingBySkuError) throw mappingBySkuError;
  if (mappingBySku?.id) return String(mappingBySku.id);

  const { data: insertedMapping, error: insertedMappingError } = await supabase
    .from("sku_mappings")
    .insert({
      account_id: accountId,
      sku_catalog_id: String(catalogId),
      amazon_sku: normalizedSku,
      temu_sku_id: null,
      lead_time_days: null,
    })
    .select("id")
    .single();
  if (insertedMappingError || !insertedMapping?.id) {
    throw insertedMappingError || new Error("Failed to create SKU mapping.");
  }
  return String(insertedMapping.id);
}

/**
 * Recalculate every saved report whose period overlaps (period_end >=
 * effectiveFrom). COGS uses the same net-unit engines as Recompute, and the
 * write only patches the COGS terms on the current row. Returns the number
 * of reports updated.
 */
export async function recalculateReportsFromEffectiveDate(
  supabase: SupabaseClient,
  accountId: string,
  effectiveFrom: string
) {
  const { data: accountRow, error: accountError } = await supabase
    .from("accounts")
    .select("vat_rate, cogs_vat_reclaim_pct")
    .eq("id", accountId)
    .single();
  if (accountError) throw accountError;
  const vatRatePct = Number(accountRow?.vat_rate || 0);
  const cogsLookup = await buildBridgedCogsLookup(supabase, accountId);

  const { data: reports, error: reportsError } = await supabase
    .from("reports")
    .select("id, period_start, platform, cogs_vat_reclaim_pct")
    .eq("account_id", accountId)
    .gte("period_end", effectiveFrom);
  if (reportsError) throw reportsError;

  let updatedCount = 0;
  for (const report of reports || []) {
    const platform = report.platform === "temu" ? "temu" : report.platform === "tiktok" ? "tiktok" : "amazon";
    const { data: txRows, error: txError } = await fetchAllRows<{ raw_row: Record<string, unknown> | null }>((from, to) =>
      supabase
        .from("report_transactions")
        .select("raw_row")
        .eq("report_id", report.id)
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (txError) throw txError;
    const rawRows = (txRows || [])
      .map((row) => row.raw_row)
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
    const priced = purchaseCostFromStoredRows({
      platform,
      rawRows,
      cogsLookup,
      vatRatePct,
      periodStartIso: String(report.period_start),
      cogsVatReclaimPct: Number(report.cogs_vat_reclaim_pct ?? 100),
    });
    // No recognisable transactions: leave the saved totals alone.
    if (!priced) continue;

    const { error: patchError } = await supabase.rpc("apply_report_cogs_recalc", {
      p_report_id: report.id,
      p_total_cogs: priced.purchaseCost,
      p_cogs_snapshot: priced.snapshot,
      p_sku_cogs: priced.skuCogs,
    });
    if (patchError) throw patchError;
    updatedCount += 1;
  }
  return updatedCount;
}

/**
 * The product that should own the cost: the Amazon row a channel SKU is ticked
 * onto, when there is one. Otherwise the row being edited.
 */
async function canonicalMappingForCost(
  supabase: SupabaseClient,
  accountId: string,
  sku: string,
  mappingId: string | null
) {
  const { data: links } = await supabase
    .from("channel_sku_links")
    .select("sku_mapping_id")
    .eq("account_id", accountId)
    .eq("external_sku", sku)
    .not("sku_mapping_id", "is", null)
    .limit(1);
  const hostId = links?.[0]?.sku_mapping_id;
  if (hostId && hostId !== mappingId) {
    const { data: host } = await supabase
      .from("sku_mappings")
      .select("id, amazon_sku")
      .eq("id", hostId)
      .eq("account_id", accountId)
      .maybeSingle();
    if (host?.amazon_sku) return String(host.id);
  }
  return mappingId;
}

/** Write the same cost onto every Amazon, Temu and TikTok identifier of this product. */
async function mirrorCostToLinkedSkus(
  supabase: SupabaseClient,
  accountId: string,
  primarySku: string,
  mappingId: string | null,
  cost: {
    unitCost: number;
    includesVat: boolean;
    shippingCost: number;
    handlingCost: number;
    effectiveFrom: string;
    changedBy: string | null;
  }
) {
  const skus = new Set<string>();
  const add = (value: string | null | undefined) => {
    // Keep Seller Central casing so COGS rows match amazon_sku / packing lists.
    const next = String(value || "").replace(/\u00a0/g, " ").trim();
    if (next) skus.add(next);
  };
  const absorb = async (id: string | null | undefined) => {
    if (!id) return;
    const { data: mapping } = await supabase
      .from("sku_mappings")
      .select("amazon_sku, temu_sku_id, tiktok_seller_sku")
      .eq("id", id)
      .eq("account_id", accountId)
      .maybeSingle();
    add(mapping?.amazon_sku);
    add(mapping?.temu_sku_id);
    add(mapping?.tiktok_seller_sku);
    const { data: links } = await supabase
      .from("channel_sku_links")
      .select("external_sku")
      .eq("account_id", accountId)
      .eq("sku_mapping_id", id);
    for (const link of links || []) add(link.external_sku);
  };
  await absorb(mappingId);
  const { data: inbound } = await supabase
    .from("channel_sku_links")
    .select("sku_mapping_id")
    .eq("account_id", accountId)
    .eq("external_sku", primarySku)
    .not("sku_mapping_id", "is", null);
  for (const link of inbound || []) await absorb(link.sku_mapping_id);

  for (const sku of skus) {
    if (sku.toLowerCase() === primarySku.toLowerCase()) continue;
    const { error: cogsError } = await supabase.from("cogs").upsert(
      {
        account_id: accountId,
        sku,
        sku_mapping_id: mappingId,
        unit_cost: cost.unitCost,
        includes_vat: cost.includesVat,
        shipping_cost: cost.shippingCost,
        handling_cost: cost.handlingCost,
        effective_from: cost.effectiveFrom,
      },
      { onConflict: "account_id,sku" }
    );
    if (cogsError) throw cogsError;
    const { error: historyError } = await supabase.from("cogs_history").upsert(
      {
        account_id: accountId,
        sku,
        unit_cost: cost.unitCost,
        includes_vat: cost.includesVat,
        shipping_cost: cost.shippingCost,
        handling_cost: cost.handlingCost,
        effective_from: cost.effectiveFrom,
        changed_by: cost.changedBy,
      },
      { onConflict: "account_id,sku,effective_from" }
    );
    if (historyError) throw historyError;
  }
}

/**
 * Persist a single SKU cost version: upserts into `cogs` (on
 * `account_id,sku`) and `cogs_history` (on `account_id,sku,effective_from`),
 * resolving the product + mapping first. When `skipRecalc` is not set, all
 * overlapping saved reports are recalculated and the count returned.
 */
export async function applyCogsVersion(
  supabase: SupabaseClient,
  accountId: string,
  input: ApplyCogsInput,
  options?: { skipRecalc?: boolean }
) {
  const normalizedSku = input.sku.replace(/\u00a0/g, " ").trim();
  const normalizedName = normalizeProductName(input.productName);
  if (!normalizedSku) throw new Error("SKU is required.");
  if (!input.mappingId && !normalizedName) throw new Error("Product name is required.");
  if (!input.effectiveFrom) throw new Error("Effective from date is required.");
  const mappingId = input.mappingId
    ? input.mappingId
    : await upsertProductAndMapping(supabase, accountId, normalizedSku, normalizedName);
  const canonicalMappingId = await canonicalMappingForCost(supabase, accountId, normalizedSku, mappingId);

  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Preserve existing per-unit extras when callers only update unit cost (e.g. listings panel).
  let shippingCost = Number((Math.max(0, input.shippingCost ?? 0)).toFixed(2));
  let handlingCost = Number((Math.max(0, input.handlingCost ?? 0)).toFixed(2));
  if (input.shippingCost === undefined || input.handlingCost === undefined) {
    const { data: existingCost } = await supabase
      .from("cogs")
      .select("shipping_cost, handling_cost")
      .eq("account_id", accountId)
      .eq("sku", normalizedSku)
      .maybeSingle();
    if (input.shippingCost === undefined) {
      shippingCost = Number(existingCost?.shipping_cost || 0);
    }
    if (input.handlingCost === undefined) {
      handlingCost = Number(existingCost?.handling_cost || 0);
    }
  }

  await persistCostWrites(supabase, accountId, [
    {
      sku: normalizedSku,
      skuMappingId: canonicalMappingId || null,
      unitCost: Number(input.unitCost.toFixed(2)),
      includesVat: input.includesVat,
      shippingCost,
      handlingCost,
      effectiveFrom: input.effectiveFrom,
      changedBy: user?.id || null,
    },
  ]);

  await mirrorCostToLinkedSkus(supabase, accountId, normalizedSku, canonicalMappingId, {
    unitCost: Number(input.unitCost.toFixed(2)),
    includesVat: input.includesVat,
    shippingCost,
    handlingCost,
    effectiveFrom: input.effectiveFrom,
    changedBy: user?.id || null,
  });

  if (options?.skipRecalc) return 0;
  return recalculateReportsFromEffectiveDate(supabase, accountId, input.effectiveFrom);
}

type CostWrite = {
  sku: string;
  skuMappingId: string | null;
  unitCost: number;
  includesVat: boolean;
  shippingCost: number;
  handlingCost: number;
  effectiveFrom: string;
  changedBy: string | null;
};

/** SKU text is unique only by exact case, so 40cm and 40CM are two rows. Write every existing casing. */
async function persistCostWrites(supabase: SupabaseClient, accountId: string, writes: CostWrite[]) {
  if (writes.length === 0) return;
  const candidates = Array.from(new Set(writes.flatMap((write) => [write.sku, write.sku.toUpperCase(), write.sku.toLowerCase()])));
  const existing = new Set<string>();
  for (let i = 0; i < candidates.length; i += 200) {
    const { data, error } = await supabase.from("cogs").select("sku").eq("account_id", accountId).in("sku", candidates.slice(i, i + 200));
    if (error) throw error;
    for (const row of data || []) existing.add(String(row.sku));
  }

  const bySku = new Map<string, CostWrite>();
  for (const write of writes) {
    const family = Array.from(new Set([write.sku, write.sku.toUpperCase(), write.sku.toLowerCase()]));
    for (const sku of family) {
      if (sku !== write.sku && !existing.has(sku)) continue;
      bySku.set(sku, { ...write, sku });
    }
  }
  const rows = Array.from(bySku.values());
  for (let i = 0; i < rows.length; i += 200) {
    const slice = rows.slice(i, i + 200);
    const { error: cogsError } = await supabase.from("cogs").upsert(
      slice.map((row) => ({
        account_id: accountId,
        sku: row.sku,
        sku_mapping_id: row.skuMappingId,
        unit_cost: row.unitCost,
        includes_vat: row.includesVat,
        shipping_cost: row.shippingCost,
        handling_cost: row.handlingCost,
        effective_from: row.effectiveFrom,
      })),
      { onConflict: "account_id,sku" }
    );
    if (cogsError) throw cogsError;
    const { error: historyError } = await supabase.from("cogs_history").upsert(
      slice.map((row) => ({
        account_id: accountId,
        sku: row.sku,
        unit_cost: row.unitCost,
        includes_vat: row.includesVat,
        shipping_cost: row.shippingCost,
        handling_cost: row.handlingCost,
        effective_from: row.effectiveFrom,
        changed_by: row.changedBy,
      })),
      { onConflict: "account_id,sku,effective_from" }
    );
    if (historyError) throw historyError;
  }
}

/**
 * Save many SKU costs in one write. Report rebuild runs once for the whole set,
 * not once per SKU. Pass skipRecalc when the caller will refresh reports itself.
 */
export async function applyCogsVersions(
  supabase: SupabaseClient,
  accountId: string,
  inputs: ApplyCogsInput[],
  options?: { skipRecalc?: boolean }
) {
  if (inputs.length === 0) return 0;
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const writes: CostWrite[] = [];
  for (const input of inputs) {
    const normalizedSku = input.sku.replace(/\u00a0/g, " ").trim();
    const normalizedName = normalizeProductName(input.productName);
    if (!normalizedSku) throw new Error("SKU is required.");
    if (!input.mappingId && !normalizedName) throw new Error(`Product name is required for ${normalizedSku}.`);
    if (!input.effectiveFrom) throw new Error(`Effective from date is required for ${normalizedSku}.`);
    const mappingId = input.mappingId
      ? input.mappingId
      : await upsertProductAndMapping(supabase, accountId, normalizedSku, normalizedName);
    const canonicalMappingId = await canonicalMappingForCost(supabase, accountId, normalizedSku, mappingId);
    let shippingCost = Number(Math.max(0, input.shippingCost ?? 0).toFixed(2));
    let handlingCost = Number(Math.max(0, input.handlingCost ?? 0).toFixed(2));
    if (input.shippingCost === undefined || input.handlingCost === undefined) {
      const { data: existingCost } = await supabase
        .from("cogs")
        .select("shipping_cost, handling_cost")
        .eq("account_id", accountId)
        .eq("sku", normalizedSku)
        .maybeSingle();
      if (input.shippingCost === undefined) shippingCost = Number(existingCost?.shipping_cost || 0);
      if (input.handlingCost === undefined) handlingCost = Number(existingCost?.handling_cost || 0);
    }
    writes.push({
      sku: normalizedSku,
      skuMappingId: canonicalMappingId || null,
      unitCost: Number(input.unitCost.toFixed(2)),
      includesVat: input.includesVat,
      shippingCost,
      handlingCost,
      effectiveFrom: input.effectiveFrom,
      changedBy: user?.id || null,
    });
  }

  await persistCostWrites(supabase, accountId, writes);
  await Promise.all(
    writes.map((write) =>
      mirrorCostToLinkedSkus(supabase, accountId, write.sku, write.skuMappingId, {
        unitCost: write.unitCost,
        includesVat: write.includesVat,
        shippingCost: write.shippingCost,
        handlingCost: write.handlingCost,
        effectiveFrom: write.effectiveFrom,
        changedBy: write.changedBy,
      })
    )
  );
  if (options?.skipRecalc) return 0;
  const earliest = writes.map((write) => write.effectiveFrom).sort()[0];
  return recalculateReportsFromEffectiveDate(supabase, accountId, earliest);
}
