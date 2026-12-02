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
  effectiveFrom: string;
};

export type ApplyCogsInput = {
  productName: string;
  sku: string;
  unitCost: number;
  includesVat: boolean;
  effectiveFrom: string;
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
  const normalizedSku = sku.trim().toUpperCase();
  const normalizedName = normalizeProductName(productName);
  if (!normalizedName) throw new Error("Product name is required.");

  const { data: existingMapping } = await supabase
    .from("sku_mappings")
    .select("id, sku_catalog_id")
    .eq("account_id", accountId)
    .eq("amazon_sku", normalizedSku)
    .maybeSingle();

  if (existingMapping?.id && existingMapping?.sku_catalog_id) {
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
    .eq("amazon_sku", normalizedSku)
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
    .select("vat_rate")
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
  const normalizedSku = input.sku.trim().toUpperCase();
  const normalizedName = normalizeProductName(input.productName);
  if (!normalizedSku) throw new Error("SKU is required.");
  if (!normalizedName) throw new Error("Product name is required.");
  if (!input.effectiveFrom) throw new Error("Effective from date is required.");
  const mappingId = await upsertProductAndMapping(supabase, accountId, normalizedSku, normalizedName);

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { error: cogsError } = await supabase.from("cogs").upsert(
    {
      account_id: accountId,
      sku: normalizedSku,
      sku_mapping_id: mappingId || null,
      unit_cost: Number(input.unitCost.toFixed(2)),
      includes_vat: input.includesVat,
      effective_from: input.effectiveFrom,
    },
    { onConflict: "account_id,sku" }
  );
  if (cogsError) throw cogsError;

  const { error: historyError } = await supabase.from("cogs_history").upsert(
    {
      account_id: accountId,
      sku: normalizedSku,
      unit_cost: Number(input.unitCost.toFixed(2)),
      includes_vat: input.includesVat,
      effective_from: input.effectiveFrom,
      changed_by: user?.id || null,
    },
    { onConflict: "account_id,sku,effective_from" }
  );
  if (historyError) throw historyError;

  if (options?.skipRecalc) return 0;
  return recalculateReportsFromEffectiveDate(supabase, accountId, input.effectiveFrom);
}
