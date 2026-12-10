import type { TiktokShopClient, TiktokStatement, TiktokStatementTransaction } from "./client";

/**
 * TikTok Shop Finance (UK) helpers.
 *
 * Pulls daily statements for a window, then statement transactions (v202501),
 * and aggregates platform fees per order_id so the P&L can replace the
 * hardcoded 12% + £0.50 estimate with settled amounts.
 *
 * Requires Partner app scope: seller.finance.info (Finance category).
 * Soft-fail at the call site if the shop token lacks the scope yet.
 */

export type TiktokOrderFee = {
  /** Absolute platform fee+tax charged on the order (GBP incl components as returned). */
  feeTaxInclVat: number;
  /** Absolute shipping-cost component from settlement (0 when absent). */
  shippingCostInclVat: number;
  /** Absolute adjustment component attributed to the order. */
  adjustmentInclVat: number;
  /** Net settlement credited for the order (signed as returned, usually positive). */
  settlementAmount: number;
  transactionCount: number;
};

export type TiktokFeeLookup = Map<string, TiktokOrderFee>;

function toNum(value: string | undefined): number {
  if (!value) return 0;
  const n = Number.parseFloat(String(value).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function absNum(value: string | undefined): number {
  return Math.abs(toNum(value));
}

function bumpFee(map: TiktokFeeLookup, orderId: string, tx: TiktokStatementTransaction): void {
  const id = String(orderId || "").trim();
  if (!id) return;
  const existing = map.get(id) || {
    feeTaxInclVat: 0,
    shippingCostInclVat: 0,
    adjustmentInclVat: 0,
    settlementAmount: 0,
    transactionCount: 0,
  };
  existing.feeTaxInclVat += absNum(tx.fee_tax_amount);
  existing.shippingCostInclVat += absNum(tx.shipping_cost_amount);
  existing.adjustmentInclVat += absNum(tx.adjustment_amount);
  existing.settlementAmount += toNum(tx.settlement_amount);
  existing.transactionCount += 1;
  map.set(id, existing);
}

function orderIdForTransaction(tx: TiktokStatementTransaction): string | null {
  const direct = String(tx.order_id || "").trim();
  if (direct) return direct;
  const viaAdj = String(tx.adjustment_order_id || "").trim();
  if (viaAdj) return viaAdj;
  const associated = String(tx.associated_order_id || "").trim();
  if (associated) return associated;
  return null;
}

/**
 * Statement-generation window for orders created in [fromIso, toIso).
 * Statements post at 00:00 UTC covering the previous calendar day, so we pad
 * +1 day on the start and +2 days on the end (plus a small safety buffer).
 */
export function statementWindowForOrderRange(fromIso: string, toIso: string): {
  statementTimeGe: number;
  statementTimeLt: number;
} {
  const fromMs = new Date(fromIso).getTime();
  const toMs = new Date(toIso).getTime();
  const ge = Math.floor(fromMs / 1000); // include same-day edge cases
  const lt = Math.floor(toMs / 1000) + 2 * 24 * 60 * 60; // +2 days after exclusive end
  return { statementTimeGe: ge, statementTimeLt: lt };
}

async function listAllStatements(
  client: TiktokShopClient,
  statementTimeGe: number,
  statementTimeLt: number,
  maxPages = 50
): Promise<TiktokStatement[]> {
  const out: TiktokStatement[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const { statements, nextPageToken } = await client.getStatements({
      statementTimeGe,
      statementTimeLt,
      pageSize: 100,
      pageToken,
    });
    out.push(...statements);
    pageToken = nextPageToken || undefined;
    pages += 1;
  } while (pageToken && pages < maxPages);
  return out;
}

async function listAllStatementTransactions(
  client: TiktokShopClient,
  statementId: string,
  maxPages = 100
): Promise<TiktokStatementTransaction[]> {
  const out: TiktokStatementTransaction[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const { transactions, nextPageToken } = await client.getStatementTransactions({
      statementId,
      pageSize: 100,
      pageToken,
    });
    out.push(...transactions);
    pageToken = nextPageToken || undefined;
    pages += 1;
  } while (pageToken && pages < maxPages);
  return out;
}

/**
 * Build order_id → settled fee totals for the given order-create window.
 */
export async function fetchTiktokFeesByOrderId(
  client: TiktokShopClient,
  fromIso: string,
  toIso: string
): Promise<{ fees: TiktokFeeLookup; statementCount: number; transactionCount: number }> {
  const { statementTimeGe, statementTimeLt } = statementWindowForOrderRange(fromIso, toIso);
  const statements = await listAllStatements(client, statementTimeGe, statementTimeLt);
  const fees: TiktokFeeLookup = new Map();
  let transactionCount = 0;

  for (const statement of statements) {
    if (!statement?.id) continue;
    const txs = await listAllStatementTransactions(client, statement.id);
    for (const tx of txs) {
      transactionCount += 1;
      const orderId = orderIdForTransaction(tx);
      if (!orderId) continue;
      bumpFee(fees, orderId, tx);
    }
  }

  return { fees, statementCount: statements.length, transactionCount };
}
