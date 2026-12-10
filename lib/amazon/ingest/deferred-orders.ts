/**
 * Phase 2 — Deferred / unreleased order estimates.
 *
 * Finance only returns posted settlement events. Manual Date Range + Sellerboard
 * also include orders that are placed but still Deferred. We pull those from the
 * Orders API (by PurchaseDate) and synthesise Order rows so monthly SP-API P&L
 * tracks order-placed sales. When Finance later posts the same order ID, the
 * orchestrator drops these Estimate:* rows in favour of the real event.
 */

import type { SpApiClient } from "../spapi";
import { CSV_HEADER_ORDER, type CsvRow } from "./finance-mapper";

const ITEM_PAUSE_MS = 700;
const DAY_PAGE_PAUSE_MS = 2000;

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function round2(n: number) {
  return Number(n.toFixed(2));
}

function moneyAmount(value: { Amount?: number } | undefined | null): number {
  const n = Number(value?.Amount);
  return Number.isFinite(n) ? n : 0;
}

/** Prefer price − tax when Amazon supplies tax; otherwise treat price as ex-VAT. */
function splitExVat(price: number, tax: number): { ex: number; tax: number } {
  if (tax > 0 && price >= tax) {
    return { ex: round2(price - tax), tax: round2(tax) };
  }
  return { ex: round2(price), tax: 0 };
}

function marketplaceLabel(marketplaceId: string | undefined): string {
  if (marketplaceId === "A1F83G8C2ARO7P") return "amazon.co.uk";
  if (marketplaceId === "ATVPDKIKX0DER") return "amazon.com";
  return marketplaceId || "";
}

function blankEstimateRow(): Record<string, string | number | null> {
  const o: Record<string, string | number | null> = {};
  for (const k of CSV_HEADER_ORDER) o[k] = k === "quantity" ? null : 0;
  o["date/time"] = "";
  o["settlement id"] = "";
  o["type"] = "Order";
  o["order id"] = "";
  o["sku"] = "";
  o["description"] = "";
  o["marketplace"] = "";
  o["fulfillment"] = "";
  o["transaction status"] = "Deferred";
  return o;
}

function rowTotal(row: Record<string, string | number | null>): number {
  const skip = new Set(["quantity", "total"]);
  let sum = 0;
  for (const [k, v] of Object.entries(row)) {
    if (skip.has(k)) continue;
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n)) sum += n;
  }
  return Number(sum.toFixed(4));
}

async function listOrdersForDay(
  client: SpApiClient,
  marketplaceIds: string[],
  dayIso: string
): Promise<
  Array<{
    orderId: string;
    purchaseDate: string;
    marketplaceId?: string;
    fulfillment: string;
  }>
> {
  const createdAfter = `${dayIso}T00:00:00Z`;
  let createdBeforeMs = new Date(`${addDaysIso(dayIso, 1)}T00:00:00Z`).getTime();
  const safeMax = Date.now() - 3 * 60 * 1000;
  if (createdBeforeMs > safeMax) createdBeforeMs = safeMax;
  if (createdBeforeMs <= new Date(createdAfter).getTime()) return [];
  const createdBefore = new Date(createdBeforeMs).toISOString();

  const out: Array<{
    orderId: string;
    purchaseDate: string;
    marketplaceId?: string;
    fulfillment: string;
  }> = [];
  let nextToken: string | undefined;
  do {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        const resp = await client.listOrders({
          marketplaceIds,
          createdAfter,
          createdBefore,
          maxResultsPerPage: 100,
          nextToken,
        });
        for (const o of resp.payload?.Orders || []) {
          const status = String(o.OrderStatus || "").toLowerCase();
          if (status === "canceled" || status === "cancelled") continue;
          const orderId = String(o.AmazonOrderId || "").trim();
          const purchaseDate = String(o.PurchaseDate || "").slice(0, 10);
          if (!orderId || !purchaseDate) continue;
          const fc = String(o.FulfillmentChannel || "").toUpperCase();
          out.push({
            orderId,
            purchaseDate,
            marketplaceId: o.MarketplaceId,
            fulfillment: fc === "AFN" ? "Amazon" : fc === "MFN" ? "Merchant" : "",
          });
        }
        nextToken = resp.payload?.NextToken;
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        await sleep(Math.min(20000, 2000 * attempt * attempt));
      }
    }
    if (nextToken) await sleep(DAY_PAGE_PAUSE_MS);
  } while (nextToken);
  return out;
}

