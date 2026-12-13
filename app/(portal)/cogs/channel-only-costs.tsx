"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { isAmazonGeneratedReturnSku, looksLikeChannelMarketplaceSku } from "@/lib/amazon/ignored-skus";
import { createClient } from "@/lib/supabase/client";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { applyCogsVersion, renameMappingProduct, setMappingTemuGoodsId } from "@/lib/cogs/apply-cogs-version";

type CatalogBits = { product_name?: string | null; temu_goods_id?: string | null };
type MappingRow = {
  id: string;
  amazon_sku: string | null;
  temu_sku_id: string | null;
  tiktok_seller_sku: string | null;
  sku_catalog: CatalogBits | CatalogBits[] | null;
};
type CogsRow = { sku: string; unit_cost: number; includes_vat: boolean; effective_from: string | null; sku_mapping_id: string | null };
type LinkRow = { platform: "temu" | "tiktok"; external_sku: string; sku_mapping_id: string | null; temu_goods_id: string | null };

type Row = {
  mappingId: string;
  productName: string;
  goodsId: string;
  amazonSku: string | null;
  temuSkuId: string | null;
  tiktokSku: string | null;
  costSku: string;
  cost: number | null;
  costIncludesVat: boolean;
  effectiveFrom: string | null;
};

const todayIso = () => new Date().toISOString().slice(0, 10);

function exVat(amount: number, includesVat: boolean, vatRatePct: number) {
  if (!includesVat || !(vatRatePct > 0)) return amount;
  return Math.round((amount / (1 + vatRatePct / 100)) * 100) / 100;
}

function realAmazonSku(sku: string | null | undefined) {
  const raw = String(sku || "").trim();
  if (!raw) return false;
  if (isAmazonGeneratedReturnSku(raw) || looksLikeChannelMarketplaceSku(raw)) return false;
  return true;
}

function catalogBits(value: MappingRow["sku_catalog"]) {
  const row = Array.isArray(value) ? value[0] : value;
  return {
    name: String(row?.product_name || "").trim(),
    goodsId: String(row?.temu_goods_id || "").trim(),
  };
}

