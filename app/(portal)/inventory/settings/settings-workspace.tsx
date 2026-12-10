"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { InventoryWorkspace, PackProfileRef, Supplier } from "@/lib/inventory/workspace";
import { buildSkuIndex, displaySku, downloadExcelTemplate, readTableFile } from "@/lib/inventory/spreadsheet";
import {
  bulkUpdateSkuPlanning,
  bulkUpsertPackProfiles,
  cleanupShadowPackLinks,
  deletePackProfile,
  deletePackProfiles,
  deleteSupplier,
  deleteWarehouse,
  saveInventorySettings,
  upsertPackProfile,
  upsertSupplier,
  upsertWarehouse,
  type InventorySettingsInput,
  type PackProfileInput,
  type SupplierInput,
} from "../actions";
import { Card, EmptyState, Field, Modal, Notice, ProductCell, btn, fmtInt, input, inputSm, td, th } from "../_components/ui";

type Tab = "planning" | "suppliers" | "warehouses" | "cartons" | "skus";
const TABS: Array<{ key: Tab; label: string }> = [
  { key: "cartons", label: "Carton profiles" },
  { key: "planning", label: "Planning rules" },
  { key: "suppliers", label: "Suppliers" },
  { key: "warehouses", label: "Warehouses" },
  { key: "skus", label: "SKU planning" },
];

export default function SettingsWorkspace({ workspace, accountId, canEdit, initialTab }: { workspace: InventoryWorkspace; accountId: string; canEdit: boolean; initialTab?: string }) {
  const [tab, setTab] = useState<Tab>((TABS.find((t) => t.key === initialTab)?.key as Tab) || "cartons");
  const [notice, setNotice] = useState<{ kind: "ok" | "error" | "info"; text: string } | null>(null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1 rounded-xl border border-slate-200 bg-white p-1">
        {TABS.map((t) => (
          <button key={t.key} type="button" onClick={() => setTab(t.key)} className={`rounded-lg px-3 py-1.5 text-sm font-medium ${tab === t.key ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-100"}`}>
            {t.label}
          </button>
        ))}
      </div>
      {notice ? <Notice kind={notice.kind}>{notice.text}</Notice> : null}
      {tab === "planning" ? <PlanningRules workspace={workspace} accountId={accountId} canEdit={canEdit} notify={setNotice} /> : null}
      {tab === "suppliers" ? <Suppliers workspace={workspace} accountId={accountId} canEdit={canEdit} notify={setNotice} /> : null}
      {tab === "warehouses" ? <Warehouses workspace={workspace} accountId={accountId} canEdit={canEdit} notify={setNotice} /> : null}
      {tab === "cartons" ? <Cartons workspace={workspace} accountId={accountId} canEdit={canEdit} notify={setNotice} /> : null}
      {tab === "skus" ? <SkuPlanning workspace={workspace} accountId={accountId} canEdit={canEdit} notify={setNotice} /> : null}
    </div>
  );
}

type SectionProps = { workspace: InventoryWorkspace; accountId: string; canEdit: boolean; notify: (n: { kind: "ok" | "error" | "info"; text: string } | null) => void };

// ---------------------------------------------------------------------------
// Planning rules
// ---------------------------------------------------------------------------

