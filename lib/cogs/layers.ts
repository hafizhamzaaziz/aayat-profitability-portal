import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * FIFO cost layers. Stock you already hold keeps its cost. A receipt adds a
 * new layer for those units only. Stock value is what is left in each layer.
 * Saved reports are not rewritten here.
 */

export type CostLayerRow = {
  id: string;
  sku: string;
  sku_mapping_id: string | null;
  received_on: string;
  unit_cost: number;
  qty_received: number;
  qty_remaining: number;
  source: string;
  source_id: string | null;
};

export function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

export function layerStockValue(layers: Array<{ qty_remaining: number; unit_cost: number }>) {
  return roundMoney(layers.reduce((sum, layer) => sum + Number(layer.qty_remaining) * Number(layer.unit_cost), 0));
}

type StockPoint = {
  mappingId: string;
  sku: string;
  physical: number;
  unitCost: number;
  receivedOn: string;
};

/**
 * Make remaining layer units match the physical stock count.
 * A shortage is treated as sales and taken from the oldest layer.
 * A surplus that has no layer yet becomes an opening layer at the current cost.
 * Receipt layers are left at their own cost.
 */
export async function syncCostLayers(db: SupabaseClient, accountId: string, points: StockPoint[]) {
  const wanted = points.filter((point) => point.sku && point.physical > 0 && point.unitCost >= 0);
  if (wanted.length === 0) return new Map<string, number>();

  const { data, error } = await db
    .from("cogs_layers")
    .select("id, sku, sku_mapping_id, received_on, unit_cost, qty_received, qty_remaining, source, source_id")
    .eq("account_id", accountId);
  if (error) throw new Error(error.message);

  const bySku = new Map<string, CostLayerRow[]>();
  for (const row of (data || []) as CostLayerRow[]) {
    const key = row.sku.trim().toLowerCase();
    const list = bySku.get(key) || [];
    list.push(row);
    bySku.set(key, list);
  }

  const valueByMapping = new Map<string, number>();
  for (const point of wanted) {
    const key = point.sku.trim().toLowerCase();
    const layers = (bySku.get(key) || []).slice().sort((a, b) => {
      const rank = (source: string) => (source === "purchase_order" ? 1 : 0);
      return rank(a.source) - rank(b.source) || a.received_on.localeCompare(b.received_on) || a.id.localeCompare(b.id);
    });
    let remaining = layers.reduce((sum, layer) => sum + Number(layer.qty_remaining), 0);
    const physical = Math.round(point.physical);

    if (layers.length === 0) {
      const { error: insertError } = await db.from("cogs_layers").insert({
        account_id: accountId,
        sku: point.sku,
        sku_mapping_id: point.mappingId,
        received_on: point.receivedOn,
        unit_cost: point.unitCost,
        qty_received: physical,
        qty_remaining: physical,
        source: "opening",
        source_id: null,
      });
      if (insertError) throw new Error(insertError.message);
      valueByMapping.set(point.mappingId, roundMoney(physical * point.unitCost));
      continue;
    }

    for (const layer of layers) {
      if (layer.source !== "opening") continue;
      if (Number(layer.unit_cost) === Number(point.unitCost)) continue;
      const { error: costError } = await db.from("cogs_layers").update({ unit_cost: point.unitCost }).eq("id", layer.id);
      if (costError) throw new Error(costError.message);
      layer.unit_cost = point.unitCost;
    }

    if (remaining > physical) {
      let spare = remaining - physical;
      for (const layer of layers) {
        if (spare <= 0) break;
        const have = Number(layer.qty_remaining);
        const take = Math.min(have, spare);
        if (take <= 0) continue;
        const next = have - take;
        const { error: updateError } = await db
          .from("cogs_layers")
          .update({ qty_remaining: next, qty_received: Math.max(next, Number(layer.qty_received) - take) })
          .eq("id", layer.id);
        if (updateError) throw new Error(updateError.message);
        layer.qty_remaining = next;
        spare -= take;
      }
      remaining = physical;
    } else if (remaining < physical) {
      const gap = physical - remaining;
      const { error: insertError } = await db.from("cogs_layers").insert({
        account_id: accountId,
        sku: point.sku,
        sku_mapping_id: point.mappingId,
        received_on: point.receivedOn,
        unit_cost: point.unitCost,
        qty_received: gap,
        qty_remaining: gap,
        source: "opening",
        source_id: null,
      });
      if (insertError) throw new Error(insertError.message);
      layers.push({
        id: "new",
        sku: point.sku,
        sku_mapping_id: point.mappingId,
        received_on: point.receivedOn,
        unit_cost: point.unitCost,
        qty_received: gap,
        qty_remaining: gap,
        source: "opening",
        source_id: null,
      });
    }

    valueByMapping.set(point.mappingId, layerStockValue(layers));
  }
  return valueByMapping;
}

/**
 * Record a receipt as its own layer. Does not change the cost of units
 * already in an older layer. If those received units were previously lumped
 * into the opening layer, they are moved across.
 */
export async function addReceiptLayer(
  db: SupabaseClient,
  accountId: string,
  input: { poId: string; sku: string; mappingId: string | null; qty: number; unitCost: number; receivedOn: string }
) {
  const qty = Math.max(0, Math.round(input.qty));
  if (!input.sku || qty === 0) return;
  const { data: existing, error: existingError } = await db
    .from("cogs_layers")
    .select("id")
    .eq("account_id", accountId)
    .eq("source", "purchase_order")
    .eq("source_id", input.poId)
    .eq("sku", input.sku)
    .limit(1);
  if (existingError) throw new Error(existingError.message);
  if (existing && existing.length > 0) return;

  const { data: older, error: olderError } = await db
    .from("cogs_layers")
    .select("id, qty_remaining, qty_received, received_on, source")
    .eq("account_id", accountId)
    .eq("sku", input.sku)
    .in("source", ["opening", "adjustment"])
    .order("received_on", { ascending: true });
  if (olderError) throw new Error(olderError.message);

  let move = qty;
  for (const layer of older || []) {
    if (move <= 0) break;
    const have = Number(layer.qty_remaining);
    const take = Math.min(have, move);
    if (take <= 0) continue;
    const { error: updateError } = await db
      .from("cogs_layers")
      .update({
        qty_remaining: have - take,
        qty_received: Math.max(0, Number(layer.qty_received) - take),
      })
      .eq("id", layer.id);
    if (updateError) throw new Error(updateError.message);
    move -= take;
  }

  const { error: insertError } = await db.from("cogs_layers").insert({
    account_id: accountId,
    sku: input.sku,
    sku_mapping_id: input.mappingId,
    received_on: input.receivedOn,
    unit_cost: input.unitCost,
    qty_received: qty,
    qty_remaining: qty,
    source: "purchase_order",
    source_id: input.poId,
  });
  if (insertError) throw new Error(insertError.message);
}
