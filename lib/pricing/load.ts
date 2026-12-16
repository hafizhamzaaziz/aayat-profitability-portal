import type { SupabaseClient } from "@supabase/supabase-js";
import { isAmazonGeneratedReturnSku } from "@/lib/amazon/ignored-skus";
import { temuBasePrice } from "@/lib/pricing/calc";
import { fetchAllRows } from "@/lib/supabase/fetch-all";

export type PricingChannel = "fba" | "fbm" | "both";

export type PricingInputs = {
  sellingPrice: number | null;
  fbaFee: number | null;
  storageShip: number | null;
  miscCost: number | null;
  ppcPct: number | null;
  dealPct: number | null;
  channelMode: "fba" | "fbm" | null;
  temuBasePrice: number | null;
  temuPlatformPrice: number | null;
  temuShipping: number | null;
  temuShipCost: number | null;
  temuFulfilment: number | null;
  temuAdsPct: number | null;
  temuDealPct: number | null;
};

export type PricingAmazonRow = {
  mappingId: string | null;
  inputId: string | null;
  manual: boolean;
  sku: string;
  asin: string | null;
  productName: string;
  channel: PricingChannel;
  listingPrice: number | null;
  landing: number | null;
  inputs: PricingInputs;
};

export type PricingTemuRow = {
  mappingId: string | null;
  inputId: string | null;
  manual: boolean;
  sku: string;
  goodsId: string | null;
  productName: string;
  linkedAmazonSku: string | null;
  landing: number | null;
  inputs: PricingInputs;
};

export type PricingWorkspace = {
  amazon: PricingAmazonRow[];
  temu: PricingTemuRow[];
};

const EMPTY_INPUTS: PricingInputs = {
  sellingPrice: null,
  fbaFee: null,
  storageShip: null,
  miscCost: null,
  ppcPct: null,
  dealPct: null,
  channelMode: null,
  temuBasePrice: null,
  temuPlatformPrice: null,
  temuShipping: null,
  temuShipCost: null,
  temuFulfilment: null,
  temuAdsPct: null,
  temuDealPct: null,
};

function numOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function catalogName(row: { sku_catalog?: { product_name?: string | null } | { product_name?: string | null }[] | null }) {
  const cat = Array.isArray(row.sku_catalog) ? row.sku_catalog[0] : row.sku_catalog;
  return String(cat?.product_name || "").trim();
}

type MappingRow = {
  id: string;
  amazon_sku: string | null;
  amazon_asin: string | null;
  temu_sku_id: string | null;
  sku_catalog: { product_name?: string | null } | { product_name?: string | null }[] | null;
};

type CogsRow = { sku: string; unit_cost: number; includes_vat: boolean | null; sku_mapping_id: string | null; updated_at: string | null };
type ListingRow = { seller_sku: string; asin: string | null; fulfillment_channel: string | null; price: number | null; status: string | null };
type LinkRow = { platform: string; external_sku: string; sku_mapping_id: string; temu_goods_id: string | null };
type InputRow = {
  id: string;
  sku_mapping_id: string | null;
  product_name: string | null;
  manual_sku: string | null;
  sheet: string | null;
  landing_cost: number | null;
  selling_price: number | null;
  fba_fee: number | null;
  storage_ship: number | null;
  misc_cost: number | null;
  ppc_pct: number | null;
  deal_pct: number | null;
  channel_mode: string | null;
  temu_base_price: number | null;
  temu_platform_price: number | null;
  temu_shipping: number | null;
  temu_ship_cost: number | null;
  temu_fulfilment: number | null;
  temu_ads_pct: number | null;
  temu_deal_pct: number | null;
};

