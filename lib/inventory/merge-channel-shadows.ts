import type { SupabaseClient } from "@supabase/supabase-js";

export type ShadowMergeResult = {
  shadows: number;
  salesMoved: number;
  salesMerged: number;
  levelsRemoved: number;
  packLinksMigrated: number;
  deleted: number;
};

type ShadowPair = {
  id: string;
  hostId: string;
  temuSkuId: string | null;
  tiktokSku: string | null;
  defaultPackProfileId: string | null;
};

/**
 * Find Temu/TikTok-only sku_mappings that are already linked to an Amazon host
 * via channel_sku_links (same external SKU). Those duplicates cause double rows
 * in Stocks and broken Event balances.
 */
export async function findChannelShadows(
  supabase: SupabaseClient,
  accountId: string
): Promise<ShadowPair[]> {
  const [{ data: links }, { data: maps }] = await Promise.all([
    supabase
      .from("channel_sku_links")
      .select("platform, external_sku, sku_mapping_id")
      .eq("account_id", accountId)
      .not("sku_mapping_id", "is", null),
    supabase
      .from("sku_mappings")
      .select("id, amazon_sku, temu_sku_id, tiktok_seller_sku, default_pack_profile_id")
      .eq("account_id", accountId),
  ]);

  const hostByChannel = new Map<string, string>();
  for (const link of links || []) {
    const external = String(link.external_sku || "").trim().toUpperCase();
    if (!external || !link.sku_mapping_id) continue;
    hostByChannel.set(`${link.platform}:${external}`, String(link.sku_mapping_id));
  }

  const shadows: ShadowPair[] = [];
  for (const m of maps || []) {
    const host =
      (m.temu_sku_id && hostByChannel.get(`temu:${String(m.temu_sku_id).trim().toUpperCase()}`)) ||
      (m.tiktok_seller_sku &&
        hostByChannel.get(`tiktok:${String(m.tiktok_seller_sku).trim().toUpperCase()}`)) ||
      null;
    if (!host || host === m.id) continue;
    // Prefer merging channel-only rows (no real Amazon seller SKU).
    const amazon = String(m.amazon_sku || "").trim();
    const temu = String(m.temu_sku_id || "").trim();
    const tiktok = String(m.tiktok_seller_sku || "").trim();
    const amazonIsChannelId =
      !!amazon &&
      (amazon.toLowerCase() === temu.toLowerCase() || amazon.toLowerCase() === tiktok.toLowerCase());
    if (amazon && !amazonIsChannelId) continue;
    shadows.push({
      id: String(m.id),
      hostId: host,
      temuSkuId: temu || null,
      tiktokSku: tiktok || null,
      defaultPackProfileId: m.default_pack_profile_id ? String(m.default_pack_profile_id) : null,
    });
  }
  return shadows;
}

/**
 * Move sales/levels/pack links from shadow mappings onto their Amazon host,
 * then delete the shadow sku_mappings. Data-safe: sales on the same day are
 * summed into the host row before the shadow row is removed.
 */
