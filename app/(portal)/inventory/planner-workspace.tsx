"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { InventoryWorkspace, SkuSummary } from "@/lib/inventory/workspace";
import { STATUS_LABEL, STATUS_ORDER, type PlannerRow, type PlannerStatus } from "@/lib/inventory/planner";
import { dedupeStockCountRows, mergedStockMessage, type StockCountRow } from "@/lib/inventory/stock-csv";
import { displaySku, downloadExcelTemplate, formatBoxes, readTableFile } from "@/lib/inventory/spreadsheet";
import { formatUkDate } from "@/lib/utils/date";
import {
  bulkUpdateSkuPlanning,
  createFbaShipment,
  createPurchaseOrder,
  recordStockTake,
  type StockTakeEntry,
  refreshFbaStock,
  updateSkuPlanning,
} from "./actions";
import { inventoryHref } from "./_components/inventory-shell";
import { Card, Kpi, Notice, StatusBadge, BusyOverlay, ProductCell, btn, fmtDec, fmtInt, input, inputSm, td, th, useMoney } from "./_components/ui";

type Props = { workspace: InventoryWorkspace; accountId: string; canEdit: boolean; initialCountMode?: boolean };

type SortKey =
  | "product"
  | "status"
  | "velocity"
  | "fba"
  | "transit"
  | "warehouse"
  | "carton"
  | "onOrder"
  | "fbaDays"
  | "totalDays"
  | "reorderDate"
  | "orderUnits"
  | "fbaUnits"
  | "value";

const DAYS_PER_MONTH = 30;
function unitsPerMonth(daily: number) {
  return daily * DAYS_PER_MONTH;
}

type CountDraft = { fba: string; wh: string; carton: string; whByCarton: Record<string, string> };

function draftForSku(sku: SkuSummary, fba: number | null | undefined, wh: number | null | undefined): CountDraft {
  const whByCarton: Record<string, string> = {};
  if ((sku.packProfileIds || []).length >= 2) {
    for (const id of sku.packProfileIds) {
      const lot = (sku.warehouseByCarton || []).find((c) => c.packProfileId === id);
      whByCarton[id] = String(lot?.units ?? 0);
    }
    const loose = (sku.warehouseByCarton || []).find((c) => !c.packProfileId && c.units > 0);
    if (loose) whByCarton[""] = String(loose.units);
  }
  return {
    fba: fba == null ? "" : String(fba),
    wh: wh == null ? "" : String(wh),
    carton: sku.defaultPackProfileId || "",
    whByCarton,
  };
}

function multiCartonChanged(sku: SkuSummary, draft: CountDraft) {
  if ((sku.packProfileIds || []).length < 2) return false;
  const keys = new Set([
    ...Object.keys(draft.whByCarton),
    ...(sku.warehouseByCarton || []).map((c) => c.packProfileId || ""),
  ]);
  for (const key of keys) {
    const next = Number(draft.whByCarton[key] || 0);
    const prev = (sku.warehouseByCarton || []).find((c) => (c.packProfileId || "") === key)?.units ?? 0;
    if (next !== prev) return true;
  }
  return false;
}

const STATUS_RANK = new Map(STATUS_ORDER.map((s, i) => [s, i]));

