"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { isAmazonGeneratedReturnSku } from "@/lib/amazon/ignored-skus";
import { createClient } from "@/lib/supabase/client";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { applyCogsVersion, applyCogsVersions, recalculateReportsFromEffectiveDate } from "@/lib/cogs/apply-cogs-version";
import { cleanupShadowPackLinks } from "@/app/(portal)/inventory/actions";

type ListingRow = {
  marketplace_id: string;
  seller_sku: string;
  asin: string | null;
  title: string | null;
  price: number | null;
  quantity: number | null;
  fulfillment_channel: string | null;
  status: string | null;
  synced_at: string;
};

type MappingRow = { id: string; amazon_sku: string | null; amazon_asin: string | null; sku_catalog: unknown };
type CogsRow = {
  sku: string;
  unit_cost: number;
  includes_vat: boolean;
  shipping_cost: number | null;
  handling_cost: number | null;
  effective_from: string | null;
  sku_mapping_id: string | null;
  updated_at?: string | null;
};
type ChannelLink = {
  id: string;
  platform: "temu" | "tiktok";
  external_sku: string;
  sku_mapping_id: string | null;
  temu_goods_id: string | null;
  label: string | null;
};

type SkuView = {
  sku: string;
  asin: string | null;
  title: string;
  productName: string | null;
  mappingId: string | null;
  marketplaces: string[];
  channel: "fba" | "fbm" | "both";
  status: "Active" | "Inactive" | "Incomplete" | "Unknown";
  price: number | null;
  priceMarketplace: string | null;
  cost: number | null;
  costIncludesVat: boolean;
  shipping: number;
  handling: number;
  effectiveFrom: string | null;
  versions: Array<{ effectiveFrom: string; unitCost: number; includesVat: boolean }>;
  layers: Array<{ receivedOn: string; unitCost: number; qtyRemaining: number; source: string }>;
};

const MARKET_LABEL: Record<string, string> = {
  A1F83G8C2ARO7P: "UK",
  A1PA6795UKMFR9: "DE",
  A13V1IB3VIYZZH: "FR",
  APJ6JRA9NG5V4: "IT",
  A1RKKUPIHCS9HS: "ES",
  A1805IZSGTT6HS: "NL",
  A2NODRKZP88ZB9: "SE",
  A1C3SOZRARQ6R3: "PL",
  AMEN7PMS3EDWL: "BE",
  A2VIGQ35RCS4UG: "AE",
  A17E79C6D8DWNP: "SA",
  A33AVAJ2PDY3EV: "TR",
  ARBP9OOSHTCHU: "EG",
  A21TJRUUN4KGV: "IN",
  ATVPDKIKX0DER: "US",
  A2EUQ1WTGCTBG2: "CA",
  A1AM78C64UM0Y8: "MX",
  A2Q3Y263D00KWC: "BR",
  A1VC38T7YXB528: "JP",
  A39IBJ37TRP1C6: "AU",
  A19VAU5U5O7RUS: "SG",
};
const HOME = "A1F83G8C2ARO7P";

function marketLabel(id: string) {
  return MARKET_LABEL[id] || id.slice(0, 6);
}

function fmtMoney(v: number | null) {
  return v == null ? "—" : `£${v.toFixed(2)}`;
}

/** Column is ex VAT. A cost stored inclusive of VAT is shown and edited as the net amount. */
const todayIso = () => new Date().toISOString().slice(0, 10);

function exVat(amount: number, includesVat: boolean, vatRatePct: number) {
  if (!includesVat || !(vatRatePct > 0)) return amount;
  return Math.round((amount / (1 + vatRatePct / 100)) * 100) / 100;
}

function incVat(amount: number, includesVat: boolean, vatRatePct: number) {
  if (includesVat || !(vatRatePct > 0)) return amount;
  return Math.round(amount * (1 + vatRatePct / 100) * 100) / 100;
}

function saleOrder(a: { source: string; receivedOn: string }, b: { source: string; receivedOn: string }) {
  const rank = (source: string) => (source === "purchase_order" ? 1 : 0);
  return rank(a.source) - rank(b.source) || a.receivedOn.localeCompare(b.receivedOn);
}

/** Cost of the units that sell next. PO receipts are ex VAT. Older stock uses the catalogue VAT flag when the amount still matches it. */
function currentStockCost(row: SkuView, vatRatePct: number) {
  const layer = row.layers.filter((item) => item.qtyRemaining > 0).slice().sort(saleOrder)[0];
  if (!layer) {
    if (row.cost == null) return null;
    const ex = exVat(row.cost, row.costIncludesVat, vatRatePct);
    return { ex, inc: incVat(row.cost, row.costIncludesVat, vatRatePct), from: row.effectiveFrom, units: null as number | null, source: null as string | null };
  }
  const matchesGrossCatalogue = layer.source !== "purchase_order" && row.costIncludesVat && row.cost != null && Math.abs(layer.unitCost - row.cost) < 0.005;
  const ex = matchesGrossCatalogue ? exVat(layer.unitCost, true, vatRatePct) : layer.unitCost;
  return { ex, inc: incVat(ex, false, vatRatePct), from: layer.receivedOn, units: layer.qtyRemaining, source: layer.source };
}

