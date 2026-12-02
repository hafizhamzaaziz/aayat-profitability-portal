import assert from "node:assert/strict";
import test from "node:test";
import type { CogsLookup } from "./types";
import { purchaseCostFromStoredRows, nextReportProfit, nextSkuNetProfit } from "./stored-report-cogs";

function lookup(unitCost: number, includesVat = false): CogsLookup {
  return new Map([["sku-a", [{ unitCost, includesVat, effectiveFrom: "2026-01-01" }]]]);
}

function amazonRows(lines: Array<{ type: string; sku: string; quantity: number }>) {
  return lines.map((line) => ({
    type: line.type,
    sku: line.sku,
    quantity: line.quantity,
    "transaction status": "released",
    "product sales": line.type === "refund" ? -20 : 40,
    "product sales tax": line.type === "refund" ? -4 : 8,
  }));
}

test("stored-report COGS credits refunds the same way Recompute does", () => {
  const rawRows = amazonRows([
    { type: "order", sku: "SKU-A", quantity: 10 },
    { type: "refund", sku: "SKU-A", quantity: 4 },
  ]);
  const result = purchaseCostFromStoredRows({
    platform: "amazon",
    rawRows,
    cogsLookup: lookup(5),
    vatRatePct: 20,
    periodStartIso: "2026-11-01",
  });
  assert.ok(result);
  // Net units are 6, not the 10 absolute order units a COGS edit used to sum.
  assert.equal(result.purchaseCost, 30);
  assert.equal(result.skuCogs.find((row) => row.sku === "sku-a")?.cogs, -30);
});

test("stored-report COGS still credits a SKU whose refunds exceed its orders", () => {
  const result = purchaseCostFromStoredRows({
    platform: "amazon",
    rawRows: amazonRows([
      { type: "order", sku: "SKU-A", quantity: 2 },
      { type: "refund", sku: "SKU-A", quantity: 5 },
    ]),
    cogsLookup: lookup(10),
    vatRatePct: 20,
    periodStartIso: "2026-11-01",
  });
  assert.ok(result);
  assert.equal(result.purchaseCost, -30);
});

test("COGS recalc keeps an already-correct report still and repairs the divergent one", () => {
  const correct = nextReportProfit(
    { totalCogs: 2444.37, netProfit: -169.87, externalExpensesNet: 130 },
    2444.37
  );
  assert.equal(correct.netProfit, -169.87);
  assert.equal(correct.marketplaceNetProfitSum, -39.87);
  assert.equal(correct.totalCogs, 2444.37);

  // Reports row after the absolute-quantity update, with the page still
  // needing marketplace profit minus the stored external expenses.
  const repaired = nextReportProfit(
    { totalCogs: 3157.65, netProfit: -883.15, externalExpensesNet: 130 },
    2444.37
  );
  assert.equal(repaired.totalCogs, 2444.37);
  assert.equal(repaired.netProfit, -169.87);
  assert.equal(repaired.marketplaceNetProfitSum, -39.87);
  assert.equal(repaired.externalExpensesNet, 130);
});

test("per-SKU profit falls when COGS rises and the header stays level with the SKU table", () => {
  // Stored SKU cogs is signed (negative = a cost). A higher unit cost makes
  // that number smaller. Header total_cogs is the positive purchase cost.
  const skuA = { cogs: -10, netProfit: 40 };
  const skuB = { cogs: -5, netProfit: 10 };
  const externalExpensesNet = 15;
  const header = { totalCogs: 15, netProfit: 35, externalExpensesNet };

  const nextACogs = -25;
  const nextAProfit = nextSkuNetProfit(skuA.netProfit, skuA.cogs, nextACogs);
  const nextBProfit = nextSkuNetProfit(skuB.netProfit, skuB.cogs, skuB.cogs);
  const nextHeader = nextReportProfit(header, 30);

  assert.ok(Math.abs(nextACogs) > Math.abs(skuA.cogs));
  assert.ok(nextAProfit < skuA.netProfit);
  assert.equal(nextAProfit, 25);
  assert.equal(nextBProfit, 10);
  assert.equal(nextHeader.totalCogs, 30);
  assert.equal(nextHeader.netProfit, 20);
  assert.equal(nextHeader.marketplaceNetProfitSum, nextAProfit + nextBProfit);

  // Subtracting the signed delta would raise this SKU's profit and leave the
  // table £30 away from the header rollup.
  const wrongSign = Math.round((skuA.netProfit - (nextACogs - skuA.cogs)) * 100) / 100;
  assert.equal(wrongSign, 55);
  assert.notEqual(wrongSign + nextBProfit, nextHeader.marketplaceNetProfitSum);
});