function toInputs(row: InputRow | undefined): PricingInputs {
  if (!row) return { ...EMPTY_INPUTS };
  const mode = row.channel_mode === "fba" || row.channel_mode === "fbm" ? row.channel_mode : null;
  return {
    sellingPrice: numOrNull(row.selling_price),
    fbaFee: numOrNull(row.fba_fee),
    storageShip: numOrNull(row.storage_ship),
    miscCost: numOrNull(row.misc_cost),
    ppcPct: numOrNull(row.ppc_pct),
    dealPct: numOrNull(row.deal_pct),
    channelMode: mode,
    temuBasePrice: numOrNull(row.temu_base_price) ?? (numOrNull(row.temu_platform_price) == null ? null : temuBasePrice(numOrNull(row.temu_platform_price) as number)),
    temuPlatformPrice: numOrNull(row.temu_platform_price),
    temuShipping: numOrNull(row.temu_shipping),
    temuShipCost: numOrNull(row.temu_ship_cost),
    temuFulfilment: numOrNull(row.temu_fulfilment),
    temuAdsPct: numOrNull(row.temu_ads_pct),
    temuDealPct: numOrNull(row.temu_deal_pct),
  };
}

export async function loadPricingWorkspace(db: SupabaseClient, accountId: string): Promise<PricingWorkspace> {
  const [mappingsRes, cogsRes, listingsRes, linksRes, inputsRes] = await Promise.all([
    fetchAllRows<MappingRow>((from, to) =>
      db
        .from("sku_mappings")
        .select("id, amazon_sku, amazon_asin, temu_sku_id, sku_catalog(product_name)")
        .eq("account_id", accountId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllRows<CogsRow>((from, to) =>
      db
        .from("cogs")
        .select("sku, unit_cost, includes_vat, sku_mapping_id, updated_at")
        .eq("account_id", accountId)
        .order("sku", { ascending: true })
        .range(from, to)
    ),
    fetchAllRows<ListingRow>((from, to) =>
      db
        .from("amazon_listings")
        .select("seller_sku, asin, fulfillment_channel, price, status")
        .eq("account_id", accountId)
        .order("seller_sku", { ascending: true })
        .range(from, to)
    ),
    fetchAllRows<LinkRow>((from, to) =>
      db
        .from("channel_sku_links")
        .select("platform, external_sku, sku_mapping_id, temu_goods_id")
        .eq("account_id", accountId)
        .eq("platform", "temu")
        .order("external_sku", { ascending: true })
        .range(from, to)
    ),
    fetchAllRows<InputRow>((from, to) =>
      db
        .from("pricing_manual_inputs")
        .select(
          "id, sku_mapping_id, product_name, manual_sku, sheet, landing_cost, selling_price, fba_fee, storage_ship, misc_cost, ppc_pct, deal_pct, channel_mode, temu_base_price, temu_platform_price, temu_shipping, temu_ship_cost, temu_fulfilment, temu_ads_pct, temu_deal_pct"
        )
        .eq("account_id", accountId)
        .order("sku_mapping_id", { ascending: true })
        .range(from, to)
    ),
  ]);

  for (const res of [mappingsRes, cogsRes, listingsRes, linksRes]) {
    if (res.error) throw new Error(res.error.message);
  }
  if (inputsRes.error && !/pricing_manual_inputs|schema cache/i.test(inputsRes.error.message)) {
    throw new Error(inputsRes.error.message);
  }

  const costByMapping = new Map<string, number>();
  const costBySku = new Map<string, { cost: number; updated: string }>();
  for (const c of cogsRes.data) {
    const gross = Number(c.unit_cost);
    if (!Number.isFinite(gross)) continue;
    // Pricing works ex VAT. A COGS figure stored including VAT must not have another 20% added on top.
    const cost = c.includes_vat ? Math.round((gross / 1.2) * 10000) / 10000 : gross;
    if (c.sku_mapping_id) costByMapping.set(c.sku_mapping_id, cost);
    const key = String(c.sku || "").trim().toUpperCase();
    const prev = costBySku.get(key);
    const updated = String(c.updated_at || "");
    if (!prev || updated >= prev.updated) costBySku.set(key, { cost, updated });
  }

  const listingsBySku = new Map<string, ListingRow[]>();
  for (const l of listingsRes.data) {
    if (isAmazonGeneratedReturnSku(l.seller_sku)) continue;
    const key = l.seller_sku.trim().toUpperCase();
    listingsBySku.set(key, [...(listingsBySku.get(key) || []), l]);
  }

  const inputsByMapping = new Map(
    (inputsRes.data || []).filter((r) => r.sku_mapping_id).map((r) => [r.sku_mapping_id as string, toInputs(r)])
  );
  const temuLinksByMapping = new Map<string, LinkRow[]>();
  for (const link of linksRes.data) {
    if (!link.sku_mapping_id) continue;
    temuLinksByMapping.set(link.sku_mapping_id, [...(temuLinksByMapping.get(link.sku_mapping_id) || []), link]);
  }

  function landingFor(mapping: MappingRow) {
    if (costByMapping.has(mapping.id)) return costByMapping.get(mapping.id)!;
    const keys = [mapping.amazon_sku, mapping.temu_sku_id].filter(Boolean).map((s) => String(s).trim().toUpperCase());
    for (const key of keys) {
      const hit = costBySku.get(key);
      if (hit) return hit.cost;
    }
    return null;
  }

  const amazon: PricingAmazonRow[] = [];
  const temu: PricingTemuRow[] = [];

  for (const mapping of mappingsRes.data) {
    const name = catalogName(mapping) || mapping.amazon_sku || mapping.temu_sku_id || "Untitled";
    const inputs = inputsByMapping.get(mapping.id) || { ...EMPTY_INPUTS };
    const landing = landingFor(mapping);

    if (mapping.amazon_sku && !isAmazonGeneratedReturnSku(mapping.amazon_sku)) {
      const list = listingsBySku.get(mapping.amazon_sku.trim().toUpperCase()) || [];
      const channels = new Set(list.map((l) => (l.fulfillment_channel === "fba" ? "fba" : "fbm")));
      const channel: PricingChannel = channels.has("fba") && channels.has("fbm") ? "both" : channels.has("fba") ? "fba" : channels.has("fbm") ? "fbm" : "fba";
      const preferred = list.find((l) => l.status === "Active" && l.price != null) || list.find((l) => l.price != null) || list[0];
      amazon.push({
        mappingId: mapping.id,
        inputId: null,
        manual: false,
        sku: mapping.amazon_sku,
        asin: preferred?.asin || mapping.amazon_asin || null,
        productName: name,
        channel,
        listingPrice: preferred?.price == null ? null : Number(preferred.price),
        landing,
        inputs,
      });
    }

    const links = temuLinksByMapping.get(mapping.id) || [];
    if (mapping.temu_sku_id || links.length) {
      const primary = links[0];
      temu.push({
        mappingId: mapping.id,
        inputId: null,
        manual: false,
        sku: mapping.temu_sku_id || primary?.external_sku || "",
        goodsId: primary?.temu_goods_id || null,
        productName: name,
        linkedAmazonSku: mapping.amazon_sku,
        landing,
        inputs,
      });
    }
  }

  for (const row of inputsRes.data || []) {
    if (row.sku_mapping_id || !row.sheet) continue;
    const inputs = toInputs(row);
    const landing = numOrNull(row.landing_cost);
    const name = String(row.product_name || "Untitled product");
    const sku = String(row.manual_sku || "");
    if (row.sheet === "amazon_fba" || row.sheet === "amazon_fbm") {
      amazon.push({
        mappingId: null,
        inputId: row.id,
        manual: true,
        sku,
        asin: null,
        productName: name,
        channel: row.sheet === "amazon_fbm" ? "fbm" : "fba",
        listingPrice: null,
        landing,
        inputs,
      });
    } else if (row.sheet === "temu") {
      temu.push({
        mappingId: null,
        inputId: row.id,
        manual: true,
        sku,
        goodsId: null,
        productName: name,
        linkedAmazonSku: null,
        landing,
        inputs,
      });
    }
  }

  amazon.sort((a, b) => a.productName.localeCompare(b.productName) || a.sku.localeCompare(b.sku));
  temu.sort((a, b) => a.productName.localeCompare(b.productName) || a.sku.localeCompare(b.sku));
  return { amazon, temu };
}