function PlanningRules({ workspace, accountId, canEdit, notify }: SectionProps) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const s = workspace.settings;
  const [form, setForm] = useState({
    leadTimeDays: String(s.leadTimeDays),
    amazonCoverDays: String(s.amazonCoverDays),
    warehouseCoverDays: String(s.warehouseCoverDays),
    fbaTransitDays: String(s.fbaTransitDays),
    fbaCheckinDays: String(s.fbaCheckinDays),
    safetyDays: String(s.safetyDays),
    overstockDays: String(s.overstockDays),
    growthRatePct: String(s.growthRatePct),
    d7: String(Math.round(s.velocityWeights.d7 * 100)),
    d30: String(Math.round(s.velocityWeights.d30 * 100)),
    d90: String(Math.round(s.velocityWeights.d90 * 100)),
    storageCostPerPallet: String(s.storageCostPerPallet),
    storageCostPeriod: s.storageCostPeriod,
  });
  const weightSum = (Number(form.d7) || 0) + (Number(form.d30) || 0) + (Number(form.d90) || 0);
  const n = (k: keyof typeof form) => Number(form[k]) || 0;

  function save() {
    if (weightSum <= 0) return notify({ kind: "error", text: "Velocity weights must add up to more than zero." });
    const payload: InventorySettingsInput = {
      leadTimeDays: n("leadTimeDays"),
      amazonCoverDays: n("amazonCoverDays"),
      warehouseCoverDays: n("warehouseCoverDays"),
      fbaTransitDays: n("fbaTransitDays"),
      fbaCheckinDays: n("fbaCheckinDays"),
      safetyDays: n("safetyDays"),
      overstockDays: n("overstockDays"),
      growthRatePct: n("growthRatePct"),
      velocityWeights: { d7: n("d7") / weightSum, d30: n("d30") / weightSum, d90: n("d90") / weightSum },
      storageCostPerPallet: n("storageCostPerPallet"),
      storageCostPeriod: form.storageCostPeriod,
    };
    startTransition(async () => {
      const res = await saveInventorySettings(accountId, payload);
      notify(res.ok ? { kind: "ok", text: "Planning rules saved. The planner has been recalculated." } : { kind: "error", text: res.error });
      router.refresh();
    });
  }

  // Plain function (not a nested component) so inputs keep focus between renders.
  const F = (k: keyof typeof form, label: string, hint: string, suffix = "days") => (
    <Field key={k} label={label} hint={hint}>
      <div className="flex items-center gap-2">
        <input value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} className={input} inputMode="decimal" disabled={!canEdit} />
        <span className="text-xs text-slate-500">{suffix}</span>
      </div>
    </Field>
  );

  return (
    <div className="space-y-4">
      <Card title="Lead times" subtitle="How long each leg of the supply chain takes. Suppliers and individual SKUs can override the supplier leg.">
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {F("leadTimeDays", "Default supplier lead time", "Manufacturing + shipping to the 3PL when a SKU has no supplier or override.")}
          {F("fbaTransitDays", "FBA transit", "3PL → Amazon fulfilment centre.")}
          {F("fbaCheckinDays", "FBA check-in", "Arrival → units become fulfillable. Amazon is often 3–10 days.")}
          {F("safetyDays", "Safety buffer", "Extra days added to every reorder point to absorb delays and spikes.")}
        </div>
      </Card>
      <Card title="Cover targets" subtitle="How much stock the planner aims for once an order or shipment lands.">
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {F("amazonCoverDays", "FBA cover after a shipment", "Days of FBA sales each shipment should cover. 30–45 keeps storage fees low.")}
          {F("warehouseCoverDays", "Total cover after a PO", "Days of total sales a supplier order should cover (all channels, incl. the stock still in FBA).")}
          {F("overstockDays", "Overstock threshold", "Flag SKUs with more days of cover than this.")}
          {F("growthRatePct", "Growth adjustment", "Scale forecast velocity up (+) or down (−), e.g. 20 for a Q4 push.", "%")}
        </div>
      </Card>
      <Card title="Velocity blend" subtitle="Weights for the 7 / 30 / 90-day daily averages. They are normalised automatically; new SKUs only count the days they have existed.">
        <div className="grid gap-4 md:grid-cols-3">
          {F("d7", "Last 7 days", "Reacts fast to recent changes.", "%")}
          {F("d30", "Last 30 days", "The main signal for most SKUs.", "%")}
          {F("d90", "Last 90 days", "Smooths out promotions and stockouts.", "%")}
        </div>
        <p className="mt-2 text-xs text-slate-500">Current total {weightSum}% → normalised to {weightSum ? `${Math.round((n("d7") / weightSum) * 100)} / ${Math.round((n("d30") / weightSum) * 100)} / ${Math.round((n("d90") / weightSum) * 100)}` : "—"}.</p>
      </Card>
      <Card title="3PL storage" subtitle="Used for pallet cost estimates on purchase orders.">
        <div className="grid gap-4 md:grid-cols-3">
          {F("storageCostPerPallet", "Storage cost per pallet", "What the 3PL charges per pallet.", workspace.currency)}
          <Field label="Billing period" hint="Per week or per month.">
            <select value={form.storageCostPeriod} onChange={(e) => setForm({ ...form, storageCostPeriod: e.target.value as "week" | "month" })} className={input} disabled={!canEdit}>
              <option value="week">per week</option>
              <option value="month">per month</option>
            </select>
          </Field>
        </div>
      </Card>
      {canEdit ? (
        <div className="flex justify-end">
          <button type="button" className={btn.primary} onClick={save} disabled={pending}>{pending ? "Saving…" : "Save planning rules"}</button>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

const emptySupplier: SupplierInput = { name: "", contactName: "", email: "", phone: "", country: "", currency: "GBP", manufacturingDays: 30, shippingDays: 45, paymentTerms: "", notes: "", isActive: true };

function Suppliers({ workspace, accountId, canEdit, notify }: SectionProps) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [editing, setEditing] = useState<SupplierInput | null>(null);
  const [editingBaseline, setEditingBaseline] = useState("");
  const skuCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of workspace.skus) if (s.supplierId) m.set(s.supplierId, (m.get(s.supplierId) || 0) + 1);
    return m;
  }, [workspace.skus]);

  function supplierSnapshot(input: SupplierInput) {
    return JSON.stringify(input);
  }

  function openSupplier(input: SupplierInput) {
    setEditing(input);
    setEditingBaseline(supplierSnapshot(input));
  }

  function closeSupplier() {
    setEditing(null);
    setEditingBaseline("");
  }

  const supplierDirty = Boolean(editing && supplierSnapshot(editing) !== editingBaseline);

  function save() {
    if (!editing?.name.trim()) return notify({ kind: "error", text: "Supplier name is required." });
    startTransition(async () => {
      const res = await upsertSupplier(accountId, { ...editing, manufacturingDays: Number(editing.manufacturingDays) || 0, shippingDays: Number(editing.shippingDays) || 0 });
      if (!res.ok) notify({ kind: "error", text: res.error });
      else {
        notify({ kind: "ok", text: "Supplier saved." });
        closeSupplier();
      }
      router.refresh();
    });
  }

  function remove(s: Supplier) {
    if (!confirm(`Delete ${s.name}? SKUs linked to it keep their own lead-time override, if any.`)) return;
    startTransition(async () => {
      const res = await deleteSupplier(accountId, s.id);
      notify(res.ok ? { kind: "ok", text: "Supplier deleted." } : { kind: "error", text: res.error });
      router.refresh();
    });
  }

  return (
    <Card
      title="Suppliers"
      subtitle="Each supplier's manufacturing and shipping time drives the reorder date for its SKUs. Purchase orders are raised per supplier."
      actions={canEdit ? <button type="button" className={btn.smallPrimary} onClick={() => openSupplier({ ...emptySupplier })}>+ Supplier</button> : null}
    >
      {workspace.suppliers.length === 0 ? (
        <EmptyState>No suppliers yet. Add your manufacturer(s), then assign SKUs to them under “SKU planning”.</EmptyState>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="bg-slate-50">
                <th className={th()}>Name</th>
                <th className={th()}>Contact</th>
                <th className={th()}>Country</th>
                <th className={th("text-right")}>Manufacturing</th>
                <th className={th("text-right")}>Shipping</th>
                <th className={th("text-right")}>Total lead</th>
                <th className={th()}>Terms</th>
                <th className={th("text-right")}>SKUs</th>
                <th className={th()}></th>
              </tr>
            </thead>
            <tbody>
              {workspace.suppliers.map((s) => (
                <tr key={s.id} className={`border-t border-slate-100 ${!s.isActive ? "opacity-60" : ""}`}>
                  <td className={td("font-medium")}>{s.name}{!s.isActive ? <span className="ml-2 text-xs text-slate-500">inactive</span> : null}</td>
                  <td className={td("text-xs")}>{[s.contactName, s.email, s.phone].filter(Boolean).join(" · ") || "—"}</td>
                  <td className={td()}>{s.country || "—"}</td>
                  <td className={td("text-right")}>{s.manufacturingDays} d</td>
                  <td className={td("text-right")}>{s.shippingDays} d</td>
                  <td className={td("text-right font-semibold")}>{s.manufacturingDays + s.shippingDays} d</td>
                  <td className={td("text-xs")}>{s.paymentTerms || "—"}</td>
                  <td className={td("text-right")}>{skuCount.get(s.id) || 0}</td>
                  <td className={td("whitespace-nowrap text-right text-xs")}>
                    {canEdit ? (
                      <>
                        <button type="button" className="text-plum-700 hover:underline" onClick={() => openSupplier({ id: s.id, name: s.name, contactName: s.contactName || "", email: s.email || "", phone: s.phone || "", country: s.country || "", currency: s.currency, manufacturingDays: s.manufacturingDays, shippingDays: s.shippingDays, paymentTerms: s.paymentTerms || "", notes: s.notes || "", isActive: s.isActive })}>edit</button>
                        <button type="button" className="ml-2 text-rose-600 hover:underline" onClick={() => remove(s)} disabled={pending}>delete</button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing ? (
        <Modal title={editing.id ? "Edit supplier" : "New supplier"} onClose={closeSupplier} dirty={supplierDirty}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name" className="col-span-2"><input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} className={input} autoFocus /></Field>
            <Field label="Contact name"><input value={editing.contactName || ""} onChange={(e) => setEditing({ ...editing, contactName: e.target.value })} className={input} /></Field>
            <Field label="Country"><input value={editing.country || ""} onChange={(e) => setEditing({ ...editing, country: e.target.value })} className={input} placeholder="China" /></Field>
            <Field label="Email"><input value={editing.email || ""} onChange={(e) => setEditing({ ...editing, email: e.target.value })} className={input} /></Field>
            <Field label="Phone / WeChat"><input value={editing.phone || ""} onChange={(e) => setEditing({ ...editing, phone: e.target.value })} className={input} /></Field>
            <Field label="Manufacturing days" hint="Order → goods ready"><input value={String(editing.manufacturingDays)} onChange={(e) => setEditing({ ...editing, manufacturingDays: Number(e.target.value) || 0 })} className={input} inputMode="numeric" /></Field>
            <Field label="Shipping days" hint="Goods ready → received at 3PL"><input value={String(editing.shippingDays)} onChange={(e) => setEditing({ ...editing, shippingDays: Number(e.target.value) || 0 })} className={input} inputMode="numeric" /></Field>
            <Field label="Payment terms"><input value={editing.paymentTerms || ""} onChange={(e) => setEditing({ ...editing, paymentTerms: e.target.value })} className={input} placeholder="30% deposit, 70% before shipping" /></Field>
            <Field label="Currency"><input value="GBP" readOnly className={`${input} bg-slate-50`} /></Field>
            <Field label="Notes" className="col-span-2"><input value={editing.notes || ""} onChange={(e) => setEditing({ ...editing, notes: e.target.value })} className={input} /></Field>
            <label className="col-span-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={editing.isActive !== false} onChange={(e) => setEditing({ ...editing, isActive: e.target.checked })} /> Active</label>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              className={btn.secondary}
              onClick={() => {
                if (supplierDirty && !confirm("You have unsaved changes. Discard them?")) return;
                closeSupplier();
              }}
              disabled={pending}
            >
              Cancel
            </button>
            <button type="button" className={btn.primary} onClick={save} disabled={pending}>{pending ? "Saving…" : "Save"}</button>
          </div>
        </Modal>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Warehouses
// ---------------------------------------------------------------------------

function Warehouses({ workspace, accountId, canEdit, notify }: SectionProps) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [name, setName] = useState("");
  const [editId, setEditId] = useState<string | null>(null);

  function save() {
    if (!name.trim()) return;
    startTransition(async () => {
      const res = await upsertWarehouse(accountId, { id: editId, name: name.trim() });
      if (!res.ok) notify({ kind: "error", text: res.error });
      else {
        notify({ kind: "ok", text: "Warehouse saved." });
        setName("");
        setEditId(null);
      }
      router.refresh();
    });
  }

  function remove(id: string, n: string) {
    if (!confirm(`Delete ${n}? Movements and sales keep their history but lose the warehouse link.`)) return;
    startTransition(async () => {
      const res = await deleteWarehouse(accountId, id);
      notify(res.ok ? { kind: "ok", text: "Warehouse deleted." } : { kind: "error", text: res.error });
      router.refresh();
    });
  }

  return (
    <Card title="Warehouses" subtitle={`Where stock sits before it goes to Amazon or ships FBM. ${workspace.defaultWarehouseId ? `“${workspace.warehouses.find((w) => w.id === workspace.defaultWarehouseId)?.name}” is the default for FBM / Temu / TikTok sales.` : ""}`}>
      {workspace.warehouses.length === 0 ? <EmptyState>No warehouse yet — add your 3PL (e.g. Sportive).</EmptyState> : (
        <ul className="divide-y divide-slate-100">
          {workspace.warehouses.map((w) => (
            <li key={w.id} className="flex items-center justify-between py-2 text-sm">
              <span className="font-medium">{w.name}{w.id === workspace.defaultWarehouseId ? <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">default</span> : null}</span>
              {canEdit ? (
                <span className="text-xs">
                  <button type="button" className="text-plum-700 hover:underline" onClick={() => { setEditId(w.id); setName(w.name); }}>rename</button>
                  <button type="button" className="ml-2 text-rose-600 hover:underline" onClick={() => remove(w.id, w.name)} disabled={pending}>delete</button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {canEdit ? (
        <div className="mt-3 flex gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} className={input} placeholder={editId ? "New name" : "Warehouse name"} onKeyDown={(e) => { if (e.key === "Enter") save(); }} />
          {editId ? <button type="button" className={btn.secondary} onClick={() => { setEditId(null); setName(""); }}>Cancel</button> : null}
          <button type="button" className={btn.primary} onClick={save} disabled={pending || !name.trim()}>{editId ? "Rename" : "Add"}</button>
        </div>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Carton profiles
// ---------------------------------------------------------------------------

const emptyPack: PackProfileInput = {
  profileName: "",
  unitsPerBox: 0,
  boxLength: 0,
  boxWidth: 0,
  boxHeight: 0,
  dimensionUnit: "cm",
  boxWeight: null,
  weightUnit: "kg",
  mappingIds: [],
};

function Cartons({ workspace, accountId, canEdit, notify }: SectionProps) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, startTransition] = useTransition();
  const [editing, setEditing] = useState<PackProfileInput | null>(null);
  const [editingBaseline, setEditingBaseline] = useState("");
  const [skuSearch, setSkuSearch] = useState("");
  const [listSearch, setListSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const skuById = useMemo(() => new Map(workspace.skus.map((s) => [s.mappingId, s])), [workspace.skus]);
  const usage = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const s of workspace.skus) {
      for (const packId of s.packProfileIds || []) {
        const list = m.get(packId) || [];
        list.push(s.mappingId);
        m.set(packId, list);
      }
    }
    return m;
  }, [workspace.skus]);

  const filteredProfiles = useMemo(() => {
    const q = listSearch.trim().toLowerCase();
    if (!q) return workspace.packProfiles;
    return workspace.packProfiles.filter((p) => {
      if (p.profileName.toLowerCase().includes(q)) return true;
      const ids = usage.get(p.id) || [];
      return ids.some((id) => {
        const s = skuById.get(id);
        if (!s) return false;
        return `${s.productName} ${s.amazonSku || ""} ${s.temuSkuId || ""} ${s.tiktokSku || ""} ${s.asin || ""}`
          .toLowerCase()
          .includes(q);
      });
    });
  }, [workspace.packProfiles, listSearch, usage, skuById]);

  const filteredIdSet = useMemo(() => new Set(filteredProfiles.map((p) => p.id)), [filteredProfiles]);
  const selectedVisibleCount = useMemo(
    () => [...selectedIds].filter((id) => filteredIdSet.has(id)).length,
    [selectedIds, filteredIdSet]
  );
  const allFilteredSelected = filteredProfiles.length > 0 && selectedVisibleCount === filteredProfiles.length;

  function packSnapshot(input: PackProfileInput) {
    return JSON.stringify({
      id: input.id || null,
      profileName: input.profileName,
      unitsPerBox: input.unitsPerBox,
      boxLength: input.boxLength,
      boxWidth: input.boxWidth,
      boxHeight: input.boxHeight,
      dimensionUnit: input.dimensionUnit,
      boxWeight: input.boxWeight,
      weightUnit: input.weightUnit,
      mappingIds: [...(input.mappingIds || [])].sort(),
    });
  }

  function openEdit(p?: PackProfileRef) {
    if (!p) {
      const draft = { ...emptyPack, mappingIds: [] };
      setEditing(draft);
      setEditingBaseline(packSnapshot(draft));
      setSkuSearch("");
      return;
    }
    // Prefer host SKUs only — drop channel shadow mapping ids from the editor.
    const mappingIds = [...(usage.get(p.id) || [])].filter((id) => {
      const sku = skuById.get(id);
      return !sku?.linkedHostMappingId;
    });
    const draft: PackProfileInput = {
      id: p.id,
      profileName: p.profileName,
      unitsPerBox: p.unitsPerBox,
      boxLength: p.boxLength,
      boxWidth: p.boxWidth,
      boxHeight: p.boxHeight,
      dimensionUnit: p.dimensionUnit,
      boxWeight: p.boxWeight,
      weightUnit: p.weightUnit,
      mappingIds,
    };
    setEditing(draft);
    setEditingBaseline(packSnapshot(draft));
    setSkuSearch("");
  }

  function closeEdit() {
    setEditing(null);
    setEditingBaseline("");
  }

  function uniqueCopyName(base: string) {
    const names = new Set(workspace.packProfiles.map((p) => p.profileName.trim().toLowerCase()));
    const root = base.trim() || "Carton";
    let candidate = `${root} (copy)`;
    let n = 2;
    while (names.has(candidate.toLowerCase())) {
      candidate = `${root} (copy ${n})`;
      n += 1;
    }
    return candidate;
  }

  /** Clone a carton into the new-carton editor (no id yet — Save creates it). */
  function duplicate(p: PackProfileRef) {
    const mappingIds = [...(usage.get(p.id) || [])].filter((id) => {
      const sku = skuById.get(id);
      return !sku?.linkedHostMappingId;
    });
    const draft: PackProfileInput = {
      profileName: uniqueCopyName(p.profileName),
      unitsPerBox: p.unitsPerBox,
      boxLength: p.boxLength,
      boxWidth: p.boxWidth,
      boxHeight: p.boxHeight,
      dimensionUnit: p.dimensionUnit,
      boxWeight: p.boxWeight,
      weightUnit: p.weightUnit,
      mappingIds,
    };
    setEditing(draft);
    // Empty baseline so the modal treats the draft as dirty until saved/cancelled.
    setEditingBaseline("");
    setSkuSearch("");
  }

  const cartonDirty = Boolean(editing && packSnapshot(editing) !== editingBaseline);

  function save() {
    if (!editing?.profileName.trim()) return notify({ kind: "error", text: "Give the carton a name." });
    if (!(Number(editing.unitsPerBox) > 0)) return notify({ kind: "error", text: "Units per carton must be above zero." });
    const mappingIds = (editing.mappingIds || []).filter((id) => !skuById.get(id)?.linkedHostMappingId);
    startTransition(async () => {
      const res = await upsertPackProfile(accountId, {
        ...editing,
        mappingIds,
      });
      if (!res.ok) notify({ kind: "error", text: res.error });
      else {
        notify({ kind: "ok", text: "Carton profile saved." });
        closeEdit();
      }
      router.refresh();
    });
  }

  function cleanupDuplicates() {
    if (
      !confirm(
        "Merge & permanently delete duplicate Temu/TikTok SKU rows?\n\nSales, carton links and channel IDs move onto the Amazon host first. This cannot be undone from the UI."
      )
    ) {
      return;
    }
    startTransition(async () => {
      const res = await cleanupShadowPackLinks(accountId);
      if (!res.ok) notify({ kind: "error", text: res.error });
      else {
        notify({
          kind: "ok",
          text: `Removed ${res.data?.deleted ?? 0} duplicate SKU(s): moved ${res.data?.salesMoved ?? 0} sale row(s), merged ${res.data?.salesMerged ?? 0}, migrated ${res.data?.packLinksMigrated ?? 0} carton link(s).`,
        });
      }
      router.refresh();
    });
  }

  function toggleSelected(id: string, on: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleSelectAllFiltered() {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const p of filteredProfiles) next.delete(p.id);
      } else {
        for (const p of filteredProfiles) next.add(p.id);
      }
      return next;
    });
  }

  function remove(p: PackProfileRef) {
    if (!confirm(`Delete “${p.profileName}”?`)) return;
    startTransition(async () => {
      const res = await deletePackProfile(accountId, p.id);
      if (res.ok) setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(p.id);
        return next;
      });
      notify(res.ok ? { kind: "ok", text: "Carton profile deleted." } : { kind: "error", text: res.error });
      router.refresh();
    });
  }

  function removeSelected() {
    const ids = [...selectedIds].filter((id) => filteredIdSet.has(id) || workspace.packProfiles.some((p) => p.id === id));
    if (!ids.length) return;
    const names = ids
      .map((id) => workspace.packProfiles.find((p) => p.id === id)?.profileName || id)
      .slice(0, 8);
    const extra = ids.length > names.length ? ` and ${ids.length - names.length} more` : "";
    if (!confirm(`Delete ${ids.length} carton profile${ids.length === 1 ? "" : "s"}?\n\n${names.join("\n")}${extra}`)) return;
    startTransition(async () => {
      const res = await deletePackProfiles(accountId, ids);
      if (res.ok) {
        setSelectedIds(new Set());
        notify({ kind: "ok", text: `Deleted ${res.data?.deleted ?? ids.length} carton profile(s).` });
      } else {
        notify({ kind: "error", text: res.error });
      }
      router.refresh();
    });
  }

  function downloadTemplate() {
    const skuList = workspace.skus.map((s) => displaySku(s)).filter(Boolean);
    const rows = workspace.packProfiles.flatMap((p) => {
      const ids = usage.get(p.id) || [];
      if (!ids.length) {
        return [[p.profileName, p.unitsPerBox, p.boxLength, p.boxWidth, p.boxHeight, p.dimensionUnit, p.boxWeight ?? "", p.weightUnit, ""]];
      }
      return ids.map((id) => {
        const s = workspace.skus.find((x) => x.mappingId === id);
        return [p.profileName, p.unitsPerBox, p.boxLength, p.boxWidth, p.boxHeight, p.dimensionUnit, p.boxWeight ?? "", p.weightUnit, s ? displaySku(s) : ""];
      });
    });
    void downloadExcelTemplate(`carton-profiles-${workspace.today}.xlsx`, {
      sheetName: "Cartons",
      columns: [
        { header: "carton_name", width: 20 },
        { header: "units_per_carton", width: 16 },
        { header: "length", width: 10 },
        { header: "width", width: 10 },
        { header: "height", width: 10 },
        { header: "dimension_unit", width: 14, inlineOptions: ["mm", "cm", "in"] },
        { header: "weight", width: 10 },
        { header: "weight_unit", width: 12, inlineOptions: ["kg", "lb"] },
        { header: "SKU", width: 22, listKey: "skus" },
      ],
      lists: { skus: skuList },
      rows,
      blankRows: 20,
    });
  }

  async function uploadCsv(file: File) {
    const rows = await readTableFile(file);
    if (rows.length < 2) return notify({ kind: "error", text: "File needs a header and at least one row." });
    const header = rows[0].map((h) => h.toLowerCase());
    const nameIdx = header.findIndex((h) => (h.includes("carton") && h.includes("name")) || h === "name" || h === "profile" || h === "carton_name");
    const unitsIdx = header.findIndex((h) => h.includes("units"));
    const lenIdx = header.findIndex((h) => h === "length" || h.includes("length"));
    const widIdx = header.findIndex((h) => h === "width" || h.includes("width"));
    const hgtIdx = header.findIndex((h) => h === "height" || h.includes("height"));
    const dimIdx = header.findIndex((h) => h.includes("dimension"));
    const wgtIdx = header.findIndex((h) => h === "weight" || (h.includes("weight") && !h.includes("unit")));
    const wgtUnitIdx = header.findIndex((h) => h.includes("weight") && h.includes("unit"));
    const skuIdx = header.findIndex((h) => h === "sku" || h.includes("amazon"));
    if (nameIdx < 0 || unitsIdx < 0) return notify({ kind: "error", text: "Need carton_name and units_per_carton columns." });
    const parsed = rows.slice(1).map((cols) => {
      const dimRaw = dimIdx >= 0 ? cols[dimIdx] : "cm";
      const dim = dimRaw === "mm" || dimRaw === "in" ? dimRaw : "cm";
      const wuRaw = wgtUnitIdx >= 0 ? cols[wgtUnitIdx] : "kg";
      return {
        profileName: cols[nameIdx] || "",
        unitsPerBox: Number(cols[unitsIdx]) || 0,
        boxLength: lenIdx >= 0 ? Number(cols[lenIdx]) || 0 : undefined,
        boxWidth: widIdx >= 0 ? Number(cols[widIdx]) || 0 : undefined,
        boxHeight: hgtIdx >= 0 ? Number(cols[hgtIdx]) || 0 : undefined,
        dimensionUnit: dim as "mm" | "cm" | "in",
        boxWeight: wgtIdx >= 0 && cols[wgtIdx] !== "" ? Number(cols[wgtIdx]) : null,
        weightUnit: (wuRaw === "lb" ? "lb" : "kg") as "kg" | "lb",
        amazonSku: skuIdx >= 0 ? cols[skuIdx] || null : null,
      };
    }).filter((r) => r.profileName && r.unitsPerBox > 0);
    if (!parsed.length) return notify({ kind: "error", text: "No valid carton rows found." });
    startTransition(async () => {
      const res = await bulkUpsertPackProfiles(accountId, parsed);
      if (!res.ok) notify({ kind: "error", text: res.error });
      else notify({ kind: "ok", text: `Saved ${res.data?.profiles} carton profile(s), linked ${res.data?.linked} SKU(s).` });
      router.refresh();
    });
  }

  const set = (patch: Partial<PackProfileInput>) => setEditing((e) => (e ? { ...e, ...patch } : e));
  const selected = new Set(editing?.mappingIds || []);
  const skuOptions = useMemo(() => {
    const q = skuSearch.trim().toLowerCase();
    const matches = (s: (typeof workspace.skus)[number]) => {
      if (!q) return true;
      return `${s.productName} ${s.amazonSku || ""} ${s.temuSkuId || ""} ${s.tiktokSku || ""} ${s.asin || ""}`
        .toLowerCase()
        .includes(q);
    };
    // One product can exist as an Amazon host mapping plus a Temu/TikTok
    // channel mapping. Display copies host IDs onto the channel row, so both
    // look identical here — keep the host (and any already-ticked rows).
    const candidates = workspace.skus.filter(
      (s) => selected.has(s.mappingId) || !s.linkedHostMappingId
    );
    const linked = candidates.filter((s) => selected.has(s.mappingId) && matches(s));
    const rest = candidates.filter((s) => !selected.has(s.mappingId) && matches(s)).slice(0, q ? 80 : 60);
    return [...linked, ...rest];
  }, [workspace.skus, skuSearch, editing?.mappingIds]);

  return (
    <Card
      title="Carton profiles"
      subtitle="Units per carton and carton size. One SKU can link to several cartons (e.g. 10/box and 12/box); one carton can cover many SKUs. FBA/PO lines pick the carton; a preferred carton is only for autofill."
      actions={
        <>
          <input
            value={listSearch}
            onChange={(e) => setListSearch(e.target.value)}
            placeholder="Search carton or SKU…"
            className={inputSm}
            style={{ width: 200 }}
          />
          <button type="button" className={btn.small} onClick={downloadTemplate}>Download Excel</button>
          {canEdit ? (
            <>
              {selectedIds.size > 0 ? (
                <button
                  type="button"
                  className={btn.small}
                  onClick={removeSelected}
                  disabled={pending}
                  style={{ color: "#be123c", borderColor: "#fecdd3" }}
                >
                  Delete selected ({selectedIds.size})
                </button>
              ) : null}
              <button type="button" className={btn.small} onClick={cleanupDuplicates} disabled={pending}>
                Remove duplicate SKUs
              </button>
              <button type="button" className={btn.small} onClick={() => fileRef.current?.click()} disabled={pending}>Upload</button>
              <button type="button" className={btn.smallPrimary} onClick={() => openEdit()}>+ Carton</button>
              <input ref={fileRef} type="file" accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void uploadCsv(f); }} />
            </>
          ) : null}
        </>
      }
    >
      {workspace.packProfiles.length === 0 ? <EmptyState>No carton profiles yet.</EmptyState> : filteredProfiles.length === 0 ? (
        <EmptyState>No cartons match “{listSearch.trim()}”.</EmptyState>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="bg-slate-50">
                {canEdit ? (
                  <th className={th("w-10")}>
                    <input
                      type="checkbox"
                      aria-label="Select all visible cartons"
                      checked={allFilteredSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = selectedVisibleCount > 0 && !allFilteredSelected;
                      }}
                      onChange={toggleSelectAllFiltered}
                    />
                  </th>
                ) : null}
                <th className={th()}>Name</th>
                <th className={th("text-right")}>Units / carton</th>
                <th className={th()}>Size</th>
                <th className={th("text-right")}>Weight</th>
                <th className={th("text-right")}>SKUs</th>
                <th className={th()}></th>
              </tr>
            </thead>
            <tbody>
              {filteredProfiles.map((p) => {
                const checked = selectedIds.has(p.id);
                return (
                  <tr key={p.id} className={`border-t border-slate-100 ${checked ? "bg-plum-50/40" : ""}`}>
                    {canEdit ? (
                      <td className={td()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${p.profileName}`}
                          checked={checked}
                          onChange={(e) => toggleSelected(p.id, e.target.checked)}
                        />
                      </td>
                    ) : null}
                    <td className={td("font-medium")}>{p.profileName}</td>
                    <td className={td("text-right")}>{fmtInt(p.unitsPerBox)}</td>
                    <td className={td()}>{p.boxLength} × {p.boxWidth} × {p.boxHeight} {p.dimensionUnit}</td>
                    <td className={td("text-right")}>{p.boxWeight == null ? "—" : `${p.boxWeight} ${p.weightUnit}`}</td>
                    <td className={td("text-right")}>{(usage.get(p.id) || []).length}</td>
                    <td className={td("whitespace-nowrap text-right text-xs")}>
                      {canEdit ? (
                        <>
                          <button type="button" className="text-plum-700 hover:underline" onClick={() => openEdit(p)}>edit</button>
                          <button type="button" className="ml-2 text-rose-600 hover:underline" onClick={() => remove(p)} disabled={pending}>delete</button>
                          <button type="button" className="ml-2 text-plum-700 hover:underline" onClick={() => duplicate(p)} disabled={pending}>duplicate</button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {editing ? (
        <Modal
          title={editing.id ? "Edit carton" : editingBaseline === "" ? "Duplicate carton" : "New carton"}
          onClose={closeEdit}
          dirty={cartonDirty}
        >
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name" className="col-span-2"><input value={editing.profileName} onChange={(e) => set({ profileName: e.target.value })} className={input} placeholder="Master carton 24pc" autoFocus /></Field>
            <Field label="Units per carton"><input value={editing.unitsPerBox || ""} onChange={(e) => set({ unitsPerBox: Number(e.target.value) || 0 })} className={input} inputMode="numeric" /></Field>
            <Field label="Dimension unit">
              <select value={editing.dimensionUnit} onChange={(e) => set({ dimensionUnit: e.target.value as "mm" | "cm" | "in" })} className={input}><option value="cm">cm</option><option value="mm">mm</option><option value="in">in</option></select>
            </Field>
            <Field label="Length"><input value={editing.boxLength || ""} onChange={(e) => set({ boxLength: Number(e.target.value) || 0 })} className={input} inputMode="decimal" /></Field>
            <Field label="Width"><input value={editing.boxWidth || ""} onChange={(e) => set({ boxWidth: Number(e.target.value) || 0 })} className={input} inputMode="decimal" /></Field>
            <Field label="Height"><input value={editing.boxHeight || ""} onChange={(e) => set({ boxHeight: Number(e.target.value) || 0 })} className={input} inputMode="decimal" /></Field>
            <Field label="Carton weight">
              <div className="flex gap-2">
                <input value={editing.boxWeight ?? ""} onChange={(e) => set({ boxWeight: e.target.value === "" ? null : Number(e.target.value) })} className={input} inputMode="decimal" />
                <select value={editing.weightUnit} onChange={(e) => set({ weightUnit: e.target.value as "kg" | "lb" })} className={`${input} w-20`}><option value="kg">kg</option><option value="lb">lb</option></select>
              </div>
            </Field>
            <Field label={`Linked SKUs (${selected.size})`} className="col-span-2">
              <p className="mb-2 text-xs text-slate-500">Tick every SKU that can use this carton. Other cartons already on a SKU stay linked.</p>
              <input value={skuSearch} onChange={(e) => setSkuSearch(e.target.value)} className={`${input} mb-2`} placeholder="Search product or SKU…" />
              <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-200">
                {skuOptions.map((s) => {
                  const on = selected.has(s.mappingId);
                  const otherCount = (s.packProfileIds || []).filter((id) => id !== editing.id).length;
                  return (
                    <label key={s.mappingId} className="flex cursor-pointer items-start gap-2 border-b border-slate-100 px-2 py-1.5 text-sm last:border-0 hover:bg-slate-50">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={on}
                        onChange={() => {
                          const next = new Set(selected);
                          if (on) next.delete(s.mappingId);
                          else next.add(s.mappingId);
                          set({ mappingIds: Array.from(next) });
                        }}
                      />
                      <span className="min-w-0 flex-1">
                        <ProductCell productName={s.productName} amazonSku={s.amazonSku} asin={s.asin} temuSkuId={s.temuSkuId} tiktokSku={s.tiktokSku} />
                        {otherCount > 0 ? (
                          <span className="mt-0.5 block text-[11px] text-slate-500">
                            {otherCount} other carton{otherCount === 1 ? "" : "s"} already linked
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
                {skuOptions.length === 0 ? <p className="px-3 py-2 text-xs text-slate-500">No SKUs match.</p> : null}
              </div>
            </Field>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              className={btn.secondary}
              onClick={() => {
                if (cartonDirty && !confirm("You have unsaved changes. Discard them?")) return;
                closeEdit();
              }}
              disabled={pending}
            >
              Cancel
            </button>
            <button type="button" className={btn.primary} onClick={save} disabled={pending}>{pending ? "Saving…" : "Save"}</button>
          </div>
        </Modal>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// SKU planning table
// ---------------------------------------------------------------------------

type SkuDraft = { supplierId: string; leadTimeDays: string; moq: string; defaultPackProfileId: string; velocityOverride: string; isPlanned: boolean };

function SkuPlanning({ workspace, accountId, canEdit, notify }: SectionProps) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, startTransition] = useTransition();
  const [search, setSearch] = useState("");
  const [showExcluded, setShowExcluded] = useState(true);
  const initial = useMemo(() => {
    const m: Record<string, SkuDraft> = {};
    for (const s of workspace.skus) m[s.mappingId] = { supplierId: s.supplierId || "", leadTimeDays: s.leadTimeDays == null ? "" : String(s.leadTimeDays), moq: s.moq == null ? "" : String(s.moq), defaultPackProfileId: s.defaultPackProfileId || "", velocityOverride: s.velocityOverride == null ? "" : String(s.velocityOverride), isPlanned: s.isPlanned };
    return m;
  }, [workspace.skus]);
  const [draft, setDraft] = useState<Record<string, SkuDraft>>(initial);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkSupplier, setBulkSupplier] = useState("");
  const [bulkPack, setBulkPack] = useState("");

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workspace.skus.filter((s) => (showExcluded || s.isPlanned) && (!q || `${s.productName} ${s.amazonSku || ""} ${s.asin || ""}`.toLowerCase().includes(q)));
  }, [workspace.skus, search, showExcluded]);

  const dirty = useMemo(() => Object.keys(draft).filter((id) => JSON.stringify(draft[id]) !== JSON.stringify(initial[id])), [draft, initial]);

  function patch(id: string, p: Partial<SkuDraft>) {
    setDraft((d) => ({ ...d, [id]: { ...d[id], ...p } }));
  }

  function save() {
    const payload = dirty.map((id) => {
      const d = draft[id];
      return { mappingId: id, supplierId: d.supplierId || null, leadTimeDays: d.leadTimeDays === "" ? null : Number(d.leadTimeDays), moq: d.moq === "" ? null : Number(d.moq), defaultPackProfileId: d.defaultPackProfileId || null, velocityOverride: d.velocityOverride === "" ? null : Number(d.velocityOverride), isPlanned: d.isPlanned };
    });
    startTransition(async () => {
      const res = await bulkUpdateSkuPlanning(accountId, payload);
      notify(res.ok ? { kind: "ok", text: `${res.data?.updated} SKU${res.data?.updated === 1 ? "" : "s"} updated.` } : { kind: "error", text: res.error });
      router.refresh();
    });
  }

  function applyBulk() {
    const ids = Array.from(selected);
    setDraft((d) => {
      const n = { ...d };
      for (const id of ids) n[id] = { ...n[id], ...(bulkSupplier ? { supplierId: bulkSupplier === "__none" ? "" : bulkSupplier } : {}), ...(bulkPack ? { defaultPackProfileId: bulkPack === "__none" ? "" : bulkPack } : {}) };
      return n;
    });
    setSelected(new Set());
  }

  function downloadCsv() {
    const supplierName = new Map(workspace.suppliers.map((s) => [s.id, s.name]));
    const packName = new Map(workspace.packProfiles.map((p) => [p.id, p.profileName]));
    const skuList = rows.map((s) => displaySku(s)).filter(Boolean);
    const supplierList = workspace.suppliers.map((s) => s.name);
    const cartonList = workspace.packProfiles.map((p) => p.profileName);
    void downloadExcelTemplate(`sku-planning-${workspace.today}.xlsx`, {
      sheetName: "SKU planning",
      columns: [
        { header: "SKU", width: 22, listKey: "skus" },
        { header: "Product", width: 28 },
        { header: "Supplier", width: 20, listKey: "suppliers" },
        { header: "Lead override", width: 14 },
        { header: "MOQ", width: 10 },
        { header: "Carton", width: 18, listKey: "cartons" },
        { header: "Velocity override", width: 16 },
        { header: "Planned", width: 10, inlineOptions: ["yes", "no"] },
      ],
      lists: { skus: skuList, suppliers: supplierList, cartons: cartonList },
      rows: rows.map((s) => {
        const d = draft[s.mappingId];
        return [
          displaySku(s),
          s.productName,
          d.supplierId ? supplierName.get(d.supplierId) || "" : "",
          d.leadTimeDays,
          d.moq,
          d.defaultPackProfileId ? packName.get(d.defaultPackProfileId) || "" : "",
          d.velocityOverride,
          d.isPlanned ? "yes" : "no",
        ];
      }),
      blankRows: 10,
    });
  }

  async function uploadCsv(file: File) {
    const lines = await readTableFile(file);
    if (lines.length < 2) return notify({ kind: "error", text: "File needs a header and rows." });
    const header = lines[0].map((h) => h.toLowerCase());
    const skuIdx = header.findIndex((h) => h === "amazon sku" || h === "sku");
    const supIdx = header.findIndex((h) => h.includes("supplier"));
    const leadIdx = header.findIndex((h) => h.includes("lead"));
    const moqIdx = header.findIndex((h) => h.includes("moq"));
    const cartonIdx = header.findIndex((h) => h.includes("carton"));
    const velIdx = header.findIndex((h) => h.includes("velocity"));
    const plannedIdx = header.findIndex((h) => h.includes("planned"));
    if (skuIdx < 0) return notify({ kind: "error", text: "Need a SKU column. Download the Excel template and use the dropdown." });
    const supplierByName = new Map(workspace.suppliers.map((s) => [s.name.trim().toLowerCase(), s.id]));
    const packByName = new Map(workspace.packProfiles.map((p) => [p.profileName.trim().toLowerCase(), p.id]));
    const skuIndex = buildSkuIndex(workspace.skus);
    const payload: Array<{ mappingId: string } & Parameters<typeof bulkUpdateSkuPlanning>[1][number]> = [];
    for (const cols of lines.slice(1)) {
      const sku = cols[skuIdx] || "";
      const mappingId = skuIndex.get(sku.trim().toUpperCase()) || "";
      if (!mappingId || !draft[mappingId]) continue;
      const supplierName = supIdx >= 0 ? cols[supIdx] : "";
      const cartonName = cartonIdx >= 0 ? cols[cartonIdx] : "";
      const plannedRaw = plannedIdx >= 0 ? cols[plannedIdx].toLowerCase() : "";
      payload.push({
        mappingId,
        supplierId: supplierName ? supplierByName.get(supplierName.toLowerCase()) || null : draft[mappingId].supplierId || null,
        leadTimeDays: leadIdx >= 0 && cols[leadIdx] !== "" ? Number(cols[leadIdx]) : draft[mappingId].leadTimeDays === "" ? null : Number(draft[mappingId].leadTimeDays),
        moq: moqIdx >= 0 && cols[moqIdx] !== "" ? Number(cols[moqIdx]) : draft[mappingId].moq === "" ? null : Number(draft[mappingId].moq),
        defaultPackProfileId: cartonName ? packByName.get(cartonName.toLowerCase()) || null : draft[mappingId].defaultPackProfileId || null,
        velocityOverride: velIdx >= 0 && cols[velIdx] !== "" ? Number(cols[velIdx]) : draft[mappingId].velocityOverride === "" ? null : Number(draft[mappingId].velocityOverride),
        isPlanned: plannedIdx >= 0 ? !(plannedRaw === "no" || plannedRaw === "false" || plannedRaw === "0") : draft[mappingId].isPlanned,
      });
    }
    if (!payload.length) return notify({ kind: "error", text: "No matching SKU rows." });
    startTransition(async () => {
      const res = await bulkUpdateSkuPlanning(accountId, payload);
      notify(res.ok ? { kind: "ok", text: `Updated ${res.data?.updated} SKU(s) from upload.` } : { kind: "error", text: res.error });
      router.refresh();
    });
  }

  return (
    <Card
      title="SKU planning"
      subtitle="Assign supplier and optional preferred carton (autofill on new FBA/PO lines). Extra cartons are linked under Carton profiles — one SKU can have several. A sole linked carton becomes preferred automatically."
      actions={
        <>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search…" className={inputSm} style={{ width: 180 }} />
          <label className="flex items-center gap-1 text-xs text-slate-600"><input type="checkbox" checked={showExcluded} onChange={(e) => setShowExcluded(e.target.checked)} /> show excluded</label>
          <button type="button" className={btn.small} onClick={downloadCsv}>Download Excel</button>
          {canEdit ? <button type="button" className={btn.small} onClick={() => fileRef.current?.click()} disabled={pending}>Upload</button> : null}
          {canEdit ? <button type="button" className={btn.smallPrimary} onClick={save} disabled={pending || dirty.length === 0}>{pending ? "Saving…" : `Save ${dirty.length ? `(${dirty.length})` : ""}`}</button> : null}
          <input ref={fileRef} type="file" accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void uploadCsv(f); }} />
        </>
      }
    >
      {canEdit && selected.size > 0 ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-plum-200 bg-plum-50 px-3 py-2 text-sm">
          <span className="font-medium">{selected.size} selected:</span>
          <select value={bulkSupplier} onChange={(e) => setBulkSupplier(e.target.value)} className={inputSm} style={{ width: 180 }}>
            <option value="">Supplier (no change)</option>
            <option value="__none">— none —</option>
            {workspace.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <select value={bulkPack} onChange={(e) => setBulkPack(e.target.value)} className={inputSm} style={{ width: 180 }}>
            <option value="">Carton (no change)</option>
            <option value="__none">— none —</option>
            {workspace.packProfiles.map((p) => <option key={p.id} value={p.id}>{p.profileName}</option>)}
          </select>
          <button type="button" className={btn.small} onClick={applyBulk}>Apply</button>
          <button type="button" className={btn.small} onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      ) : null}
      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="bg-slate-50">
              {canEdit ? <th className={th("w-8")}><input type="checkbox" checked={selected.size > 0 && selected.size === rows.length} onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.mappingId)) : new Set())} /></th> : null}
              <th className={th()}>Product</th>
              <th className={th()}>Supplier</th>
              <th className={th("text-right")}>Lead override</th>
              <th className={th("text-right")}>MOQ</th>
              <th className={th()}>Preferred carton</th>
              <th className={th("text-right")}>Velocity override</th>
              <th className={th("text-center")}>Planned</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const d = draft[s.mappingId];
              const changed = dirty.includes(s.mappingId);
              const linkedIds = s.packProfileIds || [];
              const otherPacks = workspace.packProfiles.filter((p) => linkedIds.includes(p.id) && p.id !== d.defaultPackProfileId);
              return (
                <tr key={s.mappingId} className={`border-t border-slate-100 ${changed ? "bg-amber-50/50" : ""} ${!d.isPlanned ? "opacity-70" : ""}`}>
                  {canEdit ? <td className={td()}><input type="checkbox" checked={selected.has(s.mappingId)} onChange={(e) => { const n = new Set(selected); if (e.target.checked) n.add(s.mappingId); else n.delete(s.mappingId); setSelected(n); }} /></td> : null}
                  <td className={td()}><ProductCell productName={s.productName} amazonSku={s.amazonSku} asin={s.asin} temuSkuId={s.temuSkuId} tiktokSku={s.tiktokSku} /></td>
                  <td className={td()}>
                    <select value={d.supplierId} onChange={(e) => patch(s.mappingId, { supplierId: e.target.value })} className={inputSm} disabled={!canEdit} style={{ minWidth: 150 }}>
                      <option value="">—</option>
                      {workspace.suppliers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
                  </td>
                  <td className={td("text-right")}><input value={d.leadTimeDays} onChange={(e) => patch(s.mappingId, { leadTimeDays: e.target.value })} className={`${inputSm} w-20 text-right`} inputMode="numeric" placeholder={String(workspace.suppliers.find((x) => x.id === d.supplierId) ? (workspace.suppliers.find((x) => x.id === d.supplierId)!.manufacturingDays + workspace.suppliers.find((x) => x.id === d.supplierId)!.shippingDays) : workspace.settings.leadTimeDays)} disabled={!canEdit} /></td>
                  <td className={td("text-right")}><input value={d.moq} onChange={(e) => patch(s.mappingId, { moq: e.target.value })} className={`${inputSm} w-20 text-right`} inputMode="numeric" disabled={!canEdit} /></td>
                  <td className={td()}>
                    <select value={d.defaultPackProfileId} onChange={(e) => patch(s.mappingId, { defaultPackProfileId: e.target.value })} className={inputSm} disabled={!canEdit} style={{ minWidth: 150 }}>
                      <option value="">—</option>
                      {workspace.packProfiles.map((p) => <option key={p.id} value={p.id}>{p.profileName} ({p.unitsPerBox})</option>)}
                    </select>
                    {otherPacks.length > 0 ? (
                      <span className="mt-1 block text-[11px] text-slate-500">
                        Also: {otherPacks.map((p) => `${p.profileName} (${p.unitsPerBox})`).join(", ")}
                      </span>
                    ) : null}
                  </td>
                  <td className={td("text-right")}><input value={d.velocityOverride} onChange={(e) => patch(s.mappingId, { velocityOverride: e.target.value })} className={`${inputSm} w-20 text-right`} inputMode="decimal" placeholder="auto" disabled={!canEdit} /></td>
                  <td className={td("text-center")}><input type="checkbox" checked={d.isPlanned} onChange={(e) => patch(s.mappingId, { isPlanned: e.target.checked })} disabled={!canEdit} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
