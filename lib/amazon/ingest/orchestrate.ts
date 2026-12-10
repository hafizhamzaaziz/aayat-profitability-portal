/**
 * Amazon SP-API → portal report ingestion orchestrator.
 *
 * Flow:
 *   1. Pull every FinancialEvent posted between `from` and `to` via SP-API.
 *   2. Map each event into Amazon-CSV-shaped row objects (`finance-mapper`).
 *   3. Group rows by calendar month: Order rows use PurchaseDate when known
 *      (Sellerboard / manual Date Range style); refunds & fees use PostedDate.
 *   4. For each month with data:
 *        a. UPSERT a `reports` row tagged source='sp_api'
 *        b. Replace its transactions (idempotent re-sync)
 *        c. Run the same pure-function P&L pipeline the manual upload uses
 *           (computeAmazonPnl → deriveTotals → computePerSku)
 *        d. Persist summary totals + breakdown + per-SKU rows
 *
 *   Coexistence: manual + sp_api reports for the same (account, period) live
 *   side-by-side thanks to the relaxed unique constraint
 *   `(account_id, period_start, period_end, platform, source)`. The reports
 *   list shows a source badge so users can pick which one to download/email.
 *
 *   We deliberately DO NOT touch ads_meta/ad_spend here — advertising is a
 *   separate report upload, and SP-API's ProductAdsPaymentEvent only carries
 *   account-level totals (no per-SKU breakdown). Users can still attach an
 *   ads CSV to a sp_api report from the Reports workbench.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadSpApiClient, updateSyncStatus } from "../credentials";
import { mapFinancialEvents, CSV_HEADER_ORDER, type CsvRow, type MapStats } from "./finance-mapper";
import { stampPurchaseDatesOnRows } from "./purchase-dates";
import { buildDeferredOrderEstimates, stripSupersededEstimateRows } from "./deferred-orders";
import { buildBridgedCogsLookup } from "@/lib/reports/cogs-lookup";

async function refreshOrderDatedInventory(input: {
  supabase: SupabaseClient;
  accountId: string;
  from: string;
  to: string;
  refreshFactsFromFinance: boolean;
  warnings: string[];
}): Promise<void> {
  const { supabase, accountId, from, to, warnings } = input;
  if (input.refreshFactsFromFinance) {
    try {
      const { error: refreshError } = await supabase.rpc("refresh_inventory_sales_facts", {
        p_account_id: accountId,
      });
      if (refreshError) {
        warnings.push(`Inventory sales facts refresh failed: ${refreshError.message}`);
      } else {
        try {
          const { syncAmazonDailySalesFromFacts } = await import("@/lib/inventory/sync-amazon-daily-sales");
          await syncAmazonDailySalesFromFacts(supabase, accountId, { from, to });
        } catch (err) {
          warnings.push(
            `Amazon Daily Sales sync skipped: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    } catch (err) {
      warnings.push(
        `Inventory sales facts refresh failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  try {
    const { syncAmazonInventorySalesFromOrders } = await import("./orders-sales");
    const today = new Date().toISOString().slice(0, 10);
    const overlayTo = to < today ? to : today;
    const overlayFromDate = new Date(`${overlayTo}T00:00:00Z`);
    overlayFromDate.setUTCDate(overlayFromDate.getUTCDate() - 6);
    let overlayFrom = overlayFromDate.toISOString().slice(0, 10);
    if (overlayFrom < from) overlayFrom = from;
    if (overlayFrom <= overlayTo) {
      const ordersResult = await syncAmazonInventorySalesFromOrders({
        supabase,
        accountId,
        from: overlayFrom,
        to: overlayTo,
      });
      warnings.push(
        `Orders API inventory overlay ${overlayFrom}→${overlayTo}: ${ordersResult.orders} orders, ${ordersResult.factRows} fact rows.`
      );
    }
  } catch (err) {
    warnings.push(
      `Orders API inventory overlay skipped: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // Live FBA stock (needs the Amazon Fulfillment role; 403 until granted).
  try {
    const { syncFbaInventory } = await import("./fba-inventory");
    const fba = await syncFbaInventory({ supabase, accountId });
    warnings.push(
      fba.ok ? `FBA inventory snapshot: ${fba.skus} SKUs.` : `FBA inventory snapshot skipped: ${fba.error}`
    );
  } catch (err) {
    warnings.push(`FBA inventory snapshot skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}
import { computeAmazonPnl, deriveTotals, applyAdReportOverride } from "@/lib/reports/amazon-pnl";
import { adReportFromRows } from "@/lib/reports/ad-report";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import type { AdReport, SkuLine } from "@/lib/reports/types";
import { AMAZON_METHODOLOGY_ID } from "@/lib/reports/methodology";
import { computePerSku } from "@/lib/reports/per-sku";
import { computeExpenseTotals } from "@/lib/reports/expense-totals";
import {
  computeExpenseOccurrencesForPeriod,
  type ExpenseLedgerRow,
} from "@/lib/reports/expense-ledger";

const TX_INSERT_CHUNK = 400;

export type SyncOptions = {
  from: string; // YYYY-MM-DD (inclusive)
  to: string;   // YYYY-MM-DD (inclusive)
  marketplaceIds?: string[];
  /**
   * When false, skip Orders-API Deferred estimates (used for Finance-only
   * chunks so long months do not time out). Default true.
   */
  includeDeferred?: boolean;
  /**
   * Skip Finance pull; only merge Deferred estimates into existing sp_api
   * month reports for [from, to]. Used as a final pass after chunked sync.
   */
  deferredOnly?: boolean;
};

export type SyncReportResult = {
  reportId: string;
  periodStart: string; // YYYY-MM-DD
  periodEnd: string;
  rowsInserted: number;
  netProfit: number;
  outputVat: number;
  inputVat: number;
};