export default function ChannelOnlyCosts({ accountId, canEdit, vatRatePct }: { accountId: string; canEdit: boolean; vatRatePct: number }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [names, setNames] = useState<Record<string, string>>({});
  const [goods, setGoods] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [dates, setDates] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const supabase = createClient();
      const [mappingsRes, cogsRes, linksRes] = await Promise.all([
        fetchAllRows<MappingRow>((from, to) =>
          supabase
            .from("sku_mappings")
            .select("id, amazon_sku, temu_sku_id, tiktok_seller_sku, sku_catalog(product_name, temu_goods_id)")
            .eq("account_id", accountId)
            .order("id", { ascending: true })
            .range(from, to)
        ),
        fetchAllRows<CogsRow>((from, to) =>
          supabase.from("cogs").select("sku, unit_cost, includes_vat, effective_from, sku_mapping_id").eq("account_id", accountId).order("sku", { ascending: true }).range(from, to)
        ),
        fetchAllRows<LinkRow>((from, to) =>
          supabase.from("channel_sku_links").select("platform, external_sku, sku_mapping_id, temu_goods_id").eq("account_id", accountId).order("external_sku", { ascending: true }).range(from, to)
        ),
      ]);
      if (mappingsRes.error) throw mappingsRes.error;
      if (cogsRes.error) throw cogsRes.error;
      if (linksRes.error) throw linksRes.error;

      const mappings = mappingsRes.data || [];
      const mappingById = new Map(mappings.map((m) => [m.id, m]));
      const linkedToAmazon = new Set<string>();
      for (const m of mappings) {
        if (!realAmazonSku(m.amazon_sku)) continue;
        if (m.temu_sku_id) linkedToAmazon.add(`temu:${m.temu_sku_id.trim().toUpperCase()}`);
        if (m.tiktok_seller_sku) linkedToAmazon.add(`tiktok:${m.tiktok_seller_sku.trim().toUpperCase()}`);
      }
      for (const link of linksRes.data || []) {
        if (!link.sku_mapping_id) continue;
        const host = mappingById.get(link.sku_mapping_id);
        if (!host || !realAmazonSku(host.amazon_sku)) continue;
        linkedToAmazon.add(`${link.platform}:${link.external_sku.trim().toUpperCase()}`);
      }
      const costBySku = new Map((cogsRes.data || []).map((c) => [c.sku.trim().toUpperCase(), c]));
      const costByMapping = new Map((cogsRes.data || []).filter((c) => c.sku_mapping_id).map((c) => [c.sku_mapping_id as string, c]));
      const goodsByTemuSku = new Map(
        (linksRes.data || [])
          .filter((l) => l.platform === "temu" && l.temu_goods_id)
          .map((l) => [l.external_sku.trim().toUpperCase(), String(l.temu_goods_id).trim()])
      );

      const next: Row[] = [];
      for (const m of mappingsRes.data || []) {
        const temu = m.temu_sku_id?.trim() || "";
        const tiktok = m.tiktok_seller_sku?.trim() || "";
        const amazon = m.amazon_sku?.trim() || "";
        if (isAmazonGeneratedReturnSku(amazon)) continue;
        if (!temu && !tiktok) continue;
        if (realAmazonSku(amazon)) continue;
        if (temu && linkedToAmazon.has(`temu:${temu.toUpperCase()}`)) continue;
        if (tiktok && linkedToAmazon.has(`tiktok:${tiktok.toUpperCase()}`)) continue;
        const costSku = amazon || temu || tiktok;
        const cost = costByMapping.get(m.id) || costBySku.get(costSku.toUpperCase()) || costBySku.get(temu.toUpperCase()) || costBySku.get(tiktok.toUpperCase()) || null;
        const catalog = catalogBits(m.sku_catalog);
        const nameIsSku = !catalog.name || [amazon, temu, tiktok].some((v) => v && catalog.name.toLowerCase() === v.toLowerCase());
        next.push({
          mappingId: m.id,
          productName: nameIsSku ? "" : catalog.name,
          goodsId: catalog.goodsId || (temu ? goodsByTemuSku.get(temu.toUpperCase()) || "" : ""),
          amazonSku: amazon || null,
          temuSkuId: temu || null,
          tiktokSku: tiktok || null,
          costSku,
          cost: cost ? Number(cost.unit_cost) : null,
          costIncludesVat: !!cost?.includes_vat,
          effectiveFrom: cost?.effective_from ? String(cost.effective_from).slice(0, 10) : null,
        });
      }
      next.sort((a, b) => (a.productName || a.costSku).localeCompare(b.productName || b.costSku));
      setRows(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load Temu and TikTok products.");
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
      if (onlyMissing && r.cost != null) return false;
      if (!q) return true;
      return [r.productName, r.goodsId, r.costSku, r.amazonSku, r.temuSkuId, r.tiktokSku].some((v) => String(v || "").toLowerCase().includes(q));
    });
  }, [rows, search, onlyMissing]);

  const saveName = async (row: Row) => {
    const next = (names[row.mappingId] ?? row.productName).trim();
    if (!next) return;
    setSaving(`${row.mappingId}:name`);
    setError(null);
    try {
      await renameMappingProduct(createClient(), accountId, row.mappingId, next);
      setNames((current) => {
        const copy = { ...current };
        delete copy[row.mappingId];
        return copy;
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the product name.");
    } finally {
      setSaving(null);
    }
  };

  const saveGoods = async (row: Row) => {
    const next = (goods[row.mappingId] ?? row.goodsId).trim();
    if (next.toUpperCase() === row.goodsId.toUpperCase()) return;
    setSaving(`${row.mappingId}:goods`);
    setError(null);
    try {
      await setMappingTemuGoodsId(createClient(), accountId, row.mappingId, next);
      setGoods((current) => {
        const copy = { ...current };
        delete copy[row.mappingId];
        return copy;
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the goods ID.");
    } finally {
      setSaving(null);
    }
  };

  const save = async (row: Row) => {
    const raw = editing[row.mappingId] ?? (row.cost != null ? exVat(row.cost, row.costIncludesVat, vatRatePct).toFixed(2) : "");
    const value = Number(raw);
    if (!raw || !Number.isFinite(value) || value < 0) return;
    const effectiveFrom = (dates[row.mappingId] || row.effectiveFrom || todayIso()).slice(0, 10);
    setSaving(`${row.mappingId}:cost`);
    setError(null);
    try {
      await applyCogsVersion(createClient(), accountId, {
        productName: row.productName || row.costSku,
        sku: row.costSku,
        unitCost: value,
        includesVat: false,
        effectiveFrom,
        mappingId: row.mappingId,
      });
      setEditing((e) => {
        const n = { ...e };
        delete n[row.mappingId];
        return n;
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the cost.");
    } finally {
      setSaving(null);
    }
  };

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4">
      <h3 className="text-base font-semibold text-slate-900">Temu and TikTok only</h3>
      <p className="mt-1 text-sm text-slate-600">
        Only products that are not linked to an Amazon SKU. A Temu or TikTok SKU already ticked onto an Amazon product stays on that Amazon row, so it is not repeated here. Type the real product name and save it. Add a Temu goods ID when it is missing; ads use that ID to match spend to the SKU.
      </p>
      {error ? <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search product or SKU…" className="w-64 rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
        <label className="flex items-center gap-1 text-sm text-slate-600">
          <input type="checkbox" checked={onlyMissing} onChange={(e) => setOnlyMissing(e.target.checked)} /> cost missing only
        </label>
        <span className="ml-auto text-xs text-slate-500">{filtered.length} of {rows.length}</span>
      </div>
      {loading ? (
        <p className="mt-4 text-sm text-slate-500">Loading products…</p>
      ) : filtered.length === 0 ? (
        <p className="mt-4 text-sm text-slate-500">No Temu or TikTok-only products to cost.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">Product name</th>
                <th className="px-3 py-2">Goods ID</th>
                <th className="px-3 py-2">Effective from</th>
                <th className="px-3 py-2 text-right">Cost (ex VAT)</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => (
                <tr key={r.mappingId} className="border-t border-slate-100 align-top">
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      <input
                        value={names[r.mappingId] ?? r.productName}
                        onChange={(e) => setNames({ ...names, [r.mappingId]: e.target.value })}
                        onKeyDown={(e) => { if (e.key === "Enter") void saveName(r); }}
                        disabled={!canEdit}
                        placeholder="Product name"
                        className="w-64 rounded-md border border-slate-300 px-2 py-1 text-sm"
                      />
                      <button type="button" onClick={() => void saveName(r)} disabled={!canEdit || saving === `${r.mappingId}:name` || !(names[r.mappingId] ?? "").trim()} className="rounded-md border border-slate-300 px-2 py-1 text-xs font-semibold text-slate-700 disabled:opacity-40">
                        {saving === `${r.mappingId}:name` ? "…" : "Save name"}
                      </button>
                    </div>
                    {r.amazonSku ? <IdLine platform="Amazon" value={r.amazonSku} /> : null}
                    {r.temuSkuId ? <IdLine platform="Temu" value={r.temuSkuId} /> : null}
                    {r.tiktokSku ? <IdLine platform="TikTok" value={r.tiktokSku} /> : null}
                  </td>
                  <td className="px-3 py-2">
                    {r.temuSkuId ? (
                      <div className="flex items-center gap-2">
                        <input
                          value={goods[r.mappingId] ?? r.goodsId}
                          onChange={(e) => setGoods({ ...goods, [r.mappingId]: e.target.value })}
                          onKeyDown={(e) => { if (e.key === "Enter") void saveGoods(r); }}
                          disabled={!canEdit}
                          placeholder="Goods ID"
                          className="w-40 rounded-md border border-slate-300 px-2 py-1 text-sm"
                        />
                        <button
                          type="button"
                          onClick={() => void saveGoods(r)}
                          disabled={!canEdit || saving === `${r.mappingId}:goods` || (goods[r.mappingId] ?? r.goodsId).trim().toUpperCase() === r.goodsId.toUpperCase()}
                          className="rounded-md border border-slate-300 px-2 py-1 text-xs font-semibold text-slate-700 disabled:opacity-40"
                        >
                          {saving === `${r.mappingId}:goods` ? "…" : "Save ID"}
                        </button>
                      </div>
                    ) : (
                      <span className="text-xs text-slate-400">TikTok only</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <input
                      type="date"
                      value={dates[r.mappingId] || r.effectiveFrom || todayIso()}
                      onChange={(e) => setDates({ ...dates, [r.mappingId]: e.target.value })}
                      disabled={!canEdit}
                      className="rounded-md border border-slate-300 px-1 py-1 text-xs"
                    />
                  </td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex items-center justify-end gap-2">
                      <input
                        value={editing[r.mappingId] ?? (r.cost != null ? exVat(r.cost, r.costIncludesVat, vatRatePct).toFixed(2) : "")}
                        onChange={(e) => setEditing({ ...editing, [r.mappingId]: e.target.value })}
                        onKeyDown={(e) => { if (e.key === "Enter") void save(r); }}
                        disabled={!canEdit}
                        inputMode="decimal"
                        placeholder="0.00"
                        className="w-24 rounded-md border border-slate-300 px-2 py-1 text-right text-sm"
                      />
                      <button type="button" onClick={() => void save(r)} disabled={!canEdit || saving === `${r.mappingId}:cost` || !(editing[r.mappingId] ?? (r.cost != null ? "1" : ""))} className="rounded-md bg-slate-900 px-2 py-1 text-xs font-semibold text-white disabled:opacity-40">
                        {saving === `${r.mappingId}:cost` ? "…" : "Save"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function IdLine({ platform, value }: { platform: "Amazon" | "Temu" | "TikTok"; value: string }) {
  const tone = platform === "Amazon" ? "bg-amber-50 text-amber-800" : platform === "Temu" ? "bg-orange-50 text-orange-800" : "bg-slate-100 text-slate-700";
  return (
    <span className="mt-0.5 flex items-center gap-1 text-xs text-slate-500">
      <span className={`rounded px-1 py-px text-[10px] font-semibold uppercase tracking-wide ${tone}`}>{platform}</span>
      <span>{value}</span>
    </span>
  );
}