async function itemsForOrder(client: SpApiClient, orderId: string) {
  const items: Array<{
    orderItemId: string;
    sku: string;
    title: string;
    qty: number;
    productSalesEx: number;
    productSalesTax: number;
    promoEx: number;
    promoTax: number;
    shippingEx: number;
    shippingTax: number;
  }> = [];
  let nextToken: string | undefined;
  do {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        const resp = await client.getOrderItems(orderId, nextToken);
        for (const item of resp.payload?.OrderItems || []) {
          const sku = String(item.SellerSKU || "").trim();
          const qty = Number(item.QuantityOrdered ?? item.QuantityShipped ?? 0);
          if (!sku || !Number.isFinite(qty) || qty <= 0) continue;
          const price = splitExVat(moneyAmount(item.ItemPrice), moneyAmount(item.ItemTax));
          const promo = splitExVat(
            moneyAmount(item.PromotionDiscount),
            moneyAmount(item.PromotionDiscountTax)
          );
          const ship = splitExVat(moneyAmount(item.ShippingPrice), moneyAmount(item.ShippingTax));
          items.push({
            orderItemId: String(item.OrderItemId || `${sku}:${qty}`),
            sku,
            title: String(item.Title || "").trim(),
            qty,
            productSalesEx: price.ex,
            productSalesTax: price.tax,
            // Manual CSV promotional rebates are negative credits.
            promoEx: promo.ex !== 0 ? -Math.abs(promo.ex) : 0,
            promoTax: promo.tax !== 0 ? -Math.abs(promo.tax) : 0,
            shippingEx: ship.ex,
            shippingTax: ship.tax,
          });
        }
        nextToken = resp.payload?.NextToken;
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        await sleep(Math.min(20000, 2000 * attempt * attempt));
      }
    }
    if (nextToken) await sleep(ITEM_PAUSE_MS);
  } while (nextToken);
  return items;
}

export type DeferredOrdersResult = {
  listedOrders: number;
  missingOrders: number;
  estimateRows: number;
  productSalesExVat: number;
  rows: CsvRow[];
};

/**
 * Build Deferred Order CsvRows for PurchaseDates in [from, to] that are not
 * already present in Finance-mapped Order rows.
 */
export async function buildDeferredOrderEstimates(input: {
  client: SpApiClient;
  marketplaceIds: string[];
  from: string;
  to: string;
  financeOrderIds: Set<string>;
}): Promise<DeferredOrdersResult> {
  const { client, marketplaceIds, from, to, financeOrderIds } = input;
  const mids = marketplaceIds.length > 0 ? marketplaceIds : ["A1F83G8C2ARO7P"];

  const candidates: Array<{
    orderId: string;
    purchaseDate: string;
    marketplaceId?: string;
    fulfillment: string;
  }> = [];
  let listedOrders = 0;
  for (let cursor = from; cursor <= to; cursor = addDaysIso(cursor, 1)) {
    const dayOrders = await listOrdersForDay(client, mids, cursor);
    listedOrders += dayOrders.length;
    for (const o of dayOrders) {
      if (financeOrderIds.has(o.orderId)) continue;
      candidates.push(o);
    }
    await sleep(400);
  }

  const rows: CsvRow[] = [];
  let productSalesExVat = 0;
  for (const order of candidates) {
    const items = await itemsForOrder(client, order.orderId);
    await sleep(ITEM_PAUSE_MS);
    for (const item of items) {
      const raw = blankEstimateRow();
      raw["date/time"] = `${order.purchaseDate}T12:00:00Z`;
      raw["type"] = "Order";
      raw["order id"] = order.orderId;
      raw["sku"] = item.sku;
      raw["description"] = item.title
        ? `${item.title} (Deferred estimate)`
        : "Deferred estimate (Orders API)";
      raw["quantity"] = item.qty;
      raw["marketplace"] = marketplaceLabel(order.marketplaceId);
      raw["fulfillment"] = order.fulfillment;
      raw["product sales"] = item.productSalesEx;
      raw["product sales tax"] = item.productSalesTax;
      raw["shipping credits"] = item.shippingEx;
      raw["shipping credits tax"] = item.shippingTax;
      raw["promotional rebates"] = item.promoEx;
      raw["promotional rebates tax"] = item.promoTax;
      raw["transaction status"] = "Deferred";
      raw["purchase date"] = order.purchaseDate;
      raw["total"] = rowTotal(raw);
      productSalesExVat += item.productSalesEx;
      rows.push({
        ...raw,
        __amazon_event_id: `Estimate:Order:${order.orderId}:item:${item.orderItemId}`,
        __posted_date: order.purchaseDate,
        __sku: item.sku,
        __quantity: item.qty,
      });
    }
  }

  return {
    listedOrders,
    missingOrders: candidates.length,
    estimateRows: rows.length,
    productSalesExVat: round2(productSalesExVat),
    rows,
  };
}

/** Drop Estimate:* Order rows once a real Finance Order exists for that order id. */
export function stripSupersededEstimateRows(rows: CsvRow[]): CsvRow[] {
  const financeOrderIds = new Set<string>();
  for (const row of rows) {
    const type = String(row.type || "")
      .trim()
      .toLowerCase();
    if (type !== "order") continue;
    const eventId = String(row.__amazon_event_id || "");
    if (eventId.startsWith("Estimate:")) continue;
    const oid = String(row["order id"] || "").trim();
    if (oid) financeOrderIds.add(oid);
  }
  return rows.filter((row) => {
    const eventId = String(row.__amazon_event_id || "");
    if (!eventId.startsWith("Estimate:")) return true;
    const oid = String(row["order id"] || "").trim();
    return !oid || !financeOrderIds.has(oid);
  });
}
