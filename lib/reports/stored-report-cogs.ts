/**
 * COGS for a saved report, using the same engines as Recompute.
 *
 * A COGS edit used to sum the absolute quantity of order rows and ignore
 * refunds. Recompute (and the new-report calculation) uses per-SKU net units:
 * orders minus refunds, including a credit when refunds exceed orders.
 * Both paths have to land on this result or the reports row and the Saved
 * Reports page diverge.
 */

import { computeAmazonPnl, costForSku, deriveTotals } from "./amazon-pnl";
import { computePerSku } from "./per-sku";
import { computeTemuPnl, computeTemuPerSku, deriveTemuTotals } from "./temu-pnl";
import { computeTiktokPnl, computeTiktokPerSku, deriveTiktokTotals } from "./tiktok-pnl";
import type { CogsLookup, SkuLine } from "./types";

export type StoredSkuCogs = { sku: string; cogs: number };

export type StoredCogsSnapshot = {
  sku: string;
  quantity: number;
  unit_cost: number;
  includes_vat: boolean;
  effective_from: string;
};

export type StoredCogsResult = {
  /** Positive ex-VAT purchase cost. A net refund credit is negative. */
  purchaseCost: number;
  /** Signed per-SKU COGS (negative is a cost), matching `report_sku_breakdowns.cogs`. */
  skuCogs: StoredSkuCogs[];
  snapshot: StoredCogsSnapshot[];
};

export function round2(value: number) {
  return Math.round((value || 0) * 100) / 100;
}

/**
 * Move a saved report's profit by the COGS delta only.
 *
 * `net_profit + total_cogs + external expenses` is the settlement-side figure
 * already stored on the row (including any handling amount the engine folded
 * in). Replacing only the COGS term keeps ads, fees and expenses where they
 * are. The marketplace rollup is what the Saved Reports page subtracts live
 * expenses from, so it has to move with the row.
 */
export function nextReportProfit(
  current: { totalCogs: number; netProfit: number; externalExpensesNet: number | null },
  nextTotalCogs: number
) {
  const external = round2(current.externalExpensesNet ?? 0);
  const totalCogs = round2(nextTotalCogs);
  const netProfit = round2(current.netProfit + current.totalCogs + external - totalCogs - external);
  return {
    totalCogs,
    netProfit,
    marketplaceNetProfitSum: round2(netProfit + external),
    externalExpensesNet: external,
  };
}

/**
 * New per-SKU net profit after a COGS edit.
 *
 * `report_sku_breakdowns.cogs` is signed, the same number as `SkuLine.cogs`:
 * negative is a cost. A higher cost makes that number smaller. Profit has to
 * subtract the increase in positive cost, which is what the report header does
 * with `total_cogs`:
 *
 *   net' = net - ((-newCogs) - (-oldCogs))
 *
 * That equals `net + (newCogs - oldCogs)`. Subtracting the signed delta
 * (`net - (newCogs - oldCogs)`) raises profit when the cost rises and pulls
 * the SKU table away from the header. `apply_report_cogs_recalc` uses this
 * same expression.
 */
export function nextSkuNetProfit(oldNetProfit: number, oldCogs: number, newCogs: number) {
  const nextCogs = round2(newCogs);
  const previousCogs = round2(oldCogs);
  const positiveCostDelta = (-nextCogs) - (-previousCogs);
  return round2(oldNetProfit - positiveCostDelta);
}

function rawRowsToAoa(rawRows: Record<string, unknown>[]): unknown[][] {
  const keys = Object.keys(rawRows[0] || {});
  return [keys, ...rawRows.map((row) => keys.map((key) => row[key]))];
}

function snapshotFromLines(lines: SkuLine[], cogsLookup: CogsLookup, periodStartIso: string): StoredCogsSnapshot[] {
  const map = new Map<string, StoredCogsSnapshot>();
  for (const line of lines) {
    if (!(line.units > 0) || !line.costKnown) continue;
    const version = costForSku(cogsLookup, line.sku, periodStartIso);
    if (!version) continue;
    const sku = line.sku.toUpperCase();
    const key = `${sku}|${version.unitCost}|${version.includesVat ? "1" : "0"}|${version.effectiveFrom}`;
    const current = map.get(key) || {
      sku,
      quantity: 0,
      unit_cost: version.unitCost,
      includes_vat: version.includesVat,
      effective_from: version.effectiveFrom,
    };
    current.quantity += line.units;
    map.set(key, current);
  }
  return Array.from(map.values());
}

function fromLines(purchaseCost: number, lines: SkuLine[], cogsLookup: CogsLookup, periodStartIso: string): StoredCogsResult {
  return {
    purchaseCost: round2(purchaseCost),
    skuCogs: lines.map((line) => ({ sku: line.sku, cogs: round2(line.cogs) })),
    snapshot: snapshotFromLines(lines, cogsLookup, periodStartIso),
  };
}

/**
 * Purchase cost for the raw transaction objects stored on a report.
 * Returns null when the rows are not a recognisable transaction sheet, so a
 * COGS edit does not wipe a report it cannot re-read.
 */
export function purchaseCostFromStoredRows(input: {
  platform: "amazon" | "temu" | "tiktok";
  rawRows: Record<string, unknown>[];
  cogsLookup: CogsLookup;
  vatRatePct: number;
  periodStartIso: string;
  cogsVatReclaimPct?: number;
}): StoredCogsResult | null {
  if (input.rawRows.length === 0) return null;
  const aoa = rawRowsToAoa(input.rawRows);
  const { platform, cogsLookup, vatRatePct, periodStartIso } = input;
  const cogsVatReclaimPct = input.cogsVatReclaimPct ?? 100;

  if (platform === "temu") {
    const pnl = computeTemuPnl(aoa);
    if (pnl.rowsProcessed === 0) return null;
    const totals = deriveTemuTotals({ pnl, cogsLookup, vatRatePct, defaultDateIso: periodStartIso, cogsVatReclaimPct });
    const { lines } = computeTemuPerSku({ pnl, cogsLookup, vatRatePct, defaultDateIso: periodStartIso });
    return fromLines(-totals.cogs, lines, cogsLookup, periodStartIso);
  }

  if (platform === "tiktok") {
    const pnl = computeTiktokPnl(aoa);
    if (pnl.rowsProcessed === 0) return null;
    const totals = deriveTiktokTotals({ pnl, cogsLookup, vatRatePct, defaultDateIso: periodStartIso });
    const { lines } = computeTiktokPerSku({ pnl, cogsLookup, vatRatePct, defaultDateIso: periodStartIso });
    return fromLines(-totals.cogs, lines, cogsLookup, periodStartIso);
  }

  const pnl = computeAmazonPnl(aoa);
  if (pnl.rowsProcessed === 0) return null;
  const totals = deriveTotals({
    pnl,
    cogsLookup,
    vatRatePct,
    defaultDateIso: periodStartIso,
    cogsVatReclaimPct,
  });
  const { lines } = computePerSku({ pnl, cogsLookup, vatRatePct, defaultDateIso: periodStartIso });
  return fromLines(-totals.cogs, lines, cogsLookup, periodStartIso);
}