export default function PlannerWorkspace({ workspace, accountId, canEdit, initialCountMode = false }: Props) {
  const router = useRouter();
  const money = useMoney(workspace.currency);
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, startTransition] = useTransition();
  const [notice, setNotice] = useState<{ kind: "ok" | "error" | "info"; text: string } | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<PlannerStatus | "all" | "action">("all");
  const [supplierFilter, setSupplierFilter] = useState("all");
  const [showUnplanned, setShowUnplanned] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "velocity", dir: "desc" });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  const [countMode, setCountMode] = useState(initialCountMode);
  const [countDate, setCountDate] = useState(workspace.today);
  const [countNotes, setCountNotes] = useState("");
  const [countDrafts, setCountDrafts] = useState<Record<string, CountDraft>>(() => {
    if (!initialCountMode) return {};
    const init: Record<string, CountDraft> = {};
    const rows = new Map(workspace.rows.map((r) => [r.mappingId, r]));
    for (const s of workspace.skus) {
      const r = rows.get(s.mappingId);
      init[s.mappingId] = draftForSku(s, r?.fbaOnHand, r?.warehouseOnHand);
    }
    return init;
  });

  const skuById = useMemo(() => new Map(workspace.skus.map((s) => [s.mappingId, s])), [workspace.skus]);
  const rowById = useMemo(() => new Map(workspace.rows.map((r) => [r.mappingId, r])), [workspace.rows]);

  const counts = useMemo(() => {
    const c: Record<PlannerStatus, number> = { out_of_stock: 0, order_now: 0, ship_to_fba: 0, order_soon: 0, needs_count: 0, overstock: 0, healthy: 0, no_sales: 0 };
    let stockValue = 0;
    let inTransit = 0;
    let onOrder = 0;
    let warehouseUnits = 0;
    let warehouseBoxes = 0;
    for (const r of workspace.rows) {
      const sku = skuById.get(r.mappingId);
      if (!sku?.isPlanned) continue;
      c[r.status] += 1;
      stockValue += r.stockValue;
      inTransit += r.fbaInTransit;
      onOrder += r.onOrder;
      const wh = r.warehouseOnHand || 0;
      warehouseUnits += wh;
      if (sku.unitsPerBox && sku.unitsPerBox > 0) warehouseBoxes += wh / sku.unitsPerBox;
    }
    return { ...c, stockValue, inTransit, onOrder, warehouseUnits, warehouseBoxes };
  }, [workspace.rows, skuById]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = workspace.rows.filter((r) => {
      const sku = skuById.get(r.mappingId);
      if (!sku) return false;
      if (!showUnplanned && !sku.isPlanned) return false;
      if (supplierFilter !== "all" && (sku.supplierId || "none") !== supplierFilter) return false;
      if (statusFilter === "action") {
        if (!["out_of_stock", "order_now", "ship_to_fba", "order_soon", "needs_count"].includes(r.status)) return false;
      } else if (statusFilter !== "all" && r.status !== statusFilter) return false;
      if (q) {
        const hay = [sku.productName, sku.amazonSku, sku.temuSkuId, sku.tiktokSku, sku.asin, sku.supplierName].map((v) => String(v || "").toLowerCase());
        if (!hay.some((h) => h.includes(q))) return false;
      }
      return true;
    });
    const dir = sort.dir === "asc" ? 1 : -1;
    const val = (r: PlannerRow): number | string => {
      const sku = skuById.get(r.mappingId)!;
      switch (sort.key) {
        case "product":
          return sku.productName.toLowerCase();
        case "status":
          return STATUS_RANK.get(r.status) ?? 99;
        case "velocity":
          return r.totalVelocity;
        case "fba":
          return r.fbaOnHand ?? -1;
        case "transit":
          return r.fbaInTransit;
        case "warehouse":
          return r.warehouseOnHand ?? -1;
        case "carton":
          return (sku.unitsPerBox || 0);
        case "onOrder":
          return r.onOrder;
        case "fbaDays":
          return r.fbaDaysOfCover ?? 9e9;
        case "totalDays":
          return r.totalDaysOfCover ?? 9e9;
        case "reorderDate":
          return r.reorderDate || "9999";
        case "orderUnits":
          return r.recommendedOrderUnits;
        case "fbaUnits":
          return r.recommendedFbaUnits;
        case "value":
          return r.stockValue;
      }
    };
    return list.sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return skuById.get(a.mappingId)!.productName.localeCompare(skuById.get(b.mappingId)!.productName);
    });
  }, [workspace.rows, skuById, search, statusFilter, supplierFilter, showUnplanned, sort]);

  function toggleSort(key: SortKey) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "product" || key === "status" || key === "reorderDate" ? "asc" : "desc" }));
  }

  function toggleAll() {
    if (visible.every((r) => selected.has(r.mappingId))) setSelected(new Set());
    else setSelected(new Set(visible.map((r) => r.mappingId)));
  }

  const selectedRows = useMemo(() => Array.from(selected).map((id) => rowById.get(id)).filter((r): r is PlannerRow => !!r), [selected, rowById]);

  function createPoFromSelection() {
    if (selectedRows.length === 0) return;
    // One PO per supplier so each can be sent to the right manufacturer.
    const groups = new Map<string, PlannerRow[]>();
    for (const r of selectedRows) {
      const sku = skuById.get(r.mappingId)!;
      const key = sku.supplierId || "";
      groups.set(key, [...(groups.get(key) || []), r]);
    }
    startTransition(async () => {
      let lastId: string | null = null;
      let created = 0;
      for (const [supplierId, rows] of groups) {
        const res = await createPurchaseOrder(accountId, {
          supplierId: supplierId || null,
          destinationWarehouseId: workspace.defaultWarehouseId,
          currency: workspace.suppliers.find((s) => s.id === supplierId)?.currency || "GBP",
          items: rows.map((r) => {
            const sku = skuById.get(r.mappingId)!;
            const units = r.recommendedOrderUnits > 0 ? r.recommendedOrderUnits : Math.max(sku.moq || 0, sku.unitsPerBox || 0, 1);
            return { mappingId: r.mappingId, orderedUnits: units, unitCost: sku.unitCost, packProfileId: sku.defaultPackProfileId, unitsPerBox: sku.unitsPerBox };
          }),
        });
        if (!res.ok) {
          setNotice({ kind: "error", text: res.error });
          return;
        }
        lastId = res.data!.id;
        created += 1;
      }
      setSelected(new Set());
      if (created === 1 && lastId) router.push(inventoryHref(`/inventory/purchase-orders/${lastId}`, accountId));
      else {
        setNotice({ kind: "ok", text: `${created} draft purchase orders created (one per supplier).` });
        router.push(inventoryHref("/inventory/purchase-orders", accountId));
      }
    });
  }

  function createShipmentFromSelection() {
    if (selectedRows.length === 0) return;
    startTransition(async () => {
      const res = await createFbaShipment(accountId, {
        shipmentName: `FBA ${workspace.today}`,
        sourceWarehouseId: workspace.defaultWarehouseId,
        items: selectedRows.map((r) => {
          const sku = skuById.get(r.mappingId)!;
          const units = r.recommendedFbaUnits > 0 ? r.recommendedFbaUnits : Math.max(sku.unitsPerBox || 0, 1);
          return {
            mappingId: r.mappingId,
            plannedUnits: units,
            packProfileId: sku.defaultPackProfileId,
            unitsPerBox: sku.unitsPerBox,
            boxes: sku.unitsPerBox ? Math.ceil(units / sku.unitsPerBox) : null,
          };
        }),
      });
      if (!res.ok) {
        setNotice({ kind: "error", text: res.error });
        return;
      }
      setSelected(new Set());
      router.push(inventoryHref(`/inventory/fba-shipments/${res.data!.id}`, accountId));
    });
  }

  function refreshFba() {
    startTransition(async () => {
      const res = await refreshFbaStock(accountId);
      if (res.ok) setNotice({ kind: "ok", text: `FBA stock refreshed from Amazon (${(res.data as { skus: number }).skus} SKUs).` });
      else setNotice({ kind: "error", text: res.error });
      router.refresh();
    });
  }

  function exportTemplate() {
    const packName = new Map(workspace.packProfiles.map((p) => [p.id, p.profileName]));
    const skuList = workspace.skus.map((s) => displaySku(s)).filter(Boolean);
    const cartonList = workspace.packProfiles.map((p) => p.profileName);
    void downloadExcelTemplate(`stocks-counts-${workspace.today}.xlsx`, {
      sheetName: "Stock counts",
      columns: [
        { header: "SKU", width: 22, listKey: "skus" },
        { header: "Product", width: 28 },
        { header: "FBA units", width: 12 },
        { header: "3PL units", width: 12 },
        { header: "Carton", width: 20, listKey: "cartons" },
      ],
      lists: { skus: skuList, cartons: cartonList },
      rows: visible.map((r) => {
        const s = skuById.get(r.mappingId)!;
        return [
          displaySku(s),
          s.productName,
          r.fbaOnHand ?? "",
          r.warehouseOnHand ?? "",
          s.defaultPackProfileId ? packName.get(s.defaultPackProfileId) || "" : "",
        ];
      }),
      blankRows: 20,
    });
  }

  function startCount() {
    const init: Record<string, CountDraft> = {};
    for (const s of workspace.skus) {
      const r = rowById.get(s.mappingId);
      init[s.mappingId] = draftForSku(s, r?.fbaOnHand, r?.warehouseOnHand);
    }
    setCountDrafts(init);
    setCountDate(workspace.today);
    setCountMode(true);
    setStatusFilter("all");
  }

  function saveCount() {
    const entries = workspace.skus
      .map((s) => {
        const c = countDrafts[s.mappingId];
        if (!c) return null;
        const r = rowById.get(s.mappingId);
        const fbaChanged = c.fba !== (r?.fbaOnHand == null ? "" : String(r.fbaOnHand));
        const split = (s.packProfileIds || []).length >= 2;
        const lotsChanged = split && multiCartonChanged(s, c);
        const whChanged = !split && c.wh !== (r?.warehouseOnHand == null ? "" : String(r.warehouseOnHand));
        if (!fbaChanged && !whChanged && !lotsChanged) return null;
        const lots = split
          ? Object.entries(c.whByCarton).map(([id, raw]) => ({ packProfileId: id || null, units: Math.max(0, Number(raw) || 0) }))
          : null;
        const warehouseUnits = lots ? lots.reduce((sum, lot) => sum + lot.units, 0) : Number(c.wh) || (whChanged ? 0 : r?.warehouseOnHand || 0);
        if (!split && c.fba === "" && c.wh === "") return null;
        const entry: StockTakeEntry = {
          mappingId: s.mappingId,
          fbaUnits: Number(c.fba) || (fbaChanged ? 0 : r?.fbaOnHand || 0),
          warehouseUnits,
        };
        if (lots) entry.warehouseByCarton = lots;
        return entry;
      })
      .filter((e): e is StockTakeEntry => !!e);
    const cartonUpdates = workspace.skus
      .map((s) => {
        const c = countDrafts[s.mappingId];
        if (!c) return null;
        const next = c.carton || null;
        const prev = s.defaultPackProfileId || null;
        if (next === prev) return null;
        return { mappingId: s.mappingId, defaultPackProfileId: next };
      })
      .filter((e): e is { mappingId: string; defaultPackProfileId: string | null } => !!e);

    if (!entries.length && !cartonUpdates.length) {
      setNotice({ kind: "info", text: "No counts or cartons were changed." });
      setCountMode(false);
      return;
    }
    if (entries.length && !countNotes.trim()) {
      setNotice({ kind: "error", text: "Add a reason for this stock take." });
      return;
    }
    startTransition(async () => {
      let savedCounts = 0;
      if (entries.length) {
        const res = await recordStockTake(accountId, { date: countDate, entries, notes: countNotes || null });
        if (!res.ok) {
          setNotice({ kind: "error", text: res.error });
          return;
        }
        savedCounts = res.data?.saved || entries.length;
      }
      if (cartonUpdates.length) {
        const res = await bulkUpdateSkuPlanning(accountId, cartonUpdates);
        if (!res.ok) {
          setNotice({
            kind: "error",
            text: savedCounts
              ? `Stock take saved for ${savedCounts} SKU${savedCounts === 1 ? "" : "s"}, but carton updates failed: ${res.error}`
              : res.error,
          });
          router.refresh();
          return;
        }
      }
      const bits = [
        savedCounts ? `Stock take saved for ${savedCounts} SKU${savedCounts === 1 ? "" : "s"}` : "",
        cartonUpdates.length ? `updated carton on ${cartonUpdates.length} SKU${cartonUpdates.length === 1 ? "" : "s"}` : "",
      ].filter(Boolean);
      setNotice({ kind: "ok", text: `${bits.join(" and ")}.` });
      setCountMode(false);
      setCountNotes("");
      router.refresh();
    });
  }

  async function uploadCounts(file: File) {
    const lines = await readTableFile(file);
    if (lines.length < 2) {
      setNotice({ kind: "error", text: "The file needs a header row and at least one SKU." });
      return;
    }
    const header = lines[0].map((h) => h.toLowerCase());
    const skuIdx = header.findIndex((h) => h === "amazon sku" || h === "sku" || (h.includes("sku") && !h.includes("product") && !h.includes("temu")));
    const whIdx = header.findIndex((h) => h.includes("3pl") || h.includes("warehouse"));
    const fbaIdx = header.findIndex((h) => h.includes("fba") && h.includes("unit"));
    const fbaIdxAlt = header.findIndex((h) => h === "fba units" || h === "fba");
    const fbaCol = fbaIdx >= 0 ? fbaIdx : fbaIdxAlt;
    const cartonIdx = header.findIndex((h) => h.includes("carton") || h.includes("box"));
    if (skuIdx < 0 || whIdx < 0) {
      setNotice({ kind: "error", text: "Use columns SKU and 3PL units. Download the Excel template and pick SKUs from the dropdown." });
      return;
    }
    const skuIndex = new Map<string, string[]>();
    for (const s of workspace.skus) {
      for (const key of [s.amazonSku, s.temuSkuId, s.tiktokSku]) {
        const norm = String(key || "").trim().toUpperCase();
        if (!norm) continue;
        const list = skuIndex.get(norm) || [];
        if (!list.includes(s.mappingId)) list.push(s.mappingId);
        skuIndex.set(norm, list);
      }
    }
    const parsed: StockCountRow[] = [];
    const missing: string[] = [];
    for (const cols of lines.slice(1)) {
      const sku = String(cols[skuIdx] || "").trim();
      if (!sku) continue;
      const hits = skuIndex.get(sku.toUpperCase()) || [];
      if (hits.length !== 1) {
        missing.push(sku);
        continue;
      }
      const mappingId = hits[0];
      const current = rowById.get(mappingId);
      const warehouseUnits = Number(cols[whIdx]);
      const fbaUnits = fbaCol >= 0 && cols[fbaCol] !== "" ? Number(cols[fbaCol]) : current?.fbaOnHand ?? 0;
      if (!Number.isFinite(warehouseUnits) || warehouseUnits < 0) continue;
      parsed.push({
        mappingId,
        label: sku,
        fbaUnits: Number.isFinite(fbaUnits) ? Math.max(0, fbaUnits) : 0,
        warehouseUnits,
        carton: cartonIdx >= 0 ? String(cols[cartonIdx] || "").trim() || null : null,
      });
    }
    const deduped = dedupeStockCountRows(parsed);
    if (deduped.error) {
      setNotice({ kind: "error", text: deduped.error });
      return;
    }
    if (!deduped.rows.length) {
      setNotice({ kind: "error", text: missing.length ? `No matching SKUs. Missing: ${missing.slice(0, 8).join(", ")}` : "No rows to import." });
      return;
    }
    const packByName = new Map(workspace.packProfiles.map((p) => [p.profileName.trim().toLowerCase(), p.id]));
    const unknownCartons = new Set<string>();
    const entries = deduped.rows.map((row) => {
      if (!row.cartons) return { mappingId: row.mappingId, fbaUnits: row.fbaUnits, warehouseUnits: row.warehouseUnits };
      const lots = row.cartons.map((carton) => {
        const packId = packByName.get(carton.name.toLowerCase());
        if (!packId) unknownCartons.add(carton.name);
        return { packProfileId: packId || null, units: carton.units };
      });
      return {
        mappingId: row.mappingId,
        fbaUnits: row.fbaUnits,
        warehouseUnits: row.warehouseUnits,
        warehouseByCarton: lots.filter((lot) => lot.packProfileId),
      };
    });
    if (unknownCartons.size) {
      setNotice({ kind: "error", text: `Unknown carton: ${Array.from(unknownCartons).slice(0, 3).join(", ")}. Create it under Inventory → Settings → Carton profiles.` });
      return;
    }
    startTransition(async () => {
      const res = await recordStockTake(accountId, {
        date: workspace.today,
        entries,
        notes: "Counts uploaded from Excel/CSV",
      });
      if (!res.ok) setNotice({ kind: "error", text: res.error });
      else {
        const extra = mergedStockMessage(deduped.mergedLabels);
        setNotice({
          kind: "ok",
          text: `Uploaded counts for ${res.data?.saved} SKU${res.data?.saved === 1 ? "" : "s"}.${extra ? ` ${extra}` : ""}${missing.length ? ` Skipped ${missing.length} unknown.` : ""}`,
        });
      }
      router.refresh();
    });
  }

  const sortIcon = (key: SortKey) => (sort.key === key ? (sort.dir === "asc" ? " ▲" : " ▼") : "");

  return (
    <div className="space-y-4">
      <BusyOverlay show={pending} label="Updating inventory…" />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        <Kpi label="Out of stock" value={counts.out_of_stock} tone={counts.out_of_stock ? "danger" : "default"} hint="Selling with nothing left" />
        <Kpi label="Order now" value={counts.order_now} tone={counts.order_now ? "danger" : "default"} hint="Pipeline below reorder point" />
        <Kpi label="Ship to FBA" value={counts.ship_to_fba} tone={counts.ship_to_fba ? "warn" : "default"} hint="FBA inside lead time" />
        <Kpi
          label="3PL units"
          value={fmtInt(counts.warehouseUnits)}
          hint={counts.warehouseBoxes > 0 ? `${fmtDec(counts.warehouseBoxes, 1)} boxes from carton profiles` : "On hand at warehouse"}
        />
        <Kpi label="On order" value={fmtInt(counts.onOrder)} hint={`${workspace.openPurchaseOrders.length} open PO${workspace.openPurchaseOrders.length === 1 ? "" : "s"}`} href={inventoryHref("/inventory/purchase-orders", accountId)} />
        <Kpi label="In transit to FBA" value={fmtInt(counts.inTransit)} hint={`${workspace.openFbaShipments.filter((s) => s.status !== "draft").length} shipment(s) on the way`} href={inventoryHref("/inventory/fba-shipments", accountId)} />
        <Kpi label="Stock value" value={money(counts.stockValue)} hint="At COGS, FBA + transit + 3PL" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-2 text-xs text-slate-600">
        <div>
          FBA stock source:{" "}
          {workspace.fbaLive.fresh ? (
            <span className="font-semibold text-emerald-700">live from Amazon ({workspace.fbaLive.skus} SKUs, {new Date(workspace.fbaLive.snapshotAt!).toLocaleString("en-GB")})</span>
          ) : (
            <span className="font-semibold text-slate-800">your stock counts − FBA sales since the count</span>
          )}
          {!workspace.fbaLive.fresh ? (
            <span className="ml-1 text-slate-500">
              Amazon has not granted the Fulfillment role yet, so FBA stays on your counts. Use <button type="button" className="font-semibold text-plum-700 hover:underline" onClick={startCount}>Record stock take</button> or CSV upload for 3PL/FBA.
            </span>
          ) : null}
        </div>
        {canEdit ? (
          <button type="button" onClick={refreshFba} disabled={pending} className={btn.small}>
            Refresh FBA stock from Amazon
          </button>
        ) : null}
      </div>

      {notice ? <Notice kind={notice.kind}>{notice.text}</Notice> : null}

      <Card
        title={countMode ? "Stock take" : "Stocks"}
        subtitle={
          countMode
            ? "Type physical counts and set the preferred carton on each row. Only changed counts/cartons are saved. Add a reason before saving counts."
            : `${visible.length} of ${workspace.rows.length} SKUs · velocity 7/30/90 (${Math.round(workspace.settings.velocityWeights.d7 * 100)}/${Math.round(workspace.settings.velocityWeights.d30 * 100)}/${Math.round(workspace.settings.velocityWeights.d90 * 100)}%) · safety ${workspace.settings.safetyDays}d · FBA transit+check-in ${workspace.settings.fbaTransitDays + workspace.settings.fbaCheckinDays}d`
        }
        actions={
          countMode ? (
            <>
              <input type="date" value={countDate} onChange={(e) => setCountDate(e.target.value)} className={inputSm} style={{ width: 150 }} />
              <input value={countNotes} onChange={(e) => setCountNotes(e.target.value)} placeholder="Why are these counts changing?" className={inputSm} style={{ width: 220 }} />
              <button type="button" className={btn.small} onClick={() => setCountMode(false)} disabled={pending}>Cancel</button>
              <button type="button" className={btn.smallPrimary} onClick={saveCount} disabled={pending}>{pending ? "Saving…" : "Save stock take"}</button>
            </>
          ) : (
            <>
              <button type="button" onClick={exportTemplate} className={btn.secondary}>Download Excel</button>
              {canEdit ? <button type="button" className={btn.secondary} onClick={() => fileRef.current?.click()} disabled={pending}>Upload counts</button> : null}
              {canEdit ? <button type="button" className={btn.secondary} onClick={startCount} disabled={pending}>Record stock take</button> : null}
              {canEdit ? (
                <>
                  <button type="button" onClick={createPoFromSelection} disabled={pending || selected.size === 0} className={btn.primary}>
                    Create PO ({selected.size})
                  </button>
                  <button type="button" onClick={createShipmentFromSelection} disabled={pending || selected.size === 0} className={btn.plum}>
                    Create FBA shipment ({selected.size})
                  </button>
                </>
              ) : null}
              <input ref={fileRef} type="file" accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void uploadCounts(file); }} />
            </>
          )
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search product, SKU, ASIN, supplier…" className={`${input} sm:w-72`} />
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as PlannerStatus | "all" | "action")} className={`${input} sm:w-56`}>
            <option value="all">All statuses</option>
            <option value="action">Needs action</option>
            {STATUS_ORDER.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]} ({counts[s]})
              </option>
            ))}
          </select>
          <select value={supplierFilter} onChange={(e) => setSupplierFilter(e.target.value)} className={`${input} sm:w-48`}>
            <option value="all">All suppliers</option>
            <option value="none">No supplier set</option>
            {workspace.suppliers.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-xs text-slate-600">
            <input type="checkbox" checked={showUnplanned} onChange={(e) => setShowUnplanned(e.target.checked)} /> Show excluded SKUs
          </label>
        </div>

        <div className="overflow-x-auto">
          <table className="min-w-full border-separate border-spacing-0">
            <thead>
              <tr className="bg-slate-50">
                <th className={th()}>{canEdit ? <input type="checkbox" checked={visible.length > 0 && visible.every((r) => selected.has(r.mappingId))} onChange={toggleAll} /> : null}</th>
                <th className={th("cursor-pointer")} onClick={() => toggleSort("product")}>Product{sortIcon("product")}</th>
                <th className={th("cursor-pointer")} onClick={() => toggleSort("status")}>Status{sortIcon("status")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("velocity")}>Units/month{sortIcon("velocity")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("fba")}>FBA{sortIcon("fba")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("transit")}>In transit{sortIcon("transit")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("warehouse")}>3PL{sortIcon("warehouse")}</th>
                <th className={th("cursor-pointer")} onClick={() => toggleSort("carton")}>Carton{sortIcon("carton")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("onOrder")}>On order{sortIcon("onOrder")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("fbaDays")}>FBA days{sortIcon("fbaDays")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("totalDays")}>Total days{sortIcon("totalDays")}</th>
                <th className={th("cursor-pointer")} onClick={() => toggleSort("reorderDate")}>Reorder by{sortIcon("reorderDate")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("orderUnits")}>Order{sortIcon("orderUnits")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("fbaUnits")}>Ship to FBA{sortIcon("fbaUnits")}</th>
                <th className={th("cursor-pointer text-right")} onClick={() => toggleSort("value")}>Value{sortIcon("value")}</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 ? (
                <tr>
                  <td colSpan={15} className="px-3 py-8 text-center text-sm text-slate-500">
                    Nothing matches these filters. {statusFilter === "action" ? "No SKUs need action right now." : ""}
                  </td>
                </tr>
              ) : null}
              {visible.map((r) => {
                const sku = skuById.get(r.mappingId)!;
                const isOpen = expanded === r.mappingId;
                return (
                  <PlannerRowView
                    key={r.mappingId}
                    row={r}
                    sku={sku}
                    open={isOpen}
                    onToggle={() => setExpanded(isOpen ? null : r.mappingId)}
                    selected={selected.has(r.mappingId)}
                    onSelect={(v) =>
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (v) next.add(r.mappingId);
                        else next.delete(r.mappingId);
                        return next;
                      })
                    }
                    canEdit={canEdit}
                    accountId={accountId}
                    workspace={workspace}
                    money={money}
                    onNotice={(n) => setNotice(n)}
                    countMode={countMode}
                    countDraft={countDrafts[r.mappingId]}
                    onCountChange={(patch) =>
                      setCountDrafts((c) => ({
                        ...c,
                        [r.mappingId]: {
                          fba: c[r.mappingId]?.fba ?? "",
                          wh: c[r.mappingId]?.wh ?? "",
                          carton: c[r.mappingId]?.carton ?? sku.defaultPackProfileId ?? "",
                          whByCarton: c[r.mappingId]?.whByCarton ?? {},
                          ...patch,
                        },
                      }))
                    }
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function PlannerRowView({
  row: r,
  sku,
  open,
  onToggle,
  selected,
  onSelect,
  canEdit,
  accountId,
  workspace,
  money,
  onNotice,
  countMode,
  countDraft,
  onCountChange,
}: {
  row: PlannerRow;
  sku: SkuSummary;
  open: boolean;
  onToggle: () => void;
  selected: boolean;
  onSelect: (v: boolean) => void;
  canEdit: boolean;
  accountId: string;
  workspace: InventoryWorkspace;
  money: (v: number | null | undefined) => string;
  onNotice: (n: { kind: "ok" | "error" | "info"; text: string }) => void;
  countMode: boolean;
  countDraft?: CountDraft;
  onCountChange: (patch: Partial<CountDraft>) => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState({
    supplierId: sku.supplierId || "",
    leadTimeDays: sku.leadTimeDays == null ? "" : String(sku.leadTimeDays),
    moq: sku.moq == null ? "" : String(sku.moq),
    defaultPackProfileId: sku.defaultPackProfileId || "",
    velocityOverride: sku.velocityOverride == null ? "" : String(sku.velocityOverride),
    isPlanned: sku.isPlanned,
  });

  function savePlanning() {
    startTransition(async () => {
      const res = await updateSkuPlanning(accountId, sku.mappingId, {
        supplierId: draft.supplierId || null,
        leadTimeDays: draft.leadTimeDays === "" ? null : Number(draft.leadTimeDays),
        moq: draft.moq === "" ? null : Number(draft.moq),
        defaultPackProfileId: draft.defaultPackProfileId || null,
        velocityOverride: draft.velocityOverride === "" ? null : Number(draft.velocityOverride),
        isPlanned: draft.isPlanned,
      });
      onNotice(res.ok ? { kind: "ok", text: `Planning settings saved for ${sku.amazonSku || sku.productName}.` } : { kind: "error", text: res.error });
      router.refresh();
    });
  }

  const fbaCell = r.fbaOnHand == null ? "—" : fmtInt(r.fbaOnHand);
  const whCell = r.warehouseOnHand == null ? "—" : fmtInt(r.warehouseOnHand);
  const fbaBoxes = formatBoxes(r.fbaOnHand, sku.unitsPerBox);
  const whBoxes = formatBoxes(r.warehouseOnHand, sku.unitsPerBox);
  const rowTone = r.status === "out_of_stock" || r.status === "order_now" ? "bg-red-50/40" : r.status === "ship_to_fba" || r.status === "order_soon" ? "bg-amber-50/40" : "";

  return (
    <>
      <tr className={`border-t border-slate-100 ${rowTone} hover:bg-slate-50`}>
        <td className={td()}>{canEdit ? <input type="checkbox" checked={selected} onChange={(e) => onSelect(e.target.checked)} /> : null}</td>
        <td className={td("min-w-[14rem]")}>
          <button type="button" onClick={onToggle} className="text-left">
            <ProductCell
              productName={sku.productName}
              amazonSku={sku.amazonSku}
              asin={sku.asin}
              temuSkuId={sku.temuSkuId}
              tiktokSku={sku.tiktokSku}
              extra={
                <>
                  {sku.supplierName ? <span className="block text-xs text-slate-400">{sku.supplierName}</span> : null}
                  {!sku.isPlanned ? <span className="block text-xs text-slate-400">excluded from planning</span> : null}
                </>
              }
            />
          </button>
        </td>
        <td className={td()}><StatusBadge status={r.status} /></td>
        <td className={td("text-right")} title={`FBA ${fmtDec(unitsPerMonth(r.fbaVelocity), 1)} · FBM ${fmtDec(unitsPerMonth(r.velocity.fbm), 1)} · Temu ${fmtDec(unitsPerMonth(r.velocity.temu), 1)} · TikTok ${fmtDec(unitsPerMonth(r.velocity.tiktok), 1)}`}>
          <span className="font-medium">{fmtDec(unitsPerMonth(r.totalVelocity), 1)}</span>
          {r.velocitySource === "override" ? <span className="ml-1 text-xs text-plum-600">manual</span> : null}
          <span className="block text-xs text-slate-500">FBA {fmtDec(unitsPerMonth(r.fbaVelocity), 0)} · direct {fmtDec(unitsPerMonth(r.directVelocity), 0)}</span>
        </td>
        <td className={td("text-right")}>
          {countMode ? (
            <input
              value={countDraft?.fba ?? ""}
              onChange={(e) => onCountChange({ fba: e.target.value })}
              className={`${inputSm} w-20 text-right`}
              inputMode="numeric"
              disabled={sku.fbaSource === "live"}
              title={sku.fbaSource === "live" ? "Live from Amazon — not editable" : ""}
            />
          ) : (
            <>
              <span className="font-medium">{fbaCell}</span>
              {fbaBoxes ? <span className="block text-xs text-slate-500">{fbaBoxes}</span> : null}
              {r.fbaReserved > 0 ? <span className="block text-xs text-slate-500">{fmtInt(r.fbaReserved)} reserved</span> : null}
            </>
          )}
        </td>
        <td className={td("text-right")}>
          {r.fbaInTransit > 0 ? <span className="font-medium text-amber-800">{fmtInt(r.fbaInTransit)}</span> : <span className="text-slate-400">0</span>}
        </td>
        <td className={td("text-right")}>
          {countMode && (sku.packProfileIds || []).length >= 2 ? (
            <div className="min-w-[16rem] space-y-2 text-left">
              {(sku.packProfileIds || []).map((id) => {
                const pack = workspace.packProfiles.find((p) => p.id === id);
                return (
                  <label key={id} className="grid grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-2">
                    <span className="text-xs leading-snug text-slate-800">
                      {pack?.profileName || "Carton"}
                      {pack ? <span className="mt-0.5 block text-[11px] font-medium text-slate-500">{pack.unitsPerBox}/box</span> : null}
                    </span>
                    <input
                      value={countDraft?.whByCarton?.[id] ?? "0"}
                      onChange={(e) => onCountChange({ whByCarton: { ...(countDraft?.whByCarton || {}), [id]: e.target.value } })}
                      className={`${inputSm} w-full text-right`}
                      inputMode="numeric"
                      aria-label={`${pack?.profileName || "Carton"} 3PL units`}
                    />
                  </label>
                );
              })}
              {countDraft?.whByCarton?.[""] != null ? (
                <label className="grid grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-2">
                  <span className="text-xs text-slate-600">Unassigned</span>
                  <input
                    value={countDraft.whByCarton[""]}
                    onChange={(e) => onCountChange({ whByCarton: { ...countDraft.whByCarton, "": e.target.value } })}
                    className={`${inputSm} w-full text-right`}
                    inputMode="numeric"
                    aria-label="Unassigned 3PL units"
                  />
                </label>
              ) : null}
            </div>
          ) : countMode ? (
            <input
              value={countDraft?.wh ?? ""}
              onChange={(e) => onCountChange({ wh: e.target.value })}
              className={`${inputSm} w-20 text-right`}
              inputMode="numeric"
            />
          ) : (
            <>
              <span className="font-medium">{whCell}</span>
              {(sku.packProfileIds || []).length >= 2 ? (
                <span className="mt-1 block min-w-[14rem] space-y-0.5 text-left text-[11px] leading-snug text-slate-500">
                  {(sku.packProfileIds || []).map((id) => {
                    const pack = workspace.packProfiles.find((p) => p.id === id);
                    const units = (sku.warehouseByCarton || []).find((c) => c.packProfileId === id)?.units ?? 0;
                    return (
                      <span key={id} className="block">
                        {fmtInt(units)} · {pack?.profileName || "Carton"}
                        {pack ? ` (${pack.unitsPerBox}/box)` : ""}
                      </span>
                    );
                  })}
                </span>
              ) : whBoxes ? (
                <span className="block text-xs text-slate-500">{whBoxes}</span>
              ) : null}
              {r.plannedToFba > 0 ? <span className="block text-xs text-slate-500">{fmtInt(r.plannedToFba)} on draft shipments</span> : null}
            </>
          )}
        </td>
        <td className={td("text-xs text-slate-600")}>
          {countMode && (sku.packProfileIds || []).length >= 2 ? (
            <div className="min-w-[14rem] space-y-1">
              <span className="block text-[11px] font-medium uppercase tracking-wide text-slate-400">Preferred</span>
              <select
                value={countDraft?.carton ?? sku.defaultPackProfileId ?? ""}
                onChange={(e) => onCountChange({ carton: e.target.value })}
                className={inputSm}
                disabled={!canEdit}
                style={{ minWidth: 220 }}
              >
                <option value="">No preferred carton</option>
                {(sku.packProfileIds || []).map((id) => {
                  const pack = workspace.packProfiles.find((p) => p.id === id);
                  if (!pack) return null;
                  return (
                    <option key={id} value={id}>
                      {pack.profileName} ({pack.unitsPerBox}/box)
                    </option>
                  );
                })}
              </select>
            </div>
          ) : countMode ? (
            workspace.packProfiles.length === 0 ? (
              <span className="text-slate-400">No cartons yet</span>
            ) : (
              <select
                value={countDraft?.carton ?? sku.defaultPackProfileId ?? ""}
                onChange={(e) => onCountChange({ carton: e.target.value })}
                className={inputSm}
                disabled={!canEdit}
                style={{ minWidth: 220 }}
              >
                <option value="">No carton</option>
                {workspace.packProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.profileName} ({p.unitsPerBox}/box)
                  </option>
                ))}
              </select>
            )
          ) : (sku.packProfileIds || []).length > 0 ? (
            <div className="min-w-[14rem] space-y-1 leading-snug">
              {(sku.packProfileIds || []).map((id) => {
                const pack = workspace.packProfiles.find((p) => p.id === id);
                if (!pack) return null;
                const preferred = id === sku.defaultPackProfileId;
                return (
                  <span key={id} className="block">
                    {pack.profileName} ({pack.unitsPerBox}/box)
                    {preferred ? <span className="ml-1 text-[11px] text-slate-400">preferred</span> : null}
                  </span>
                );
              })}
            </div>
          ) : (
            <span className="text-slate-400">—</span>
          )}
        </td>
        <td className={td("text-right")}>{r.onOrder > 0 ? fmtInt(r.onOrder) : <span className="text-slate-400">0</span>}</td>
        <td className={td("text-right")}>
          {r.fbaDaysOfCover == null ? "—" : <span className={r.fbaDaysOfCover <= r.fbaLeadDays + workspace.settings.safetyDays ? "font-semibold text-amber-700" : ""}>{fmtDec(r.fbaDaysOfCover, 0)}</span>}
        </td>
        <td className={td("text-right")}>{r.totalDaysOfCover == null ? "—" : fmtDec(r.totalDaysOfCover, 0)}</td>
        <td className={td("whitespace-nowrap")}>
          {r.reorderDate ? (
            <span className={r.daysUntilReorder != null && r.daysUntilReorder <= 0 ? "font-semibold text-red-700" : ""}>
              {r.daysUntilReorder != null && r.daysUntilReorder <= 0 ? "Now" : formatUkDate(r.reorderDate)}
            </span>
          ) : (
            "—"
          )}
        </td>
        <td className={td("text-right")}>
          {r.recommendedOrderUnits > 0 ? (
            <>
              <span className="font-semibold text-slate-900">{fmtInt(r.recommendedOrderUnits)}</span>
              {r.recommendedOrderBoxes ? <span className="block text-xs text-slate-500">{r.recommendedOrderBoxes} ctn</span> : null}
            </>
          ) : (
            <span className="text-slate-400">—</span>
          )}
        </td>
        <td className={td("text-right")}>
          {r.recommendedFbaUnits > 0 ? (
            <>
              <span className="font-semibold text-slate-900">{fmtInt(r.recommendedFbaUnits)}</span>
              {r.recommendedFbaBoxes ? <span className="block text-xs text-slate-500">{r.recommendedFbaBoxes} ctn</span> : null}
            </>
          ) : (
            <span className="text-slate-400">—</span>
          )}
        </td>
        <td className={td("text-right")}>{money(r.stockValue)}</td>
      </tr>
      {open ? (
        <tr className="border-t border-slate-100 bg-slate-50/60">
          <td />
          <td colSpan={14} className="px-2 py-3">
            <div className="grid gap-4 lg:grid-cols-3">
              <div className="space-y-2 text-sm">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Why</h4>
                <ul className="list-disc space-y-1 pl-4 text-slate-700">
                  {r.reasons.length === 0 ? <li>Stock covers demand comfortably.</li> : r.reasons.map((reason, i) => <li key={i}>{reason}</li>)}
                </ul>
                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-slate-600">
                  <dt>Supplier lead</dt><dd className="text-right">{r.supplierLeadDays}d</dd>
                  <dt>FBA transit + check-in</dt><dd className="text-right">{r.fbaLeadDays}d</dd>
                  <dt>Effective lead (incl. safety)</dt><dd className="text-right">{r.effectiveLeadDays}d</dd>
                  <dt>Reorder point (pipeline)</dt><dd className="text-right">{fmtInt(r.reorderPoint)}</dd>
                  <dt>FBA reorder point</dt><dd className="text-right">{fmtInt(r.fbaReorderPoint)}</dd>
                  <dt>Pipeline now</dt><dd className="text-right">{fmtInt(r.pipelineUnits)}</dd>
                  <dt>Projected FBA stockout</dt><dd className="text-right">{r.fbaStockoutDate ? formatUkDate(r.fbaStockoutDate) : "—"}</dd>
                  <dt>Projected total stockout</dt><dd className="text-right">{r.totalStockoutDate ? formatUkDate(r.totalStockoutDate) : "—"}</dd>
                  <dt>Stock source</dt>
                  <dd className="text-right">
                    FBA: {sku.fbaSource === "live" ? "Amazon live" : sku.fbaSource === "count" ? `count ${formatUkDate(sku.baselineDate || "")}` : "none"} · 3PL: {sku.warehouseSource === "count" ? `count ${formatUkDate(sku.baselineDate || "")}` : "none"}
                  </dd>
                  <dt>Unit cost</dt><dd className="text-right">{money(sku.unitCost)}</dd>
                </dl>
              </div>
              <div className="text-sm">
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Units sold</h4>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-slate-500">
                      <th className="py-1 text-left font-medium">Channel</th>
                      <th className="py-1 text-right font-medium">7d</th>
                      <th className="py-1 text-right font-medium">30d</th>
                      <th className="py-1 text-right font-medium">90d</th>
                      <th className="py-1 text-right font-medium">365d</th>
                      <th className="py-1 text-right font-medium">/month</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(["fba", "fbm", "temu", "tiktok"] as const).map((ch) => {
                      const d = sku.demand[ch];
                      if (!d && r.velocity[ch] === 0) return null;
                      return (
                        <tr key={ch} className="border-t border-slate-200">
                          <td className="py-1 uppercase text-slate-700">{ch === "fba" ? "Amazon FBA" : ch === "fbm" ? "Amazon FBM" : ch}</td>
                          <td className="py-1 text-right">{fmtInt(d?.units7 || 0)}</td>
                          <td className="py-1 text-right">{fmtInt(d?.units30 || 0)}</td>
                          <td className="py-1 text-right">{fmtInt(d?.units90 || 0)}</td>
                          <td className="py-1 text-right">{fmtInt(d?.units365 || 0)}</td>
                          <td className="py-1 text-right font-medium">{fmtDec(unitsPerMonth(r.velocity[ch]), 1)}</td>
                        </tr>
                      );
                    })}
                    {Object.keys(sku.demand).length === 0 ? (
                      <tr><td colSpan={6} className="py-2 text-slate-500">No sales in the last 12 months.</td></tr>
                    ) : null}
                  </tbody>
                </table>
                {sku.lastSaleDate ? <p className="mt-2 text-xs text-slate-500">Last logged sale: {formatUkDate(sku.lastSaleDate)}</p> : null}
              </div>
              <div className="text-sm">
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Planning settings for this SKU</h4>
                <div className="grid grid-cols-2 gap-2">
                  <label className="text-xs text-slate-600">
                    Supplier
                    <select value={draft.supplierId} onChange={(e) => setDraft({ ...draft, supplierId: e.target.value })} className={inputSm} disabled={!canEdit}>
                      <option value="">— none —</option>
                      {workspace.suppliers.map((s) => (
                        <option key={s.id} value={s.id}>{s.name} ({s.manufacturingDays + s.shippingDays}d)</option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs text-slate-600">
                    Lead time override (days)
                    <input value={draft.leadTimeDays} onChange={(e) => setDraft({ ...draft, leadTimeDays: e.target.value })} className={inputSm} placeholder={String(r.supplierLeadDays)} disabled={!canEdit} inputMode="numeric" />
                  </label>
                  <label className="text-xs text-slate-600">
                    MOQ (units)
                    <input value={draft.moq} onChange={(e) => setDraft({ ...draft, moq: e.target.value })} className={inputSm} disabled={!canEdit} inputMode="numeric" />
                  </label>
                  <label className="text-xs text-slate-600">
                    Default carton
                    <select value={draft.defaultPackProfileId} onChange={(e) => setDraft({ ...draft, defaultPackProfileId: e.target.value })} className={inputSm} disabled={!canEdit}>
                      <option value="">— none —</option>
                      {workspace.packProfiles.map((p) => (
                        <option key={p.id} value={p.id}>{p.profileName} ({p.unitsPerBox}/ctn)</option>
                      ))}
                    </select>
                    {(sku.packProfileIds || []).filter((id) => id !== draft.defaultPackProfileId).length > 0 ? (
                      <span className="mt-1 block text-[11px] text-slate-500">
                        Also linked:{" "}
                        {workspace.packProfiles
                          .filter((p) => (sku.packProfileIds || []).includes(p.id) && p.id !== draft.defaultPackProfileId)
                          .map((p) => `${p.profileName} (${p.unitsPerBox})`)
                          .join(", ")}
                      </span>
                    ) : null}
                  </label>
                  <label className="text-xs text-slate-600">
                    Velocity override (units/day)
                    <input value={draft.velocityOverride} onChange={(e) => setDraft({ ...draft, velocityOverride: e.target.value })} className={inputSm} disabled={!canEdit} inputMode="decimal" placeholder="auto" />
                  </label>
                  <label className="flex items-end gap-2 pb-1 text-xs text-slate-600">
                    <input type="checkbox" checked={draft.isPlanned} onChange={(e) => setDraft({ ...draft, isPlanned: e.target.checked })} disabled={!canEdit} /> Include in planning
                  </label>
                </div>
                {canEdit ? (
                  <button type="button" onClick={savePlanning} disabled={pending} className={`${btn.smallPrimary} mt-2`}>
                    {pending ? "Saving…" : "Save SKU settings"}
                  </button>
                ) : null}
              </div>
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}