export type SyncResult = {
  ok: true;
  range: { from: string; to: string };
  totalEvents: number;
  totalRows: number;
  reports: SyncReportResult[];
  mapStats: MapStats;
  unmappedEventListNote?: string;
  warnings: string[];
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extra Finance PostedDate days past `options.to` so late-settling orders still land in their PurchaseDate month. */
const LATE_POSTING_GRACE_DAYS = 14;
/** Shorter grace on Finance-only UI chunks — Hobby functions hard-stop ~60s. */
const LATE_POSTING_GRACE_DAYS_CHUNK = 5;
/** Orders-API getOrders batches (×50 ids, ~2.5s pause) allowed on Finance-only chunks. */
const PURCHASE_DATE_BATCHES_CHUNK = 4;

function monthBucket(dateIso: string): { key: string; start: string; end: string } {
  const [y, m] = dateIso.split("-");
  const year = Number(y);
  const month = Number(m);
  const start = `${y}-${m}-01`;
  // Last day of month: day 0 of next month is the last day of current
  const lastDate = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const end = `${y}-${m}-${String(lastDate).padStart(2, "0")}`;
  return { key: `${y}-${m}`, start, end };
}

function addUtcDays(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`) + days * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.slice(0, 10));
}

/**
 * Calendar date used for month bucketing + stored transaction_date.
 * Order rows with a stamped PurchaseDate follow order-placed dating
 * (Sellerboard / manual Date Range). Everything else keeps Finance PostedDate.
 */
function pnlDateForRow(row: CsvRow): string | null {
  const type = String(row.type || "")
    .trim()
    .toLowerCase();
  if (type === "order") {
    const purchase = String(row["purchase date"] || "").slice(0, 10);
    if (isIsoDate(purchase)) return purchase;
  }
  const posted = String(row.__posted_date || "").slice(0, 10);
  return isIsoDate(posted) ? posted : null;
}

function chunkDateRange(fromIso: string, toIso: string, days: number): Array<[string, string]> {
  const chunks: Array<[string, string]> = [];
  const start = new Date(`${fromIso}T00:00:00Z`).getTime();
  // Amazon rejects any postedBefore that is later than ~"now". Cap our window
  // at 5 minutes ago to give the API clock-skew headroom; otherwise picking
  // today as the "to" date will fail with "Date is not valid, should be no
  // later than 2 minutes from now".
  const requested = new Date(`${toIso}T23:59:59Z`).getTime();
  const safeMax = Date.now() - 5 * 60 * 1000;
  const end = Math.min(requested, safeMax);
  if (end < start) return chunks;
  const stepMs = days * 24 * 60 * 60 * 1000;
  for (let cursor = start; cursor <= end; cursor += stepMs) {
    const chunkStart = new Date(cursor).toISOString();
    const chunkEnd = new Date(Math.min(cursor + stepMs - 1000, end)).toISOString();
    chunks.push([chunkStart, chunkEnd]);
  }
  return chunks;
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

type StoredTxRow = {
  amazon_event_id: string | null;
  transaction_date: string | null;
  sku: string | null;
  quantity: number | null;
  raw_row: Record<string, unknown> | null;
};

/** Rebuild CsvRow objects from an existing sp_api month report's transactions. */
async function loadExistingSpApiMonthRows(input: {
  supabase: SupabaseClient;
  accountId: string;
  periodStart: string;
  periodEnd: string;
}): Promise<CsvRow[]> {
  const { supabase, accountId, periodStart, periodEnd } = input;
  const { data: existing } = await supabase
    .from("reports")
    .select("id")
    .eq("account_id", accountId)
    .eq("period_start", periodStart)
    .eq("period_end", periodEnd)
    .eq("platform", "amazon")
    .eq("source", "sp_api")
    .maybeSingle();
  if (!existing?.id) return [];

  const { data: txRows, error } = await fetchAllRows<StoredTxRow>((from, to) =>
    supabase
      .from("report_transactions")
      .select("amazon_event_id, transaction_date, sku, quantity, raw_row")
      .eq("report_id", String(existing.id))
      .order("amazon_event_id", { ascending: true })
      .range(from, to)
  );
  if (error) throw new Error(`Failed to load existing SP-API transactions: ${error.message}`);

  return (txRows || []).map((tx) => {
    const raw = { ...((tx.raw_row || {}) as Record<string, string | number | null>) };
    const postedFromRaw = String(raw["posted date"] || "").slice(0, 10);
    const txDate = String(tx.transaction_date || "").slice(0, 10);
    // Prefer audited Finance PostedDate when present. Do NOT invent "purchase date"
    // from transaction_date — that used to fake order-dating with PostedDate and
    // skip the Orders-API stamp on re-sync.
    const posted = isIsoDate(postedFromRaw) ? postedFromRaw : txDate;
    return {
      ...raw,
      __amazon_event_id: String(tx.amazon_event_id || ""),
      __posted_date: posted,
      __sku: tx.sku == null ? null : String(tx.sku),
      __quantity: tx.quantity == null ? null : Number(tx.quantity),
    } as CsvRow;
  });
}

/**
 * Keep existing month rows outside [replaceFrom, replaceTo], then overlay
 * incoming rows for that window (deduped by amazon_event_id).
 */
function mergePartialMonthRows(input: {
  existing: CsvRow[];
  incoming: CsvRow[];
  replaceFrom: string;
  replaceTo: string;
}): CsvRow[] {
  const { existing, incoming, replaceFrom, replaceTo } = input;
  const kept = existing.filter((row) => {
    const d = String(row.__posted_date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return true;
    return d < replaceFrom || d > replaceTo;
  });
  const byId = new Map<string, CsvRow>();
  for (const row of kept) {
    const id = String(row.__amazon_event_id || "");
    if (id) byId.set(id, row);
    else byId.set(`kept:${byId.size}`, row);
  }
  for (const row of incoming) {
    const id = String(row.__amazon_event_id || "");
    if (id) byId.set(id, row);
    else byId.set(`in:${byId.size}`, row);
  }
  return Array.from(byId.values());
}

// ---------------------------------------------------------------------------
// Step 1: pull all financial events from SP-API (paginated, chunked, throttled)
// ---------------------------------------------------------------------------

async function pullAllEvents(
  accountId: string,
  opts: SyncOptions
): Promise<{ rows: CsvRow[]; stats: MapStats; totalApiCalls: number }> {
  const { client } = await loadSpApiClient(accountId);
  const allRows: CsvRow[] = [];
  const aggStats: MapStats = {
    shipment: 0,
    refund: 0,
    guaranteeClaim: 0,
    chargeback: 0,
    serviceFee: 0,
    serviceFeeSkipped: 0,
    adjustment: 0,
    retrocharge: 0,
    productAdsIngested: 0,
    unknownLists: [],
  };
  let totalApiCalls = 0;

  // Chunk into 14-day windows. listFinancialEvents accepts up to 60 days but
  // smaller windows keep individual responses snappy and let us stream
  // progress in future. Vercel function timeout is the real constraint.
  const chunks = chunkDateRange(opts.from, opts.to, 14);

  for (const [postedAfter, postedBefore] of chunks) {
    let nextToken: string | undefined;
    do {
      totalApiCalls += 1;
      const resp = await client.listFinancialEvents({
        postedAfter,
        postedBefore,
        maxResultsPerPage: 100,
        nextToken,
      });
      const { rows, stats } = mapFinancialEvents(resp.payload?.FinancialEvents);
      allRows.push(...rows);
      aggStats.shipment += stats.shipment;
      aggStats.refund += stats.refund;
      aggStats.guaranteeClaim += stats.guaranteeClaim;
      aggStats.chargeback += stats.chargeback;
      aggStats.serviceFee += stats.serviceFee;
      aggStats.serviceFeeSkipped += stats.serviceFeeSkipped;
      aggStats.adjustment += stats.adjustment;
      aggStats.retrocharge += stats.retrocharge;
      aggStats.productAdsIngested += stats.productAdsIngested;
      for (const u of stats.unknownLists) {
        if (!aggStats.unknownLists.includes(u)) aggStats.unknownLists.push(u);
      }
      nextToken = resp.payload?.NextToken;
      // Token-bucket throttle: SP-API Finance is 0.5 req/sec burst 30. A
      // 600ms pause between paged calls keeps us safely under the limit.
      if (nextToken) await sleep(600);
    } while (nextToken);
  }

  return { rows: allRows, stats: aggStats, totalApiCalls };
}

// ---------------------------------------------------------------------------
// Step 2: build AOA (array-of-arrays) the P&L engine expects
// ---------------------------------------------------------------------------

function buildAoaForMonth(monthRows: CsvRow[]): unknown[][] {
  // Header row as the first row, then one row per CsvRow with values in the
  // canonical column order. Matches the shape `computeAmazonPnl` produces
  // when reading a downloadable Amazon CSV.
  const header = CSV_HEADER_ORDER as string[];
  const data = monthRows.map((r) => header.map((col) => (r as Record<string, unknown>)[col] ?? ""));
  return [header, ...data];
}

// ---------------------------------------------------------------------------
// Step 3: ingest one month — upsert report, replace transactions, write P&L
// ---------------------------------------------------------------------------

async function ingestMonth(input: {
  supabase: SupabaseClient;
  accountId: string;
  vatRatePct: number;
  cogsVatReclaimPct: number;
  bucketStart: string;
  bucketEnd: string;
  rows: CsvRow[];
  cogsLookup: Awaited<ReturnType<typeof buildBridgedCogsLookup>>;
  /** When false, keep existing report_transactions and only refresh totals + per-SKU. */
  replaceTransactions?: boolean;
}): Promise<SyncReportResult> {
  const { supabase, accountId, vatRatePct, cogsVatReclaimPct, bucketStart, bucketEnd, rows, cogsLookup } = input;
  const replaceTransactions = input.replaceTransactions !== false;

  // Reuse an existing SP-API report id so attached ads CSV / Ads-API rows survive re-sync.
  const { data: existing } = await supabase
    .from("reports")
    .select("id, breakdown, cogs_vat_reclaim_pct")
    .eq("account_id", accountId)
    .eq("period_start", bucketStart)
    .eq("period_end", bucketEnd)
    .eq("platform", "amazon")
    .eq("source", "sp_api")
    .maybeSingle();

  let adReport: AdReport | null = null;
  if (existing?.id) {
    const { data: adSpendRows } = await fetchAllRows<{ sku: string | null; spend_exvat: number }>(
      (from, to) =>
        supabase
          .from("report_ad_spend")
          .select("sku, spend_exvat")
          .eq("report_id", String(existing.id))
          .order("sku", { ascending: true })
          .range(from, to),
    );
    if (adSpendRows && adSpendRows.length > 0) {
      adReport = adReportFromRows({
        rows: adSpendRows.map((r) => ({
          sku: r.sku,
          spend_exvat: Number(r.spend_exvat || 0),
        })),
        sourceFilename: "attached-ads",
      });
    }
  }

  const aoa = buildAoaForMonth(rows);
  const pnl = computeAmazonPnl(aoa, { vatRatePct });
  if (adReport) applyAdReportOverride(pnl, adReport.totalSpend, vatRatePct);

  const totals = deriveTotals({
    pnl,
    cogsLookup,
    vatRatePct,
    defaultDateIso: bucketStart,
    cogsVatReclaimPct,
  });

  const { lines: skuLines } = computePerSku({
    pnl,
    cogsLookup,
    vatRatePct,
    defaultDateIso: bucketStart,
    adReport,
  });

  // Compute summary fields the existing UI/PDF code already reads from.
  const settlementNet = totals.netSales + totals.fbaReimbursements + totals.totalAmazonFeesExvat;
  const outputVat = totals.outputVatPayableToHmrc;
  const inputVatFees = totals.totalInputVatAmazonFees;
  const purchaseCost = -totals.cogs;
  const shippingCost = -totals.shipping;
  const handlingCost = -totals.handling;

  // External expenses: load any recurring/one-time expenses that fall in
  // this period and net them off so the totals match the manual flow.
  // (We load these regardless of whether the report already existed, so a
  // fresh sp_api report still includes them.)
  let expensesNet = 0;
  let expensesVat = 0;
  const { data: expenseRows } = await fetchAllRows<ExpenseLedgerRow>((from, to) =>
    supabase
      .from("expense_ledger")
      .select(
        "id, account_id, description, expense_date, amount, includes_vat, marketplace, expense_type, recurring_end_date"
      )
      .eq("account_id", accountId)
      .lte("expense_date", bucketEnd)
      .or(`recurring_end_date.is.null,recurring_end_date.gte.${bucketStart}`)
      .order("expense_date", { ascending: true })
      .range(from, to)
  );
  const occurrences = computeExpenseOccurrencesForPeriod({
    rows: (expenseRows || []) as ExpenseLedgerRow[],
    platform: "amazon",
    periodStart: bucketStart,
    periodEnd: bucketEnd,
  });
  if (occurrences.length > 0) {
    const e = computeExpenseTotals(
      occurrences.map((o) => ({ amount: Number(o.amount || 0), includes_vat: Boolean(o.includes_vat) })),
      vatRatePct
    );
    expensesNet = e.net;
    expensesVat = e.vat;
  }
  const inputVatPurchases = totals.inputVatCogs + expensesVat;
  const inputVat = inputVatFees + inputVatPurchases;
  const netProfit = settlementNet - purchaseCost - shippingCost - handlingCost - expensesNet;
  const settlementValue = settlementNet + outputVat - inputVatFees;
  const totalFeesAbs =
    Math.abs(totals.sellingFeesExvat) +
    Math.abs(totals.fbaFeesExvat) +
    Math.abs(totals.otherTxFeesExvat) +
    Math.abs(totals.fbaInventoryFeesExvat) +
    Math.abs(totals.deliveryServicesExvat) +
    Math.abs(totals.subscriptionExvat) +
    Math.abs(totals.advertisingExvat);

  const productSalesLine = pnl.productSalesPositive;
  const refundsLine = pnl.productSalesRefunds;
  const adjustmentsLine = totals.fbaReimbursements + pnl.postageCredits + pnl.promotionalRebates;
  const serviceFeesLine = totals.subscriptionExvat + totals.advertisingExvat;

  const breakdown = {
    ...((existing?.breakdown as Record<string, unknown>) || {}),
    platform: "amazon" as const,
    summaryLines: [
      { label: "Product Sales", value: Number(productSalesLine.toFixed(2)) },
      { label: "Refunds on Sales", value: Number(refundsLine.toFixed(2)) },
      { label: "Adjustments & Credits", value: Number(adjustmentsLine.toFixed(2)) },
      { label: "Selling Fees", value: totals.sellingFeesExvat },
      { label: "FBA Fees", value: totals.fbaFeesExvat },
      { label: "FBA Inventory Fee", value: totals.fbaInventoryFeesExvat },
      { label: "Other Transaction Fees", value: totals.otherTxFeesExvat },
      { label: "Delivery Services", value: totals.deliveryServicesExvat },
      { label: "Service Fees", value: Number(serviceFeesLine.toFixed(2)) },
    ],
    settlementLabel: "Net Amazon Settlement",
    settlementValue: Number(settlementValue.toFixed(2)),
    transferLabel: "Transfers to Bank",
    transferValue: totals.bankTransfers,
    pnl: {
      settlementNet: Number(settlementNet.toFixed(2)),
      purchaseCost: Number(purchaseCost.toFixed(2)),
      shippingCost: Number(shippingCost.toFixed(2)),
      handlingCost: Number(handlingCost.toFixed(2)),
      netProfit: Number(netProfit.toFixed(2)),
    },
    vat: {
      outputVat: Number(outputVat.toFixed(2)),
      inputVatFees: Number(inputVatFees.toFixed(2)),
      inputVatPurchases: Number(inputVatPurchases.toFixed(2)),
      finalVat: Number((outputVat - inputVat).toFixed(2)),
    },
    methodologyId: AMAZON_METHODOLOGY_ID,
    ...(pnl.salesVatNote
      ? {
          warnings: [
            ...((Array.isArray((existing?.breakdown as { warnings?: unknown } | null)?.warnings)
              ? ((existing?.breakdown as { warnings: unknown[] }).warnings || [])
              : []
            ).map((w) => String(w)).filter((w) => w && !w.startsWith("Sales VAT:"))),
            pnl.salesVatNote,
          ],
        }
      : {}),
    sourceMeta: {
      source: "sp_api",
      syncedAt: new Date().toISOString(),
      rowsIngested: rows.length,
    },
    perSkuRollup: {
      marketplaceNetProfitSum: Number(totals.operatingProfit.toFixed(2)),
      externalExpensesNet: Number(expensesNet.toFixed(2)),
    },
    ...(((existing?.breakdown || {}) as Record<string, unknown>).adSource
      ? { adSource: ((existing?.breakdown || {}) as Record<string, unknown>).adSource }
      : {}),
  };

  const reportPayload = {
    account_id: accountId,
    period_start: bucketStart,
    period_end: bucketEnd,
    platform: "amazon" as const,
    source: "sp_api" as const,
    gross_sales: Number(settlementValue.toFixed(2)),
    total_cogs: Number(purchaseCost.toFixed(2)),
    total_fees: Number(totalFeesAbs.toFixed(2)),
    output_vat: Number(outputVat.toFixed(2)),
    input_vat: Number(inputVat.toFixed(2)),
    net_profit: Number(netProfit.toFixed(2)),
    breakdown,
    cogs_vat_reclaim_pct: Number(cogsVatReclaimPct.toFixed(2)),
    updated_at: new Date().toISOString(),
  };

  const upsertResult = await supabase
    .from("reports")
    .upsert(reportPayload, {
      onConflict: "account_id,period_start,period_end,platform,source",
    })
    .select("id")
    .single();
  if (upsertResult.error) throw upsertResult.error;
  const reportId = upsertResult.data.id as string;

  // ---- Replace transactions (idempotent re-sync) -------------------------
  // Wipe everything for this report, then insert fresh. Keeping the old rows
  // and merging on amazon_event_id would be marginally faster but adds a lot
  // of edge cases — clean replace is much easier to reason about.
  // Finalize ticks set replaceTransactions=false so large months do not
  // rewrite tens of thousands of rows just to refresh P&L totals.
  if (replaceTransactions) {
    const { error: clearTxError } = await supabase
      .from("report_transactions")
      .delete()
      .eq("report_id", reportId);
    if (clearTxError) throw clearTxError;

    const txPayload = rows.map((r) => {
      const { __amazon_event_id, __posted_date, __sku, __quantity, ...rawRow } = r;
      const pnlDate = pnlDateForRow(r) || __posted_date;
      return {
        report_id: reportId,
        account_id: accountId,
        platform: "amazon" as const,
        transaction_date: pnlDate,
        sku: __sku,
        quantity: __quantity,
        raw_row: rawRow,
        source: "sp_api" as const,
        amazon_event_id: __amazon_event_id,
      };
    });

    for (let i = 0; i < txPayload.length; i += TX_INSERT_CHUNK) {
      const chunk = txPayload.slice(i, i + TX_INSERT_CHUNK);
      const { error: txError } = await supabase.from("report_transactions").insert(chunk);
      if (txError) throw txError;
    }
  }

  // ---- Replace per-SKU breakdown ------------------------------------------
  await supabase.from("report_sku_breakdowns").delete().eq("report_id", reportId);

  const skuPayload = skuLines.map((line: SkuLine) => ({
    report_id: reportId,
    account_id: accountId,
    sku: line.sku,
    description: line.description || null,
    units: line.units,
    refund_units: line.refundUnits,
    product_sales: line.productSales,
    postage_credits: line.postageCredits,
    promo_rebates: line.promoRebates,
    net_sales: line.netSales,
    cogs: line.cogs,
    shipping_cost: line.shippingCost,
    handling_cost: line.handlingCost,
    selling_fees_exvat: line.sellingFeesExvat,
    fba_fees_exvat: line.fbaFeesExvat,
    other_tx_fees_exvat: line.otherTxFeesExvat,
    delivery_services_exvat: line.deliveryServicesExvat,
    advertising_alloc: line.advertisingAlloc,
    fba_inventory_alloc: line.fbaInventoryAlloc,
    subscription_alloc: line.subscriptionAlloc,
    deal_fees_alloc: line.dealFeesAlloc,
    fba_reimbursements: line.fbaReimbursements,
    output_vat:
      line.outputVatProduct + line.outputVatShipping + line.outputVatGiftwrap + line.outputVatPromo,
    marketplace_withheld_vat: line.marketplaceWithheldVat,
    retrocharge_vat: line.retrochargeVat,
    net_profit: line.netProfit,
    cost_known: line.costKnown,
    ad_only: line.adOnly,
  }));
  const SKU_CHUNK = 400;
  for (let i = 0; i < skuPayload.length; i += SKU_CHUNK) {
    const chunk = skuPayload.slice(i, i + SKU_CHUNK);
    if (chunk.length) {
      const { error: skuError } = await supabase.from("report_sku_breakdowns").insert(chunk);
      if (skuError) throw skuError;
    }
  }

  return {
    reportId,
    periodStart: bucketStart,
    periodEnd: bucketEnd,
    rowsInserted: rows.length,
    netProfit: Number(netProfit.toFixed(2)),
    outputVat: Number(outputVat.toFixed(2)),
    inputVat: Number(inputVat.toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// Deferred-only pass (after chunked Finance sync)
// ---------------------------------------------------------------------------

async function syncDeferredEstimatesOnly(input: {
  supabase: SupabaseClient;
  accountId: string;
  vatRatePct: number;
  cogsVatReclaimPct: number;
  options: SyncOptions;
  warnings: string[];
}): Promise<SyncResult> {
  const { supabase, accountId, vatRatePct, cogsVatReclaimPct, options, warnings } = input;
  const emptyStats: MapStats = {
    shipment: 0,
    refund: 0,
    guaranteeClaim: 0,
    chargeback: 0,
    serviceFee: 0,
    serviceFeeSkipped: 0,
    adjustment: 0,
    retrocharge: 0,
    productAdsIngested: 0,
    unknownLists: [],
  };

  const { client, marketplaceIds } = await loadSpApiClient(accountId);

  // Collect order IDs already present on sp_api month reports in range.
  const { data: reports } = await supabase
    .from("reports")
    .select("id, period_start, period_end")
    .eq("account_id", accountId)
    .eq("platform", "amazon")
    .eq("source", "sp_api")
    .lte("period_start", options.to)
    .gte("period_end", options.from);
  const financeOrderIds = new Set<string>();
  const monthExisting = new Map<string, { start: string; end: string; rows: CsvRow[] }>();
  for (const report of reports || []) {
    const start = String(report.period_start);
    const end = String(report.period_end);
    const key = start.slice(0, 7);
    const existing = await loadExistingSpApiMonthRows({
      supabase,
      accountId,
      periodStart: start,
      periodEnd: end,
    });
    monthExisting.set(key, { start, end, rows: existing });
    for (const row of existing) {
      const type = String(row.type || "")
        .trim()
        .toLowerCase();
      if (type !== "order") continue;
      if (String(row.__amazon_event_id || "").startsWith("Estimate:")) continue;
      const oid = String(row["order id"] || "").trim();
      if (oid) financeOrderIds.add(oid);
    }
  }

  const deferred = await buildDeferredOrderEstimates({
    client,
    marketplaceIds,
    from: options.from,
    to: options.to,
    financeOrderIds,
  });
  if (deferred.estimateRows === 0) {
    warnings.push(
      `Deferred-only pass: scanned ${deferred.listedOrders} Orders-API order(s); none missing from Finance.`
    );
    await updateSyncStatus(accountId, { ok: true, financeSyncedThrough: options.to });
    return {
      ok: true,
      range: { from: options.from, to: options.to },
      totalEvents: 0,
      totalRows: 0,
      reports: [],
      mapStats: emptyStats,
      warnings,
    };
  }
  warnings.push(
    `Deferred-only pass: ${deferred.missingOrders} order(s) / ${deferred.estimateRows} line(s) ≈ £${deferred.productSalesExVat.toFixed(2)} ex-VAT.`
  );

  const buckets = new Map<string, { start: string; end: string; rows: CsvRow[] }>();
  for (const row of deferred.rows) {
    const date = pnlDateForRow(row) || options.to;
    const b = monthBucket(date);
    if (b.end < options.from || b.start > options.to) continue;
    if (!buckets.has(b.key)) {
      const existing = monthExisting.get(b.key);
      buckets.set(b.key, {
        start: b.start,
        end: b.end,
        rows: existing ? [...existing.rows] : [],
      });
    }
    buckets.get(b.key)!.rows.push(row);
  }

  const cogsLookup = await buildBridgedCogsLookup(supabase, accountId);
  const reportResults: SyncReportResult[] = [];
  for (const [monthKey, bucket] of Array.from(buckets.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const rowsForIngest = stripSupersededEstimateRows(bucket.rows);
    const result = await ingestMonth({
      supabase,
      accountId,
      vatRatePct,
      cogsVatReclaimPct,
      bucketStart: bucket.start,
      bucketEnd: bucket.end,
      rows: rowsForIngest,
      cogsLookup,
    });
    reportResults.push(result);
    warnings.push(`Deferred merge into ${monthKey}: ${rowsForIngest.length} rows.`);
  }

  // Keep Deferred-only passes lean (no Orders overlay / FBA snapshot) so
  // chunked UI syncs finish inside Hobby's ~60s limit.
  try {
    const { error: refreshError } = await supabase.rpc("refresh_inventory_sales_facts", {
      p_account_id: accountId,
    });
    if (refreshError) warnings.push(`Inventory sales facts refresh failed: ${refreshError.message}`);
  } catch (err) {
    warnings.push(
      `Inventory sales facts refresh failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  await updateSyncStatus(accountId, { ok: true, financeSyncedThrough: options.to });
  return {
    ok: true,
    range: { from: options.from, to: options.to },
    totalEvents: deferred.missingOrders,
    totalRows: deferred.estimateRows,
    reports: reportResults,
    mapStats: emptyStats,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Top-level entry point
// ---------------------------------------------------------------------------

export async function syncAmazonFinanceData(input: {
  supabase: SupabaseClient;
  accountId: string;
  vatRatePct: number;
  cogsVatReclaimPct: number;
  options: SyncOptions;
}): Promise<SyncResult> {
  const { supabase, accountId, vatRatePct, cogsVatReclaimPct, options } = input;
  const warnings: string[] = [];
  const includeDeferred = options.includeDeferred !== false;

  if (options.deferredOnly) {
    return syncDeferredEstimatesOnly({
      supabase,
      accountId,
      vatRatePct,
      cogsVatReclaimPct,
      options,
      warnings,
    });
  }

  let rows: CsvRow[] = [];
  let mapStats: MapStats;
  // Finance-only UI chunks use a shorter grace window so Hobby ~60s functions
  // stay under the limit (14d chunk + 14d grace was pulling ~28 days per call).
  const graceDays = includeDeferred ? LATE_POSTING_GRACE_DAYS : LATE_POSTING_GRACE_DAYS_CHUNK;
  const pullTo = addUtcDays(options.to, graceDays);
  try {
    const pulled = await pullAllEvents(accountId, { ...options, to: pullTo });
    rows = pulled.rows;
    mapStats = pulled.stats;
    if (pullTo > options.to) {
      warnings.push(
        `Finance pull extended to ${pullTo} (+${graceDays}d grace) so late-posting orders can still attribute to ${options.from}→${options.to} by purchase date.`
      );
    }
  } catch (err) {
    await updateSyncStatus(accountId, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  if (rows.length === 0) {
    warnings.push("No financial events were returned by SP-API in this date range.");
  }
  if (mapStats.serviceFeeSkipped > 0) {
    warnings.push(
      `Skipped ${mapStats.serviceFeeSkipped} advertising Service Fee event(s) from Finance (Cost of Advertising). Those belong on the Ads API sync so Total Fees will be lower than a manual Date Range CSV that includes PPC.`
    );
  }

  // Stamp customer PurchaseDate onto Order rows for order-dated P&L + inventory.
  // Failures are non-fatal — those rows fall back to Finance PostedDate.
  // Finance-only chunks cap Orders-API batches so we do not burn the whole
  // serverless budget after a heavy Finance pull.
  let spClient: Awaited<ReturnType<typeof loadSpApiClient>>["client"] | null = null;
  let spMarketplaceIds: string[] = [];
  try {
    const loaded = await loadSpApiClient(accountId);
    spClient = loaded.client;
    spMarketplaceIds = loaded.marketplaceIds;
    if (rows.length > 0) {
      const stamp = await stampPurchaseDatesOnRows({
        client: spClient,
        marketplaceIds: spMarketplaceIds,
        rows,
        maxBatches: includeDeferred ? undefined : PURCHASE_DATE_BATCHES_CHUNK,
      });
      if (stamp.stamped > 0) {
        warnings.push(
          `Stamped purchase date on ${stamp.stamped}/${stamp.orderRows} Order row(s) (${stamp.uniqueOrders} unique orders) for order-dated P&L.`
        );
      }
      if (stamp.remainingOrderIds > 0) {
        warnings.push(
          `Purchase-date enrichment deferred for ${stamp.remainingOrderIds} order(s) to stay inside the server time limit — later chunks / Deferred pass continue.`
        );
      } else if (stamp.missing > 0) {
        warnings.push(
          `${stamp.missing} Order row(s) could not be matched to an Orders-API PurchaseDate — those keep Finance PostedDate.`
        );
      }
    }
  } catch (err) {
    warnings.push(
      `Purchase-date enrichment skipped: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // Phase 2: Deferred estimates (skipped on Finance-only chunks to avoid timeouts).
  if (includeDeferred && spClient) {
    try {
      const financeOrderIds = new Set<string>();
      for (const r of rows) {
        const type = String(r.type || "")
          .trim()
          .toLowerCase();
        if (type !== "order") continue;
        if (String(r.__amazon_event_id || "").startsWith("Estimate:")) continue;
        const oid = String(r["order id"] || "").trim();
        if (oid) financeOrderIds.add(oid);
      }
      const deferred = await buildDeferredOrderEstimates({
        client: spClient,
        marketplaceIds: spMarketplaceIds,
        from: options.from,
        to: options.to,
        financeOrderIds,
      });
      if (deferred.estimateRows > 0) {
        rows.push(...deferred.rows);
        warnings.push(
          `Deferred estimates: ${deferred.missingOrders} order(s) / ${deferred.estimateRows} line(s) not yet in Finance (≈ £${deferred.productSalesExVat.toFixed(2)} ex-VAT product sales). Replaced automatically when Finance posts.`
        );
      } else {
        warnings.push(
          `Deferred estimates: scanned ${deferred.listedOrders} Orders-API order(s); none missing from Finance.`
        );
      }
    } catch (err) {
      warnings.push(
        `Deferred order estimates skipped: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else if (!includeDeferred) {
    warnings.push("Deferred estimates skipped on this Finance chunk (final Deferred pass runs after all chunks).");
  }

  if (rows.length === 0) {
    if (includeDeferred) {
      await refreshOrderDatedInventory({
        supabase,
        accountId,
        from: options.from,
        to: options.to,
        refreshFactsFromFinance: false,
        warnings,
      });
    }
    await updateSyncStatus(accountId, { ok: true, financeSyncedThrough: options.to });
    return {
      ok: true,
      range: { from: options.from, to: options.to },
      totalEvents: 0,
      totalRows: 0,
      reports: [],
      mapStats,
      warnings,
    };
  }

  // Align Order row date/time with PurchaseDate so the P&L engine matches
  // manual Date Range / Sellerboard order-placed dating. Preserve original
  // Finance PostedDate on the row for audit.
  let orderDated = 0;
  for (const r of rows) {
    const type = String(r.type || "")
      .trim()
      .toLowerCase();
    if (type !== "order") continue;
    const purchase = String(r["purchase date"] || "").slice(0, 10);
    if (!isIsoDate(purchase)) continue;
    if (!r["posted date"] && r.__posted_date && !String(r.__amazon_event_id || "").startsWith("Estimate:")) {
      r["posted date"] = r.__posted_date;
    }
    r["date/time"] = `${purchase}T12:00:00Z`;
    orderDated += 1;
  }
  if (orderDated > 0) {
    warnings.push(`Order-dated ${orderDated} Order row(s) onto PurchaseDate for monthly P&L buckets.`);
  }

  // Bucket by PurchaseDate for Orders (when known), else Finance PostedDate.
  // Undated events fall back to the end of the requested reporting window.
  const buckets = new Map<string, { start: string; end: string; rows: CsvRow[] }>();
  const fallbackDate = options.to;
  let undated = 0;
  for (const r of rows) {
    if (!r.__posted_date) {
      undated += 1;
      r.__posted_date = fallbackDate;
      if (!r["date/time"]) {
        (r as Record<string, unknown>)["date/time"] = `${fallbackDate}T00:00:00Z`;
      }
    }
    const date = pnlDateForRow(r) || fallbackDate;
    const b = monthBucket(date);
    if (!buckets.has(b.key)) buckets.set(b.key, { start: b.start, end: b.end, rows: [] });
    buckets.get(b.key)!.rows.push(r);
  }
  if (undated > 0) {
    warnings.push(
      `${undated} event(s) had no PostedDate from Amazon — attributed to ${fallbackDate} (end of requested window).`
    );
  }

  const cogsLookup = await buildBridgedCogsLookup(supabase, accountId);

  const reportResults: SyncReportResult[] = [];
  for (const [monthKey, bucket] of Array.from(buckets.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    // Grace-window pulls can produce neighbouring months — only rebuild months
    // that overlap the caller's requested reporting range.
    if (bucket.end < options.from || bucket.start > options.to) continue;

    // Partial windows (e.g. client auto-chunks a 31-day month into 14-day
    // pulls) must merge with rows already stored for that calendar month.
    // A clean replace would wipe the half of the month that wasn't in this
    // request. Full-month coverage keeps the existing replace behaviour.
    const coversFullMonth = options.from <= bucket.start && options.to >= bucket.end;
    let rowsForIngest = bucket.rows;
    if (!coversFullMonth) {
      const existingRows = await loadExistingSpApiMonthRows({
        supabase,
        accountId,
        periodStart: bucket.start,
        periodEnd: bucket.end,
      });
      if (existingRows.length > 0) {
        const before = existingRows.length;
        rowsForIngest = mergePartialMonthRows({
          existing: existingRows,
          incoming: bucket.rows,
          replaceFrom: options.from,
          replaceTo: options.to,
        });
        warnings.push(
          `Merged ${options.from}→${options.to} into ${monthKey}: kept ${before} existing row(s), now ${rowsForIngest.length} total.`
        );
      }
    }

    // Prefer real Finance Order rows over Deferred Estimates for the same order id.
    const beforeStrip = rowsForIngest.length;
    rowsForIngest = stripSupersededEstimateRows(rowsForIngest);
    if (rowsForIngest.length < beforeStrip) {
      warnings.push(
        `Dropped ${beforeStrip - rowsForIngest.length} Deferred estimate row(s) in ${monthKey} superseded by Finance.`
      );
    }

    const result = await ingestMonth({
      supabase,
      accountId,
      vatRatePct,
      cogsVatReclaimPct,
      bucketStart: bucket.start,
      bucketEnd: bucket.end,
      rows: rowsForIngest,
      cogsLookup,
    });
    reportResults.push(result);
  }

  if (mapStats.unknownLists.length > 0) {
    warnings.push(`Unmapped event lists encountered (events skipped): ${mapStats.unknownLists.join(", ")}`);
  }
  if (mapStats.productAdsIngested > 0) {
    warnings.push(
      `Ingested ${mapStats.productAdsIngested} ad-payment event(s) as placeholder PPC spend — upload the Ads CSV to replace with per-SKU detail.`
    );
  }

  await updateSyncStatus(accountId, { ok: true, financeSyncedThrough: options.to });

  // Inventory overlay + FBA snapshot are too heavy for Finance-only chunks on
  // Hobby (~60s). Run them on full syncs / Deferred-only final passes instead.
  if (includeDeferred) {
    await refreshOrderDatedInventory({
      supabase,
      accountId,
      from: options.from,
      to: options.to,
      refreshFactsFromFinance: true,
      warnings,
    });
  } else {
    try {
      const { error: refreshError } = await supabase.rpc("refresh_inventory_sales_facts", {
        p_account_id: accountId,
      });
      if (refreshError) {
        warnings.push(`Inventory sales facts refresh failed: ${refreshError.message}`);
      }
    } catch (err) {
      warnings.push(
        `Inventory sales facts refresh failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return {
    ok: true,
    range: { from: options.from, to: options.to },
    totalEvents:
      mapStats.shipment +
      mapStats.refund +
      mapStats.guaranteeClaim +
      mapStats.chargeback +
      mapStats.serviceFee +
      mapStats.adjustment +
      mapStats.retrocharge,
    totalRows: rows.length,
    reports: reportResults,
    mapStats,
    warnings,
  };
}

/**
 * Rebuild P&L + per-SKU for one SP-API month from transactions already in DB.
 * Stamps real PurchaseDates (persisted), re-buckets rows into the correct
 * calendar month, then recomputes totals. May need multiple ticks when many
 * orders still lack a purchase date (`needsMoreStamping`).
 */
export async function rebuildSpApiMonthFromStoredTransactions(input: {
  supabase: SupabaseClient;
  accountId: string;
  vatRatePct: number;
  cogsVatReclaimPct: number;
  periodStart: string;
  periodEnd: string;
}): Promise<{ rows: number; warnings: string[]; reportId?: string; needsMoreStamping?: boolean }> {
  const { supabase, accountId, vatRatePct, cogsVatReclaimPct, periodStart, periodEnd } = input;
  const warnings: string[] = [];
  let rows = await loadExistingSpApiMonthRows({
    supabase,
    accountId,
    periodStart,
    periodEnd,
  });
  if (rows.length === 0) {
    warnings.push(`No stored SP-API transactions for ${periodStart}→${periodEnd}.`);
    return { rows: 0, warnings };
  }

  const { data: reportRow } = await supabase
    .from("reports")
    .select("id")
    .eq("account_id", accountId)
    .eq("period_start", periodStart)
    .eq("period_end", periodEnd)
    .eq("platform", "amazon")
    .eq("source", "sp_api")
    .maybeSingle();
  const reportId = reportRow?.id ? String(reportRow.id) : null;

  let needsMoreStamping = false;
  try {
    const { client, marketplaceIds } = await loadSpApiClient(accountId);
    const needsStamp = rows.filter((r) => {
      if (
        String(r.type || "")
          .trim()
          .toLowerCase() !== "order"
      )
        return false;
      const purchase = String(r["purchase date"] || "").slice(0, 10);
      return !isIsoDate(purchase);
    });
    if (needsStamp.length > 0) {
      const stamp = await stampPurchaseDatesOnRows({
        client,
        marketplaceIds,
        rows: needsStamp,
        maxBatches: 12,
      });
      if (stamp.stamped > 0) {
        warnings.push(`Finalize stamped purchase date on ${stamp.stamped} Order row(s).`);
        // Persist so the next Sync / tick does not re-fetch the same Orders.
        if (reportId) {
          const toPersist = needsStamp.filter((r) => {
            const purchase = String(r["purchase date"] || "").slice(0, 10);
            return isIsoDate(purchase) && String(r.__amazon_event_id || "");
          });
          for (let i = 0; i < toPersist.length; i += 25) {
            const chunk = toPersist.slice(i, i + 25);
            await Promise.all(
              chunk.map(async (r) => {
                const purchase = String(r["purchase date"] || "").slice(0, 10);
                const eventId = String(r.__amazon_event_id || "");
                if (!r["posted date"] && r.__posted_date) r["posted date"] = r.__posted_date;
                const rawRow: Record<string, unknown> = { ...r };
                delete rawRow.__amazon_event_id;
                delete rawRow.__posted_date;
                delete rawRow.__sku;
                delete rawRow.__quantity;
                await supabase
                  .from("report_transactions")
                  .update({ transaction_date: purchase, raw_row: rawRow })
                  .eq("report_id", reportId)
                  .eq("amazon_event_id", eventId);
              })
            );
          }
        }
      }
      if (stamp.remainingOrderIds > 0) {
        needsMoreStamping = true;
        warnings.push(
          `Purchase-date stamp still needs ${stamp.remainingOrderIds} order(s) — continuing on the next tick.`
        );
        return { rows: rows.length, warnings, reportId: reportId || undefined, needsMoreStamping };
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Finalize purchase-date stamp skipped: ${msg}`);
    // Throttle: do not rebuild/replace yet — retry stamp on the next tick so we
    // never finalize a half-stamped month and drop Order rows.
    if (/429|QuotaExceeded|throttle|rate.?limit/i.test(msg)) {
      return {
        rows: rows.length,
        warnings,
        reportId: reportId || undefined,
        needsMoreStamping: true,
      };
    }
  }

  for (const r of rows) {
    const type = String(r.type || "")
      .trim()
      .toLowerCase();
    if (type !== "order") continue;
    const purchase = String(r["purchase date"] || "").slice(0, 10);
    if (!isIsoDate(purchase)) continue;
    if (!r["posted date"] && r.__posted_date && !String(r.__amazon_event_id || "").startsWith("Estimate:")) {
      r["posted date"] = r.__posted_date;
    }
    r["date/time"] = `${purchase}T12:00:00Z`;
  }

  // Move Order rows whose PurchaseDate belongs in another calendar month.
  const keep: CsvRow[] = [];
  const movedOut = new Map<string, CsvRow[]>();
  for (const r of rows) {
    const d = pnlDateForRow(r);
    if (!d) {
      keep.push(r);
      continue;
    }
    const b = monthBucket(d);
    if (b.start === periodStart && b.end === periodEnd) {
      keep.push(r);
      continue;
    }
    const type = String(r.type || "")
      .trim()
      .toLowerCase();
    if (type !== "order") {
      keep.push(r);
      continue;
    }
    if (!movedOut.has(b.key)) movedOut.set(b.key, []);
    movedOut.get(b.key)!.push(r);
  }
  if (movedOut.size > 0 && reportId) {
    let movedCount = 0;
    for (const [monthKey, movedRows] of movedOut) {
      const firstDate = pnlDateForRow(movedRows[0]) || periodStart;
      const target = monthBucket(firstDate);
      const { data: targetReport } = await supabase
        .from("reports")
        .select("id")
        .eq("account_id", accountId)
        .eq("period_start", target.start)
        .eq("period_end", target.end)
        .eq("platform", "amazon")
        .eq("source", "sp_api")
        .maybeSingle();
      let targetId = targetReport?.id ? String(targetReport.id) : null;
      if (!targetId) {
        const { data: created, error: createErr } = await supabase
          .from("reports")
          .insert({
            account_id: accountId,
            period_start: target.start,
            period_end: target.end,
            platform: "amazon",
            source: "sp_api",
            gross_sales: 0,
            total_cogs: 0,
            total_fees: 0,
            output_vat: 0,
            input_vat: 0,
            net_profit: 0,
            breakdown: { platform: "amazon", sourceMeta: { source: "sp_api", pendingRebuild: true } },
          })
          .select("id")
          .single();
        if (createErr || !created?.id) {
          warnings.push(`Could not create ${monthKey} report for re-bucketed orders: ${createErr?.message || "unknown"}`);
          keep.push(...movedRows);
          continue;
        }
        targetId = String(created.id);
      }
      const eventIds = movedRows.map((r) => String(r.__amazon_event_id || "")).filter(Boolean);
      for (let i = 0; i < eventIds.length; i += 200) {
        await supabase
          .from("report_transactions")
          .delete()
          .eq("report_id", reportId)
          .in("amazon_event_id", eventIds.slice(i, i + 200));
      }
      const payload = movedRows.map((r) => {
        const { __amazon_event_id, __posted_date, __sku, __quantity, ...rawRow } = r;
        const purchase = String(r["purchase date"] || "").slice(0, 10);
        return {
          report_id: targetId!,
          account_id: accountId,
          platform: "amazon" as const,
          transaction_date: isIsoDate(purchase) ? purchase : __posted_date,
          sku: __sku,
          quantity: __quantity,
          raw_row: rawRow,
          source: "sp_api" as const,
          amazon_event_id: __amazon_event_id,
        };
      });
      for (let i = 0; i < payload.length; i += TX_INSERT_CHUNK) {
        const { error: insErr } = await supabase.from("report_transactions").insert(payload.slice(i, i + TX_INSERT_CHUNK));
        if (insErr) {
          warnings.push(`Could not move orders into ${monthKey}: ${insErr.message}`);
          break;
        }
      }
      movedCount += movedRows.length;
    }
    if (movedCount > 0) {
      warnings.push(
        `Re-bucketed ${movedCount} Order row(s) out of ${periodStart.slice(0, 7)} onto their PurchaseDate month.`
      );
    }
  }

  rows = stripSupersededEstimateRows(keep);
  const cogsLookup = await buildBridgedCogsLookup(supabase, accountId);
  const result = await ingestMonth({
    supabase,
    accountId,
    vatRatePct,
    cogsVatReclaimPct,
    bucketStart: periodStart,
    bucketEnd: periodEnd,
    rows,
    cogsLookup,
    // Rewrite this month's txs so removed/re-dated rows stay consistent.
    replaceTransactions: true,
  });
  warnings.push(
    `Finalized ${periodStart.slice(0, 7)}: ${rows.length} rows, net profit £${result.netProfit.toFixed(2)}.`
  );
  return { rows: rows.length, warnings, reportId: result.reportId, needsMoreStamping };
}
