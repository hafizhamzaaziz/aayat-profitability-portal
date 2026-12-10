import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/supabase/fetch-all";

function pushSku(out: Map<string, string[]>, goodsId: string, skuId: string) {
  const goods = goodsId.trim();
  const sku = skuId.trim().toLowerCase();
  if (!goods || !sku) return;
  const list = out.get(goods) || [];
  if (!list.includes(sku)) list.push(sku);
  out.set(goods, list);
}

function catalogGoodsId(value: unknown): string {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== "object") return "";
  return String((row as { temu_goods_id?: string | null }).temu_goods_id || "");
}

/**
 * Goods ID → Temu SKU IDs for ads allocation.
 * Reads the legacy one-SKU mapping column and every Temu SKU ticked onto an Amazon row.
 * A link's own goods id wins; otherwise the Amazon product's catalog goods id is used.
 */
export async function loadTemuGoodsToSkuIds(supabase: SupabaseClient, accountId: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const [legacy, links] = await Promise.all([
    fetchAllRows<{ temu_sku_id: string | null; sku_catalog: unknown }>((from, to) =>
      supabase
        .from("sku_mappings")
        .select("temu_sku_id, sku_catalog:sku_catalog_id(temu_goods_id)")
        .eq("account_id", accountId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllRows<{ external_sku: string; temu_goods_id: string | null; sku_mappings: unknown }>((from, to) =>
      supabase
        .from("channel_sku_links")
        .select("external_sku, temu_goods_id, sku_mappings:sku_mapping_id(sku_catalog:sku_catalog_id(temu_goods_id))")
        .eq("account_id", accountId)
        .eq("platform", "temu")
        .not("sku_mapping_id", "is", null)
        .order("external_sku", { ascending: true })
        .range(from, to)
    ),
  ]);

  if (!legacy.error) {
    for (const row of legacy.data || []) {
      pushSku(out, catalogGoodsId(row.sku_catalog), String(row.temu_sku_id || ""));
    }
  }
  if (!links.error) {
    for (const row of links.data || []) {
      const mapping = Array.isArray(row.sku_mappings) ? row.sku_mappings[0] : row.sku_mappings;
      const catalogGoods = catalogGoodsId(
        mapping && typeof mapping === "object" ? (mapping as { sku_catalog?: unknown }).sku_catalog : null
      );
      pushSku(out, String(row.temu_goods_id || catalogGoods), row.external_sku);
    }
  }
  return out;
}