export default function AmazonListingsPanel({ accountId, canEdit, vatRatePct }: { accountId: string; canEdit: boolean; vatRatePct: number }) {
  const [rows, setRows] = useState<SkuView[]>([]);
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [connected, setConnected] = useState<boolean>(true);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "inactive">("active");
  const [channelFilter, setChannelFilter] = useState<"all" | "fba" | "fbm">("all");
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [shipEdit, setShipEdit] = useState<Record<string, string>>({});
  const [handleEdit, setHandleEdit] = useState<Record<string, string>>({});
  const [dates, setDates] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [links, setLinks] = useState<ChannelLink[]>([]);
  const [amazonByMapping, setAmazonByMapping] = useState<Record<string, string>>({});
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadPlatform, setUploadPlatform] = useState<"temu" | "tiktok">("temu");
  const [uploadText, setUploadText] = useState("");
  const [uploading, setUploading] = useState(false);
  const [historySku, setHistorySku] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const supabase = createClient();
      const [listingsRes, mappingsRes, cogsRes, linksRes, credRes, historyRes, layerRes] = await Promise.all([
        fetchAllRows<ListingRow>((from, to) =>
          supabase
            .from("amazon_listings")
            .select("marketplace_id, seller_sku, asin, title, price, quantity, fulfillment_channel, status, synced_at")
            .eq("account_id", accountId)
            .order("seller_sku", { ascending: true })
            .order("marketplace_id", { ascending: true })
            .range(from, to)
        ),
        fetchAllRows<MappingRow>((from, to) =>
          supabase
            .from("sku_mappings")
            .select("id, amazon_sku, amazon_asin, sku_catalog:sku_catalog_id(product_name)")
            .eq("account_id", accountId)
            .not("amazon_sku", "is", null)
            .order("id", { ascending: true })
            .range(from, to)
        ),
        fetchAllRows<CogsRow>((from, to) =>
          supabase
            .from("cogs")
            .select("sku, unit_cost, includes_vat, shipping_cost, handling_cost, effective_from, sku_mapping_id, updated_at")
            .eq("account_id", accountId)
            .order("sku", { ascending: true })
            .range(from, to)
        ),
        fetchAllRows<ChannelLink>((from, to) =>
          supabase
            .from("channel_sku_links")
            .select("id, platform, external_sku, sku_mapping_id, temu_goods_id, label")
            .eq("account_id", accountId)
            .order("external_sku", { ascending: true })
            .range(from, to)
        ),
        supabase.from("account_amazon_credentials").select("listings_synced_at, listings_sync_error, refresh_token_encrypted").eq("account_id", accountId).eq("provider", "sp-api").maybeSingle(),
        fetchAllRows<{ sku: string; effective_from: string; unit_cost: number; includes_vat: boolean }>((from, to) =>
          supabase.from("cogs_history").select("sku, effective_from, unit_cost, includes_vat").eq("account_id", accountId).order("effective_from", { ascending: true }).range(from, to)
        ),
        fetchAllRows<{ sku: string; received_on: string; unit_cost: number; qty_remaining: number; source: string }>((from, to) =>
          supabase.from("cogs_layers").select("sku, received_on, unit_cost, qty_remaining, source").eq("account_id", accountId).gt("qty_remaining", 0).order("received_on", { ascending: true }).range(from, to)
        ),
      ]);
      if (listingsRes.error) throw listingsRes.error;
      if (mappingsRes.error) throw mappingsRes.error;
      if (cogsRes.error) throw cogsRes.error;
      if (linksRes.error) throw linksRes.error;
      if (historyRes.error) throw historyRes.error;
      if (layerRes.error) throw layerRes.error;
      setLinks(linksRes.data || []);

      const cred = credRes.data as { listings_synced_at?: string | null; listings_sync_error?: string | null; refresh_token_encrypted?: string | null } | null;
      setSyncedAt(cred?.listings_synced_at || null);
      setSyncError(cred?.listings_sync_error || null);
      setConnected(!!cred?.refresh_token_encrypted);

      const mappingBySku = new Map<string, { id: string; asin: string | null; productName: string | null }>();
      const amazonSkuByMapping: Record<string, string> = {};
      for (const m of mappingsRes.data || []) {
        const name = ((Array.isArray(m.sku_catalog) ? m.sku_catalog[0] : m.sku_catalog) as { product_name?: string } | null)?.product_name || null;
        if (m.amazon_sku) {
          mappingBySku.set(String(m.amazon_sku).trim().toUpperCase(), { id: m.id, asin: m.amazon_asin, productName: name });
          amazonSkuByMapping[m.id] = m.amazon_sku;
        }
      }
      setAmazonByMapping(amazonSkuByMapping);
      const costBySku = new Map<string, CogsRow>();
      const costByMapping = new Map<string, CogsRow>();
      const newer = (next: CogsRow, prev: CogsRow | undefined) =>
        !prev || String(next.updated_at || "") >= String(prev.updated_at || "");
      for (const c of cogsRes.data || []) {
        const key = String(c.sku).trim().toUpperCase();
        if (newer(c, costBySku.get(key))) costBySku.set(key, c);
        if (c.sku_mapping_id && newer(c, costByMapping.get(c.sku_mapping_id))) costByMapping.set(c.sku_mapping_id, c);
      }

      const versionsBySku = new Map<string, SkuView["versions"]>();
      for (const row of historyRes.data || []) {
        const key = String(row.sku).trim().toUpperCase();
        const list = versionsBySku.get(key) || [];
        const effectiveFrom = String(row.effective_from).slice(0, 10);
        if (!list.some((item) => item.effectiveFrom === effectiveFrom && item.unitCost === Number(row.unit_cost))) {
          list.push({ effectiveFrom, unitCost: Number(row.unit_cost), includesVat: !!row.includes_vat });
        }
        versionsBySku.set(key, list);
      }
      const layersBySku = new Map<string, SkuView["layers"]>();
      for (const row of layerRes.data || []) {
        const key = String(row.sku).trim().toUpperCase();
        const list = layersBySku.get(key) || [];
        list.push({
          receivedOn: String(row.received_on).slice(0, 10),
          unitCost: Number(row.unit_cost),
          qtyRemaining: Number(row.qty_remaining),
          source: row.source,
        });
        layersBySku.set(key, list);
      }

      const grouped = new Map<string, ListingRow[]>();
      for (const l of listingsRes.data || []) {
        if (isAmazonGeneratedReturnSku(l.seller_sku)) continue;
        const key = l.seller_sku.trim().toUpperCase();
        grouped.set(key, [...(grouped.get(key) || []), l]);
      }

      const views: SkuView[] = [];
      for (const [key, list] of grouped) {
        const home = list.find((l) => l.marketplace_id === HOME) || list.find((l) => l.status === "Active") || list[0];
        const mapping = mappingBySku.get(key) || null;
        const cost = costBySku.get(key) || (mapping ? costByMapping.get(mapping.id) : undefined) || null;
        const channels = new Set(list.map((l) => l.fulfillment_channel));
        const statuses = new Set(list.map((l) => l.status));
        views.push({
          sku: home.seller_sku,
          asin: home.asin || mapping?.asin || list.find((l) => l.asin)?.asin || null,
          title: home.title || list.find((l) => l.title)?.title || "",
          productName: mapping?.productName || null,
          mappingId: mapping?.id || null,
          marketplaces: Array.from(new Set(list.map((l) => l.marketplace_id))).sort((a, b) => (a === HOME ? -1 : b === HOME ? 1 : marketLabel(a).localeCompare(marketLabel(b)))),
          channel: channels.has("fba") && channels.has("fbm") ? "both" : channels.has("fba") ? "fba" : "fbm",
          status: statuses.has("Active") ? "Active" : statuses.has("Incomplete") ? "Incomplete" : statuses.has("Inactive") ? "Inactive" : "Unknown",
          price: home.price,
          priceMarketplace: home.price == null ? null : home.marketplace_id,
          cost: cost ? Number(cost.unit_cost) : null,
          costIncludesVat: !!cost?.includes_vat,
          shipping: Number(cost?.shipping_cost || 0),
          handling: Number(cost?.handling_cost || 0),
          effectiveFrom: cost?.effective_from ? String(cost.effective_from).slice(0, 10) : null,
          versions: versionsBySku.get(key) || [],
          layers: layersBySku.get(key) || [],
        });
      }
      views.sort((a, b) => (a.status === b.status ? a.sku.localeCompare(b.sku) : a.status === "Active" ? -1 : b.status === "Active" ? 1 : a.sku.localeCompare(b.sku)));
      setRows(views);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load Amazon listings.");
    } finally {
      setLoading(false);
    }
  }, [accountId]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter === "active" && r.status !== "Active") return false;
      if (statusFilter === "inactive" && r.status === "Active") return false;
      if (channelFilter !== "all" && r.channel !== "both" && r.channel !== channelFilter) return false;
      if (onlyMissing && r.cost != null) return false;
      if (q) {
        const linked = r.mappingId
          ? links.filter((l) => l.sku_mapping_id === r.mappingId).map((l) => `${l.external_sku} ${l.temu_goods_id || ""}`).join(" ")
          : "";
        if (!`${r.sku} ${r.asin || ""} ${r.title} ${r.productName || ""} ${linked}`.toLowerCase().includes(q)) return false;
      }
      return true;
    });
  }, [rows, links, search, statusFilter, channelFilter, onlyMissing]);

  const stats = useMemo(() => {
    const active = rows.filter((r) => r.status === "Active");
    return {
      total: rows.length,
      active: active.length,
      withCost: rows.filter((r) => r.cost != null).length,
      activeMissing: active.filter((r) => r.cost == null).length,
    };
  }, [rows]);

  const syncNow = async () => {
    setSyncing(true);
    setNotice(null);
    setError(null);
    try {
      let pulled = 0;
      let added = 0;
      const doneMarkets: string[] = [];
      let stalls = 0;
      let timeouts = 0;
      for (let round = 0; round < 60; round += 1) {
        const controller = new AbortController();
        const abortTimer = window.setTimeout(() => controller.abort(), 95_000);
        let res: Response;
        let text: string;
        try {
          res = await fetch("/api/amazon/listings/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ accountId, marketplaceIds: ["A1F83G8C2ARO7P"], newSkusOnly: true }),
            signal: controller.signal,
          });
          text = await res.text();
        } catch (err) {
          window.clearTimeout(abortTimer);
          if (err instanceof DOMException && err.name === "AbortError") {
            timeouts += 1;
            if (timeouts >= 6) {
              throw new Error(
                "Amazon listings sync kept timing out in the browser. Wait a minute and press Sync again — rows already pulled stay on this page."
              );
            }
            setNotice(`Waiting on Amazon… retrying (${timeouts}/6). Keep this tab open.`);
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          }
          throw err;
        }
        window.clearTimeout(abortTimer);
        let json: {
          ok?: boolean;
          error?: string;
          pending?: boolean;
          complete?: boolean;
          listings?: number;
          newMappings?: number;
          remainingMarketplaces?: number;
          pendingMarketplaceId?: string | null;
          marketplaces?: Array<{ marketplaceId: string; ok: boolean; rows: number; error?: string }>;
          warnings?: string[];
        };
        try {
          json = JSON.parse(text) as typeof json;
        } catch {
          const plain = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          // Hobby functions hard-stop around 60s. Listings may already be stored —
          // retry so mapping / next marketplace can finish instead of failing the whole sync.
          if (/FUNCTION_INVOCATION_TIMEOUT|Task timed out|timed out/i.test(plain) || res.status === 504) {
            timeouts += 1;
            if (timeouts >= 6) {
              throw new Error("Amazon listings sync kept timing out on the server. Wait a minute and press Sync again — rows already pulled stay on this page.");
            }
            setNotice(`Server hit its time limit mid-sync — continuing (${timeouts}/6)…`);
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          throw new Error(plain.slice(0, 220) || `Listings sync failed (${res.status}).`);
        }
        timeouts = 0;
        if (!res.ok || json.ok === false) {
          throw new Error(json.error || json.warnings?.[0] || json.marketplaces?.find((m) => m.error)?.error || "Listings sync failed.");
        }
        const fresh = (json.marketplaces || []).filter((m) => m.ok);
        pulled += json.listings || 0;
        added += json.newMappings || 0;
        for (const m of fresh) {
          const label = marketLabel(m.marketplaceId);
          if (!doneMarkets.includes(label)) doneMarkets.push(label);
        }
        if (json.pending) stalls += 1;
        else stalls = 0;
        // Amazon listings reports often need 1–3 minutes. We reuse the same report id
        // across rounds, so allow more waits before giving up.
        if (stalls >= 12) {
          throw new Error("Amazon is still preparing this marketplace's report. Wait a minute and press sync again. Listings already stored stay on this page.");
        }
        if (json.complete && pulled === 0 && doneMarkets.length === 0 && added === 0) {
          const hint = json.warnings?.join(" ") || "";
          throw new Error(
            hint ||
              "Sync finished without pulling any listings. Check the Amazon connection has marketplace access, then try again."
          );
        }
        const waitingOn = json.pendingMarketplaceId ? marketLabel(json.pendingMarketplaceId) : "";
        const progressLabel = doneMarkets.length
          ? doneMarkets.join(", ")
          : json.pending
            ? `waiting on Amazon${waitingOn ? ` (${waitingOn})` : ""}`
            : added
              ? "mapping SKUs"
              : "starting";
        setNotice(
          json.complete
            ? `Listings are up to date${doneMarkets.length || added ? ` (${doneMarkets.join(", ") || "catalog"} refreshed, ${pulled.toLocaleString("en-GB")} rows${added ? `, ${added.toLocaleString("en-GB")} SKUs mapped` : ""})` : ""}.`
            : `Refreshing… ${progressLabel}. ${json.remainingMarketplaces ?? "?"} step${json.remainingMarketplaces === 1 ? "" : "s"} left.`
        );
        // Partial success — reload so the user sees UK rows while EU markets continue.
        if (fresh.length > 0 || (json.newMappings || 0) > 0) {
          await load();
        }
        if (json.complete) break;
        if (json.pending) {
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Listings sync failed.");
    } finally {
      setSyncing(false);
      // Always reload — a timed-out call may still have stored thousands of rows.
      await load();
    }
  };

  const dirtySkus = useMemo(() => {
    const keys = new Set<string>();
    for (const sku of Object.keys(editing)) {
      if (String(editing[sku] ?? "").trim() !== "") keys.add(sku);
    }
    for (const sku of Object.keys(shipEdit)) keys.add(sku);
    for (const sku of Object.keys(handleEdit)) keys.add(sku);
    return Array.from(keys);
  }, [editing, shipEdit, handleEdit]);

  const saveCost = async (row: SkuView, opts?: { skipReload?: boolean }) => {
    const shown = currentStockCost(row, vatRatePct);
    const raw = editing[row.sku] ?? (shown ? shown.ex.toFixed(2) : "");
    const value = Number(raw);
    if (!raw || !Number.isFinite(value) || value < 0) {
      throw new Error(`Enter a unit cost for ${row.sku} before saving shipping or handling.`);
    }
    const shipRaw = row.channel === "fba" ? "0" : shipEdit[row.sku] ?? String(row.shipping ?? 0);
    const handleRaw = handleEdit[row.sku] ?? String(row.handling ?? 0);
    const shippingCost = Math.max(0, Number(shipRaw) || 0);
    const handlingCost = Math.max(0, Number(handleRaw) || 0);
    const effectiveFrom = (dates[row.sku] || row.effectiveFrom || todayIso()).slice(0, 10);
    setSaving(row.sku);
    setError(null);
    try {
      const supabase = createClient();
      if (shown?.source === "purchase_order" && shown.from) {
        const { error: layerError } = await supabase
          .from("cogs_layers")
          .update({ unit_cost: value })
          .eq("account_id", accountId)
          .eq("sku", row.sku)
          .eq("source", "purchase_order")
          .eq("received_on", shown.from);
        if (layerError) throw layerError;
      } else {
        await applyCogsVersion(supabase, accountId, {
          productName: row.productName || row.title || row.sku,
          sku: row.sku,
          unitCost: value,
          includesVat: false, // the figure in the box is already ex VAT
          shippingCost,
          handlingCost,
          effectiveFrom,
          mappingId: row.mappingId,
        });
        await supabase.from("cogs_layers").update({ unit_cost: value }).eq("account_id", accountId).eq("sku", row.sku).eq("source", "opening");
      }
      setEditing((e) => {
        const n = { ...e };
        delete n[row.sku];
        return n;
      });
      setShipEdit((e) => {
        const n = { ...e };
        delete n[row.sku];
        return n;
      });
      setHandleEdit((e) => {
        const n = { ...e };
        delete n[row.sku];
        return n;
      });
      setDates((d) => {
        const n = { ...d };
        delete n[row.sku];
        return n;
      });
      if (!opts?.skipReload) await load();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not save cost.";
      setError(message);
      if (opts?.skipReload) throw err;
    } finally {
      setSaving(null);
    }
  };

  const saveAllCosts = async () => {
    const pending = rows.filter((r) => dirtySkus.includes(r.sku));
    if (pending.length === 0) return;
    setSaving("__all__");
    setError(null);
    setNotice(null);
    try {
      const inputs = pending.map((row) => {
        const raw = editing[row.sku] ?? (row.cost != null ? exVat(row.cost, row.costIncludesVat, vatRatePct).toFixed(2) : "");
        const value = Number(raw);
        if (!raw || !Number.isFinite(value) || value < 0) {
          throw new Error(`Enter a unit cost for ${row.sku} before saving shipping or handling.`);
        }
        const shipRaw = row.channel === "fba" ? "0" : shipEdit[row.sku] ?? String(row.shipping ?? 0);
        const handleRaw = handleEdit[row.sku] ?? String(row.handling ?? 0);
        return {
          sku: row.sku,
          productName: row.productName || row.title || row.sku,
          unitCost: value,
          includesVat: false,
          shippingCost: Math.max(0, Number(shipRaw) || 0),
          handlingCost: Math.max(0, Number(handleRaw) || 0),
          effectiveFrom: (dates[row.sku] || row.effectiveFrom || todayIso()).slice(0, 10),
          mappingId: row.mappingId,
        };
      });
      const savedSkus = new Set(inputs.map((input) => input.sku));
      await applyCogsVersions(createClient(), accountId, inputs, { skipRecalc: true });
      const bySku = new Map(inputs.map((input) => [input.sku, input]));
      setRows((current) =>
        current.map((row) => {
          const saved = bySku.get(row.sku);
          if (!saved) return row;
          return {
            ...row,
            cost: saved.unitCost,
            costIncludesVat: false,
            shipping: saved.shippingCost,
            handling: saved.handlingCost,
            effectiveFrom: saved.effectiveFrom,
          };
        })
      );
      setEditing((current) => {
        const next = { ...current };
        for (const sku of savedSkus) delete next[sku];
        return next;
      });
      setShipEdit((current) => {
        const next = { ...current };
        for (const sku of savedSkus) delete next[sku];
        return next;
      });
      setHandleEdit((current) => {
        const next = { ...current };
        for (const sku of savedSkus) delete next[sku];
        return next;
      });
      setDates((current) => {
        const next = { ...current };
        for (const sku of savedSkus) delete next[sku];
        return next;
      });
      setNotice(`Saved ${inputs.length} cost${inputs.length === 1 ? "" : "s"}.`);
      const earliest = inputs.map((input) => input.effectiveFrom).sort()[0];
      void recalculateReportsFromEffectiveDate(createClient(), accountId, earliest).catch((err) => {
        setError(err instanceof Error ? `Costs are saved. Reports could not be refreshed: ${err.message}` : "Costs are saved. Reports could not be refreshed.");
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save costs.");
    } finally {
      setSaving(null);
    }
  };

  const toggleLink = async (link: ChannelLink, mappingId: string | null) => {
    setError(null);
    const previous = link.sku_mapping_id;
    setLinks((list) => list.map((item) => (item.id === link.id ? { ...item, sku_mapping_id: mappingId } : item)));
    try {
      const supabase = createClient();
      const { error: updateError } = await supabase
        .from("channel_sku_links")
        .update({ sku_mapping_id: mappingId, updated_at: new Date().toISOString() })
        .eq("id", link.id)
        .eq("account_id", accountId);
      if (updateError) throw updateError;
      if (mappingId && link.platform === "temu" && link.temu_goods_id) {
        const { data: mapping } = await supabase
          .from("sku_mappings")
          .select("sku_catalog_id, sku_catalog:sku_catalog_id(temu_goods_id)")
          .eq("id", mappingId)
          .maybeSingle();
        const catalogRaw = (mapping as { sku_catalog_id?: string; sku_catalog?: { temu_goods_id?: string | null } | { temu_goods_id?: string | null }[] | null } | null);
        const catalog = Array.isArray(catalogRaw?.sku_catalog) ? catalogRaw?.sku_catalog[0] : catalogRaw?.sku_catalog;
        if (catalogRaw?.sku_catalog_id && !String(catalog?.temu_goods_id || "").trim()) {
          await supabase.from("sku_catalog").update({ temu_goods_id: link.temu_goods_id }).eq("id", catalogRaw.sku_catalog_id);
        }
      }
      // Linking a channel SKU onto an Amazon host: copy the id onto the host
      // and permanently merge any leftover channel-only duplicate mapping.
      if (mappingId && link.external_sku) {
        const external = link.external_sku.trim();
        if (link.platform === "temu") {
          const { data: host } = await supabase
            .from("sku_mappings")
            .select("temu_sku_id")
            .eq("id", mappingId)
            .maybeSingle();
          if (!host?.temu_sku_id) {
            await supabase.from("sku_mappings").update({ temu_sku_id: external }).eq("id", mappingId);
          }
        } else if (link.platform === "tiktok") {
          const { data: host } = await supabase
            .from("sku_mappings")
            .select("tiktok_seller_sku")
            .eq("id", mappingId)
            .maybeSingle();
          if (!host?.tiktok_seller_sku) {
            await supabase.from("sku_mappings").update({ tiktok_seller_sku: external }).eq("id", mappingId);
          }
        }
        await cleanupShadowPackLinks(accountId);
      }
    } catch (err) {
      setLinks((list) => list.map((item) => (item.id === link.id ? { ...item, sku_mapping_id: previous } : item)));
      setError(err instanceof Error ? err.message : "Could not update the SKU link.");
    }
  };

  const uploadSkus = async () => {
    const parsed = new Map<string, string | null>();
    for (const line of uploadText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /^(sku|temu sku|tiktok sku|seller sku)\b/i.test(trimmed)) continue;
      const parts = trimmed.split(/[,;\t]/).map((part) => part.trim()).filter(Boolean);
      if (!parts[0]) continue;
      parsed.set(parts[0].toUpperCase(), parts[1] ? parts[1].toUpperCase() : null);
    }
    if (parsed.size === 0) {
      setError("Paste at least one SKU. One per line, or SKU, Goods ID for Temu.");
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const supabase = createClient();
      const payload = Array.from(parsed, ([sku, goodsId]) => {
        const row: { account_id: string; platform: "temu" | "tiktok"; external_sku: string; temu_goods_id?: string } = {
          account_id: accountId,
          platform: uploadPlatform,
          external_sku: sku,
        };
        if (uploadPlatform === "temu" && goodsId) row.temu_goods_id = goodsId;
        return row;
      });
      for (let i = 0; i < payload.length; i += 400) {
        const { error: upsertError } = await supabase.from("channel_sku_links").upsert(payload.slice(i, i + 400), {
          onConflict: "account_id,platform,external_sku",
        });
        if (upsertError) throw upsertError;
      }
      setUploadText("");
      setNotice(`Uploaded ${parsed.size.toLocaleString("en-GB")} ${uploadPlatform === "temu" ? "Temu" : "TikTok"} SKU${parsed.size === 1 ? "" : "s"}. Tick them on the matching Amazon rows.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  };

  const unlinkedTemu = links.filter((link) => link.platform === "temu" && !link.sku_mapping_id).length;
  const unlinkedTiktok = links.filter((link) => link.platform === "tiktok" && !link.sku_mapping_id).length;

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Amazon listings</h2>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            Every seller SKU and ASIN on the connected Amazon account. Unit cost and FBM shipping are entered ex VAT — VAT is reclaimed on both. Handling is a non-VAT cost for FBA and FBM. FBA rows have no shipping. Costs also apply to Temu or TikTok SKUs ticked on the row.
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {syncedAt ? `Last full refresh ${new Date(syncedAt).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}` : rows.length ? "Partial refresh so far — run listings sync again for remaining marketplaces." : "Not synced yet."}
            {syncError ? <span className="ml-2 text-rose-600">Last error: {syncError}</span> : null}
          </p>
        </div>
        {canEdit ? (
          <button type="button" onClick={syncNow} disabled={syncing || !connected} className="rounded-lg bg-plum-700 px-3 py-2 text-sm font-semibold text-white hover:bg-plum-800 disabled:opacity-50" title={connected ? "" : "Connect Amazon SP-API first"}>
            {syncing ? "Checking Amazon.co.uk for new products…" : "Check for new UK products"}
          </button>
        ) : null}
      </div>

      {canEdit ? (
        <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="max-w-3xl text-sm text-slate-700">
              Upload Temu and TikTok SKUs only, then tick the ones that are the same item as an Amazon row. One channel SKU can be ticked on one Amazon SKU. {unlinkedTemu.toLocaleString("en-GB")} Temu and {unlinkedTiktok.toLocaleString("en-GB")} TikTok SKUs are still unticked.
            </p>
            <button type="button" onClick={() => setUploadOpen((open) => !open)} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800">
              {uploadOpen ? "Close upload" : "Upload SKUs"}
            </button>
          </div>
          {uploadOpen ? (
            <div className="mt-3 grid gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <select value={uploadPlatform} onChange={(e) => setUploadPlatform(e.target.value as "temu" | "tiktok")} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm">
                  <option value="temu">Temu SKU ID</option>
                  <option value="tiktok">TikTok seller SKU</option>
                </select>
                <span className="text-xs text-slate-500">{uploadPlatform === "temu" ? "One SKU per line. Optional second column: Goods ID, used to split Temu ads." : "One seller SKU per line."}</span>
              </div>
              <textarea value={uploadText} onChange={(e) => setUploadText(e.target.value)} rows={6} placeholder={uploadPlatform === "temu" ? "175921234567890, 601234567890123\n175921234567891" : "SELLER-SKU-1\nSELLER-SKU-2"} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs" />
              <div>
                <button type="button" onClick={() => void uploadSkus()} disabled={uploading || !uploadText.trim()} className="rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-40">
                  {uploading ? "Uploading…" : "Add to the SKU list"}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p> : null}
      {notice ? <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</p> : null}

      <div className="mt-3 grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
        <Stat label="SKUs listed" value={stats.total} />
        <Stat label="Active" value={stats.active} />
        <Stat label="With cost" value={stats.withCost} />
        <Stat label="Active, cost missing" value={stats.activeMissing} warn={stats.activeMissing > 0} />
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search SKU, ASIN, title…" className="w-64 rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} className="rounded-lg border border-slate-300 px-2 py-1.5 text-sm">
          <option value="active">Active only</option>
          <option value="inactive">Inactive / incomplete</option>
          <option value="all">All statuses</option>
        </select>
        <select value={channelFilter} onChange={(e) => setChannelFilter(e.target.value as typeof channelFilter)} className="rounded-lg border border-slate-300 px-2 py-1.5 text-sm">
          <option value="all">FBA + FBM</option>
          <option value="fba">FBA</option>
          <option value="fbm">FBM</option>
        </select>
        <label className="flex items-center gap-1 text-sm text-slate-600"><input type="checkbox" checked={onlyMissing} onChange={(e) => setOnlyMissing(e.target.checked)} /> cost missing only</label>
        {canEdit && dirtySkus.length > 0 ? (
          <button
            type="button"
            onClick={() => void saveAllCosts()}
            disabled={saving != null}
            className="rounded-lg bg-plum-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-plum-800 disabled:opacity-50"
          >
            {saving === "__all__" ? `Saving ${dirtySkus.length}…` : `Save all (${dirtySkus.length})`}
          </button>
        ) : null}
        <span className="ml-auto text-xs text-slate-500">{filtered.length} of {rows.length}</span>
      </div>

      {loading ? (
        <p className="mt-4 text-sm text-slate-500">Loading listings…</p>
      ) : rows.length === 0 ? (
        <p className="mt-4 rounded-lg border border-dashed border-slate-300 px-3 py-6 text-center text-sm text-slate-500">
          {connected ? "No listings pulled yet. Press “Sync listings from Amazon”." : "Connect the Amazon SP-API account in Settings to pull listings."}
        </p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">SKU</th>
                <th className="px-3 py-2">ASIN</th>
                <th className="px-3 py-2">Product Title</th>
                <th className="px-3 py-2">Channel</th>
                <th className="px-3 py-2">Markets</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2 text-right">Price</th>
                <th className="px-3 py-2">Effective from</th>
                <th className="px-3 py-2 text-right">Cost (ex VAT)</th>
                <th className="px-3 py-2 text-right">Shipping (ex VAT)</th>
                <th className="px-3 py-2 text-right">Handling</th>
                <th className="px-3 py-2">Temu SKUs</th>
                <th className="px-3 py-2">TikTok SKUs</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => (
                <Fragment key={r.sku}>
                <tr className="border-t border-slate-100 align-top">
                  <td className="px-3 py-2 font-mono text-xs">{r.sku}</td>
                  <td className="px-3 py-2 font-mono text-xs">{r.asin ? <a href={`https://www.amazon.co.uk/dp/${r.asin}`} target="_blank" rel="noreferrer" className="text-plum-700 hover:underline">{r.asin}</a> : "—"}</td>
                  <td className="max-w-[360px] truncate px-3 py-2 text-slate-700" title={r.title}>{r.title || "—"}</td>
                  <td className="px-3 py-2">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${r.channel === "fba" ? "bg-amber-50 text-amber-800" : r.channel === "fbm" ? "bg-sky-50 text-sky-800" : "bg-violet-50 text-violet-800"}`}>{r.channel === "both" ? "FBA + FBM" : r.channel.toUpperCase()}</span>
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-600">{r.marketplaces.map(marketLabel).join(" · ")}</td>
                  <td className="px-3 py-2"><span className={`text-xs font-medium ${r.status === "Active" ? "text-emerald-700" : "text-slate-500"}`}>{r.status}</span></td>
                  <td className="px-3 py-2 text-right">{fmtMoney(r.price)}{r.priceMarketplace && r.priceMarketplace !== HOME ? <span className="block text-[10px] text-slate-400">{marketLabel(r.priceMarketplace)}</span> : null}</td>
                  <td className="px-3 py-2">
                    {editing[r.sku] != null || (canEdit && r.cost == null && r.layers.length === 0) ? (
                      <input
                        type="date"
                        value={dates[r.sku] || r.effectiveFrom || todayIso()}
                        onChange={(e) => setDates({ ...dates, [r.sku]: e.target.value })}
                        className="rounded-md border border-slate-300 px-1 py-1 text-xs"
                      />
                    ) : (
                      <span className="text-xs text-slate-600">{currentStockCost(r, vatRatePct)?.from || r.effectiveFrom || "—"}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {(() => {
                      const shown = currentStockCost(r, vatRatePct);
                      if (shown && editing[r.sku] == null) {
                        return (
                          <div className="text-right">
                            <button
                              type="button"
                              className="font-medium text-slate-900 hover:underline"
                              disabled={!canEdit}
                              title={shown.units != null ? "Cost of the units that sell next. Edit it to change that layer." : "Change cost"}
                              onClick={() => {
                                setEditing({ ...editing, [r.sku]: shown.ex.toFixed(2) });
                                setDates((d) => ({ ...d, [r.sku]: d[r.sku] || r.effectiveFrom || todayIso() }));
                              }}
                            >
                              {fmtMoney(shown.ex)}
                            </button>
                            <span className="block text-[10px] text-slate-400">{fmtMoney(shown.inc)} inc VAT</span>
                            {shown.units != null ? <span className="block text-[10px] text-slate-400">{shown.units.toLocaleString("en-GB")} left at this cost</span> : null}
                            {r.versions.filter((version, index, all) => all.findIndex((item) => item.effectiveFrom === version.effectiveFrom) === index).length > 1 || r.layers.some((layer) => layer.source === "purchase_order") ? (
                              <button type="button" className="text-[10px] font-semibold text-plum-700 hover:underline" onClick={() => setHistorySku((current) => current === r.sku ? null : r.sku)}>
                                {historySku === r.sku ? "Hide" : "History"}
                              </button>
                            ) : (
                              <span className="block text-[10px] text-slate-400">No earlier price</span>
                            )}
                          </div>
                        );
                      }
                      if (canEdit) {
                        return (
                      <span className="inline-flex items-center gap-1">
                        <input
                          value={editing[r.sku] ?? ""}
                          onChange={(e) => setEditing({ ...editing, [r.sku]: e.target.value })}
                          onKeyDown={(e) => { if (e.key === "Enter") void saveCost(r); if (e.key === "Escape") setEditing((x) => { const n = { ...x }; delete n[r.sku]; return n; }); }}
                          placeholder="0.00"
                          inputMode="decimal"
                          className={`w-24 rounded-md border px-2 py-1 text-right text-sm ${r.cost == null ? "border-amber-400 bg-amber-50/40" : "border-slate-300"}`}
                        />
                        <button type="button" onClick={() => void saveCost(r)} disabled={saving === r.sku || !editing[r.sku]} className="rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white disabled:opacity-40">{saving === r.sku ? "…" : "Save"}</button>
                      </span>
                        );
                      }
                      return <span className="text-xs font-medium text-amber-700">cost missing</span>;
                    })()}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {r.channel === "fba" ? (
                      <span className="text-xs text-slate-400" title="Shipping is for FBM only">—</span>
                    ) : shipEdit[r.sku] != null ? (
                      <span className="inline-flex items-center justify-end gap-1">
                        <input
                          value={shipEdit[r.sku] ?? ""}
                          onChange={(e) => setShipEdit({ ...shipEdit, [r.sku]: e.target.value })}
                          onKeyDown={(e) => { if (e.key === "Enter") void saveCost(r); if (e.key === "Escape") setShipEdit((x) => { const n = { ...x }; delete n[r.sku]; return n; }); }}
                          placeholder="0.00"
                          inputMode="decimal"
                          title="FBM shipping, entered ex VAT"
                          className="w-20 rounded-md border border-slate-300 px-2 py-1 text-right text-sm"
                        />
                        <button type="button" onClick={() => void saveCost(r)} disabled={saving === r.sku} className="rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white disabled:opacity-40">{saving === r.sku ? "…" : "Save"}</button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="font-medium text-slate-900 hover:underline disabled:no-underline"
                        disabled={!canEdit || r.cost == null}
                        title={r.cost == null ? "Enter a unit cost first" : "FBM shipping, entered ex VAT. VAT is reclaimed like the unit cost."}
                        onClick={() => setShipEdit({ ...shipEdit, [r.sku]: r.shipping.toFixed(2) })}
                      >
                        {fmtMoney(r.shipping)}
                      </button>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {handleEdit[r.sku] != null ? (
                      <span className="inline-flex items-center justify-end gap-1">
                        <input
                          value={handleEdit[r.sku] ?? ""}
                          onChange={(e) => setHandleEdit({ ...handleEdit, [r.sku]: e.target.value })}
                          onKeyDown={(e) => { if (e.key === "Enter") void saveCost(r); if (e.key === "Escape") setHandleEdit((x) => { const n = { ...x }; delete n[r.sku]; return n; }); }}
                          placeholder="0.00"
                          inputMode="decimal"
                          title="Handling for FBA and FBM. Non-VAT."
                          className="w-20 rounded-md border border-slate-300 px-2 py-1 text-right text-sm"
                        />
                        <button type="button" onClick={() => void saveCost(r)} disabled={saving === r.sku} className="rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white disabled:opacity-40">{saving === r.sku ? "…" : "Save"}</button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="font-medium text-slate-900 hover:underline disabled:no-underline"
                        disabled={!canEdit || r.cost == null}
                        title={r.cost == null ? "Enter a unit cost first" : "Handling for FBA and FBM. Non-VAT — no reclaim."}
                        onClick={() => setHandleEdit({ ...handleEdit, [r.sku]: r.handling.toFixed(2) })}
                      >
                        {fmtMoney(r.handling)}
                      </button>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <ChannelPicker platform="temu" mappingId={r.mappingId} links={links} amazonByMapping={amazonByMapping} disabled={!canEdit} onToggle={(link, mappingId) => void toggleLink(link, mappingId)} />
                  </td>
                  <td className="px-3 py-2">
                    <ChannelPicker platform="tiktok" mappingId={r.mappingId} links={links} amazonByMapping={amazonByMapping} disabled={!canEdit} onToggle={(link, mappingId) => void toggleLink(link, mappingId)} />
                  </td>
                </tr>
                {historySku === r.sku ? (
                  <tr className="border-t border-slate-100 bg-slate-50">
                    <td colSpan={13} className="px-3 py-2">
                      <HistoryPanel sku={r} vatRatePct={vatRatePct} onClose={() => setHistorySku(null)} />
                    </td>
                  </tr>
                ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function HistoryPanel({ sku, vatRatePct, onClose }: { sku: SkuView | null; vatRatePct: number; onClose: () => void }) {
  if (!sku) return null;
  const versions = sku.versions.filter((version, index, all) => all.findIndex((item) => item.effectiveFrom === version.effectiveFrom && item.unitCost === version.unitCost) === index);
  const layerLabel = (source: string) => (source === "purchase_order" ? "PO receipt" : source === "adjustment" ? "Adjustment" : "Already in stock");
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-sm font-semibold text-slate-800">Cost history for {sku.sku}</p>
        <button type="button" className="rounded-lg bg-white px-2 py-1 text-xs font-semibold text-slate-700" onClick={onClose}>Close</button>
      </div>
      {versions.length > 1 ? (
        <table className="mb-3 min-w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
              <th className="px-2 py-1">Effective from</th>
              <th className="px-2 py-1 text-right">Cost (ex VAT)</th>
              <th className="px-2 py-1 text-right">Stored</th>
            </tr>
          </thead>
          <tbody>
            {versions.map((version) => (
              <tr key={`${version.effectiveFrom}-${version.unitCost}`} className="border-t border-slate-200">
                <td className="px-2 py-1">{version.effectiveFrom}</td>
                <td className="px-2 py-1 text-right">{fmtMoney(exVat(version.unitCost, version.includesVat, vatRatePct))}</td>
                <td className="px-2 py-1 text-right">{fmtMoney(version.unitCost)}{version.includesVat ? " inc VAT" : " ex VAT"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="text-sm text-slate-500">No earlier price version is stored. The figure on the row is the catalogue cost.</p>
      )}
      {sku.layers.length > 0 ? (
        <>
          <p className="mb-1 mt-3 text-xs font-semibold uppercase tracking-wide text-slate-500">Stock still on hand</p>
          <table className="min-w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-2 py-1">Received</th>
                <th className="px-2 py-1">Layer</th>
                <th className="px-2 py-1 text-right">Units left</th>
                <th className="px-2 py-1 text-right">Unit cost (ex VAT)</th>
              </tr>
            </thead>
            <tbody>
              {sku.layers
                .slice()
                .sort((a, b) => {
                  const rank = (source: string) => (source === "purchase_order" ? 1 : 0);
                  return rank(a.source) - rank(b.source) || a.receivedOn.localeCompare(b.receivedOn);
                })
                .map((layer) => (
                <tr key={`${layer.source}-${layer.receivedOn}-${layer.unitCost}`} className="border-t border-slate-200">
                  <td className="px-2 py-1">{layer.receivedOn}</td>
                  <td className="px-2 py-1">{layerLabel(layer.source)}</td>
                  <td className="px-2 py-1 text-right">{layer.qtyRemaining.toLocaleString("en-GB")}</td>
                  <td className="px-2 py-1 text-right">{fmtMoney(layer.unitCost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </div>
  );
}

function ChannelPicker({
  platform,
  mappingId,
  links,
  amazonByMapping,
  disabled,
  onToggle,
}: {
  platform: "temu" | "tiktok";
  mappingId: string | null;
  links: ChannelLink[];
  amazonByMapping: Record<string, string>;
  disabled: boolean;
  onToggle: (link: ChannelLink, mappingId: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const mine = links.filter((link) => link.platform === platform && link.sku_mapping_id === mappingId);
  const label = mine.length === 0 ? "Choose" : mine.length === 1 ? mine[0].external_sku : `${mine.length} SKUs`;
  const needle = query.trim().toLowerCase();
  const pool = links.filter((link) => link.platform === platform && (!needle || `${link.external_sku} ${link.temu_goods_id || ""} ${link.label || ""}`.toLowerCase().includes(needle)));
  const ranked = pool
    .filter((link) => needle || !link.sku_mapping_id || link.sku_mapping_id === mappingId)
    .sort((a, b) => {
      const rank = (link: ChannelLink) => (link.sku_mapping_id === mappingId ? 0 : link.sku_mapping_id ? 2 : 1);
      return rank(a) - rank(b) || a.external_sku.localeCompare(b.external_sku);
    })
    .slice(0, 80);

  return (
    <div className="relative">
      <button
        type="button"
        disabled={disabled || !mappingId}
        title={mappingId ? "Tick every SKU that is this Amazon item" : "This listing has no product row yet. Sync listings, then try again."}
        onClick={() => setOpen((value) => !value)}
        className="max-w-[150px] truncate rounded-md border border-slate-300 bg-white px-2 py-1 text-left text-xs text-slate-800 disabled:opacity-50"
      >
        {label}
      </button>
      {open ? (
        <>
          <button type="button" className="fixed inset-0 z-10 cursor-default" aria-label="Close" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-20 mt-1 w-72 rounded-lg border border-slate-200 bg-white p-2 shadow-lg">
            <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={platform === "temu" ? "Search Temu SKUs" : "Search TikTok SKUs"} className="mb-2 w-full rounded-md border border-slate-300 px-2 py-1 text-xs" />
            <div className="max-h-64 overflow-y-auto">
              {ranked.length === 0 ? <p className="px-1 py-2 text-xs text-slate-500">Nothing uploaded for this search. Use Upload SKUs above.</p> : ranked.map((link) => {
                const taken = !!link.sku_mapping_id && link.sku_mapping_id !== mappingId;
                const checked = link.sku_mapping_id === mappingId;
                return (
                  <label key={link.id} className={`flex items-start gap-2 px-1 py-1 text-xs ${taken ? "text-slate-400" : "text-slate-800"}`}>
                    <input type="checkbox" className="mt-0.5" checked={checked} disabled={taken || disabled || !mappingId} onChange={() => onToggle(link, checked ? null : mappingId)} />
                    <span>
                      <span className="font-mono">{link.external_sku}</span>
                      {link.temu_goods_id ? <span className="ml-1 text-slate-400">goods {link.temu_goods_id}</span> : null}
                      {taken ? <span className="block text-[10px]">on {amazonByMapping[link.sku_mapping_id || ""] || "another Amazon SKU"}</span> : null}
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="mt-1 px-1 text-[10px] text-slate-400">{needle ? "SKUs already on another Amazon row stay locked until you untick them there." : "Unticked SKUs are listed first. Search to find one already used on another row."}</p>
          </div>
        </>
      ) : null}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: number; warn?: boolean }) {
  return (
    <div className={`rounded-lg border px-3 py-2 ${warn ? "border-amber-200 bg-amber-50" : "border-slate-200 bg-slate-50"}`}>
      <p className="text-xs text-slate-500">{label}</p>
      <p className={`text-lg font-semibold ${warn ? "text-amber-800" : "text-slate-900"}`}>{value.toLocaleString("en-GB")}</p>
    </div>
  );
}