export async function mergeChannelShadows(
  supabase: SupabaseClient,
  accountId: string
): Promise<ShadowMergeResult> {
  const shadows = await findChannelShadows(supabase, accountId);
  if (!shadows.length) {
    return { shadows: 0, salesMoved: 0, salesMerged: 0, levelsRemoved: 0, packLinksMigrated: 0, deleted: 0 };
  }

  let salesMoved = 0;
  let salesMerged = 0;
  let levelsRemoved = 0;
  let packLinksMigrated = 0;
  let deleted = 0;

  for (const shadow of shadows) {
    // 1) Pack links → host
    const { data: packs } = await supabase
      .from("sku_pack_profiles")
      .select("pack_profile_id")
      .eq("account_id", accountId)
      .eq("sku_mapping_id", shadow.id);
    if (packs?.length) {
      const rows = packs.map((p) => ({
        account_id: accountId,
        sku_mapping_id: shadow.hostId,
        pack_profile_id: String(p.pack_profile_id),
      }));
      const { error } = await supabase
        .from("sku_pack_profiles")
        .upsert(rows, { onConflict: "sku_mapping_id,pack_profile_id", ignoreDuplicates: true });
      if (error) throw error;
      packLinksMigrated += rows.length;
      await supabase
        .from("sku_pack_profiles")
        .delete()
        .eq("account_id", accountId)
        .eq("sku_mapping_id", shadow.id);
    }

    if (shadow.defaultPackProfileId) {
      await supabase
        .from("sku_mappings")
        .update({
          default_pack_profile_id: shadow.defaultPackProfileId,
          updated_at: new Date().toISOString(),
        })
        .eq("account_id", accountId)
        .eq("id", shadow.hostId)
        .is("default_pack_profile_id", null);
    }

    // 2) Daily sales → host (merge same-day rows)
    const { data: sales } = await supabase
      .from("inventory_daily_sales")
      .select("id, sale_date, platform, channel, sold_units, returns_units, collected_units, warehouse_id, notes, source")
      .eq("account_id", accountId)
      .eq("sku_mapping_id", shadow.id);
    for (const sale of sales || []) {
      const saleDate = String(sale.sale_date);
      const platform = String(sale.platform);
      const channel = sale.channel == null ? null : String(sale.channel);
      let hostQuery = supabase
        .from("inventory_daily_sales")
        .select("id, sold_units, returns_units, collected_units")
        .eq("account_id", accountId)
        .eq("sku_mapping_id", shadow.hostId)
        .eq("sale_date", saleDate)
        .eq("platform", platform);
      hostQuery = channel == null ? hostQuery.is("channel", null) : hostQuery.eq("channel", channel);
      const { data: existing } = await hostQuery.maybeSingle();
      if (existing?.id) {
        const { error } = await supabase
          .from("inventory_daily_sales")
          .update({
            sold_units: Number(existing.sold_units || 0) + Number(sale.sold_units || 0),
            returns_units: Number(existing.returns_units || 0) + Number(sale.returns_units || 0),
            collected_units: Number(existing.collected_units || 0) + Number(sale.collected_units || 0),
            updated_at: new Date().toISOString(),
          })
          .eq("id", existing.id);
        if (error) throw error;
        await supabase.from("inventory_daily_sales").delete().eq("id", sale.id);
        salesMerged += 1;
      } else {
        const { error } = await supabase
          .from("inventory_daily_sales")
          .update({ sku_mapping_id: shadow.hostId, updated_at: new Date().toISOString() })
          .eq("id", sale.id);
        if (error) throw error;
        salesMoved += 1;
      }
    }

    // 3) Movements → host
    await supabase
      .from("inventory_movements")
      .update({ sku_mapping_id: shadow.hostId })
      .eq("account_id", accountId)
      .eq("sku_mapping_id", shadow.id);

    // 3b) Open document lines → host (avoid cascade-delete of PO / FBA rows)
    await supabase
      .from("purchase_order_items")
      .update({ sku_mapping_id: shadow.hostId })
      .eq("sku_mapping_id", shadow.id);
    await supabase
      .from("fba_shipment_items")
      .update({ sku_mapping_id: shadow.hostId })
      .eq("sku_mapping_id", shadow.id);
    await supabase
      .from("cogs")
      .update({ sku_mapping_id: shadow.hostId })
      .eq("account_id", accountId)
      .eq("sku_mapping_id", shadow.id);

    // 4) Drop shadow stock takes (usually zeros; host keeps the real counts)
    const { count } = await supabase
      .from("inventory_levels")
      .delete({ count: "exact" })
      .eq("account_id", accountId)
      .eq("sku_mapping_id", shadow.id);
    levelsRemoved += count || 0;

    // 5) Free unique channel ids on the shadow (keep a placeholder amazon_sku so
    // sku_mappings_check still passes), copy onto host, then delete the shadow.
    const { error: clearErr } = await supabase
      .from("sku_mappings")
      .update({
        amazon_sku: `__merged_${shadow.id}`,
        temu_sku_id: null,
        tiktok_seller_sku: null,
        default_pack_profile_id: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", shadow.id)
      .eq("account_id", accountId);
    if (clearErr) throw clearErr;

    const { data: hostRow } = await supabase
      .from("sku_mappings")
      .select("temu_sku_id, tiktok_seller_sku")
      .eq("id", shadow.hostId)
      .maybeSingle();
    const fill: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (shadow.temuSkuId && !hostRow?.temu_sku_id) fill.temu_sku_id = shadow.temuSkuId;
    if (shadow.tiktokSku && !hostRow?.tiktok_seller_sku) fill.tiktok_seller_sku = shadow.tiktokSku;
    if (Object.keys(fill).length > 1) {
      const { error } = await supabase
        .from("sku_mappings")
        .update(fill)
        .eq("id", shadow.hostId)
        .eq("account_id", accountId);
      if (error) throw error;
    }

    const { error: delErr } = await supabase
      .from("sku_mappings")
      .delete()
      .eq("id", shadow.id)
      .eq("account_id", accountId);
    if (delErr) throw delErr;
    deleted += 1;
  }

  return { shadows: shadows.length, salesMoved, salesMerged, levelsRemoved, packLinksMigrated, deleted };
}

/** Resolve a mapping id to its Amazon host when it is a channel shadow. */
export async function resolveStockHostMappingId(
  supabase: SupabaseClient,
  accountId: string,
  mappingId: string
): Promise<string> {
  const { data: m } = await supabase
    .from("sku_mappings")
    .select("id, temu_sku_id, tiktok_seller_sku")
    .eq("account_id", accountId)
    .eq("id", mappingId)
    .maybeSingle();
  if (!m) return mappingId;
  const keys: Array<{ platform: string; sku: string }> = [];
  if (m.temu_sku_id) keys.push({ platform: "temu", sku: String(m.temu_sku_id).trim() });
  if (m.tiktok_seller_sku) keys.push({ platform: "tiktok", sku: String(m.tiktok_seller_sku).trim() });
  for (const key of keys) {
    const { data: link } = await supabase
      .from("channel_sku_links")
      .select("sku_mapping_id")
      .eq("account_id", accountId)
      .eq("platform", key.platform)
      .ilike("external_sku", key.sku)
      .not("sku_mapping_id", "is", null)
      .maybeSingle();
    if (link?.sku_mapping_id && String(link.sku_mapping_id) !== mappingId) {
      return String(link.sku_mapping_id);
    }
  }
  return mappingId;
}
