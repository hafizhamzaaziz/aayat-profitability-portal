"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { balancesAfterEvents, type EventBalance, type OpeningBalance } from "@/lib/inventory/event-balance";
import type { InventoryWorkspace } from "@/lib/inventory/workspace";
import { formatUkDate } from "@/lib/utils/date";
import { deleteMovement, recordAdjustment, type AdjustmentType } from "../actions";
import { inventoryHref } from "../_components/inventory-shell";
import { Card, EmptyState, Field, Modal, Notice, SkuPicker, SortHeader, BusyOverlay, ProductCell, Kpi, btn, fmtInt, input, inputSm, td, th } from "../_components/ui";

export type LedgerEvent = {
  id: string;
  kind: "movement" | "stock_take" | "daily_sale";
  mappingId: string;
  date: string;
  createdAt: string;
  type: string;
  location: string;
  delta: number;
  fba?: number;
  warehouseUnits?: number;
  returnsUnits?: number;
  warehouse: string | null;
  reference: { label: string; href: string } | null;
  notes: string | null;
  actor: string | null;
  deletable: boolean;
};

const TYPE_LABEL: Record<string, string> = {
  po_receipt: "PO received at 3PL",
  fba_shipment_out: "Shipped to FBA",
  fba_received: "Amazon checked in",
  customer_return: "Customer return",
  b2b_outbound: "B2B / wholesale out",
  damaged: "Damaged / written off",
  adjustment: "Manual correction",
  stock_take: "Stock take",
  daily_sale_fba: "Amazon FBA daily sale",
  daily_sale_fbm: "Amazon FBM daily sale",
  daily_sale_temu: "Temu daily sale",
  daily_sale_tiktok: "TikTok daily sale",
  inbound: "Inbound (legacy)",
  outbound: "Outbound (legacy)",
  transfer: "Transfer (legacy)",
  reconciliation: "Reconciliation (legacy)",
};

const ADJUSTMENT_OPTIONS: Array<{ value: AdjustmentType; label: string; hint: string }> = [
  { value: "customer_return", label: "Customer return (adds stock)", hint: "A sellable unit came back to the 3PL." },
  { value: "b2b_outbound", label: "B2B / wholesale order (removes stock)", hint: "Units sold outside Amazon, Temu and TikTok." },
  { value: "damaged", label: "Damaged / written off (removes stock)", hint: "Units that can no longer be sold." },
  { value: "adjustment", label: "Manual correction (+ / −)", hint: "Enter a negative number to reduce stock." },
];

function eventWhy(event: LedgerEvent) {
  const note = event.notes?.trim();
  if (note) return note;
  if (event.reference) return event.reference.label;
  if (event.kind === "stock_take") return "Stock take. No reason was recorded.";
  return "No reason was recorded.";
}

function eventWhen(event: LedgerEvent) {
  const saved = new Date(event.createdAt);
  if (Number.isNaN(saved.getTime())) return { clock: formatUkDate(event.date), stockDate: null as string | null };
  const clock = saved.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const savedDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(saved);
  return { clock, stockDate: savedDay === event.date ? null : formatUkDate(event.date) };
}

function eventPlace(event: LedgerEvent) {
  if (event.kind === "stock_take") return "FBA and 3PL";
  if (event.kind === "daily_sale") {
    if (event.type === "daily_sale_fba") return "Amazon FBA";
    return event.warehouse || "3PL";
  }
  return event.location === "amazon" ? "Amazon FBA" : event.warehouse || "3PL";
}

type LedgerSort = "when" | "who" | "product" | "event" | "units" | "balance" | "why";

function formatBalance(fba: number | null, warehouse: number | null) {
  if (fba == null && warehouse == null) return null;
  return (
    <span className="text-xs tabular-nums text-slate-800">
      FBA {fba == null ? "—" : fmtInt(fba)} · 3PL {warehouse == null ? "—" : fmtInt(warehouse)}
    </span>
  );
}

export default function EventsWorkspace({
  workspace,
  accountId,
  canEdit,
  events,
  openingBalances,
  balances: balancesProp,
  initialSku,
  initialFrom,
  initialTo,
}: {
  workspace: InventoryWorkspace;
  accountId: string;
  canEdit: boolean;
  events: LedgerEvent[];
  openingBalances: Record<string, OpeningBalance>;
  /** Precomputed on the server from the full (uncapped) event set. */
  balances?: Record<string, EventBalance>;
  initialSku: string;
  initialFrom: string;
  initialTo: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [notice, setNotice] = useState<{ kind: "ok" | "error" | "info"; text: string } | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const [ledgerSku, setLedgerSku] = useState(initialSku);
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [ledgerType, setLedgerType] = useState("");
  const [ledgerSort, setLedgerSort] = useState<{ key: LedgerSort; dir: "asc" | "desc" }>({ key: "when", dir: "desc" });

  useEffect(() => {
    setLedgerSku(initialSku);
    setFrom(initialFrom);
    setTo(initialTo);
  }, [initialSku, initialFrom, initialTo]);

  const skuById = useMemo(() => new Map(workspace.skus.map((s) => [s.mappingId, s])), [workspace.skus]);

  const balanceByEvent = useMemo(() => {
    if (balancesProp) {
      const map = new Map<string, EventBalance>();
      for (const [k, v] of Object.entries(balancesProp)) map.set(k, v);
      return map;
    }
    return balancesAfterEvents(events, openingBalances);
  }, [balancesProp, events, openingBalances]);

  function applyFilters(next: { sku?: string; from?: string; to?: string }) {
    const sku = next.sku ?? ledgerSku;
    const nextFrom = next.from ?? from;
    const nextTo = next.to ?? to;
    setLedgerSku(sku);
    setFrom(nextFrom);
    setTo(nextTo);
    startTransition(() => {
      router.replace(
        inventoryHref("/inventory/events", accountId, {
          sku: sku || undefined,
          from: nextFrom || undefined,
          to: nextTo || undefined,
        })
      );
      router.refresh();
    });
  }

  const ledger = useMemo(() => {
    const dir = ledgerSort.dir === "asc" ? 1 : -1;
    const rows = events.filter((e) => (!ledgerType || e.type === ledgerType));
    rows.sort((a, b) => {
      const skuA = skuById.get(a.mappingId);
      const skuB = skuById.get(b.mappingId);
      const balA = balanceByEvent.get(`${a.kind}:${a.id}`);
      const balB = balanceByEvent.get(`${b.kind}:${b.id}`);
      const pick = (e: LedgerEvent, skuName: string, bal: { fba: number | null; warehouse: number | null } | undefined) => {
        switch (ledgerSort.key) {
          case "when":
            return e.createdAt;
          case "who":
            return (e.actor || "Not recorded").toLowerCase();
          case "product":
            return skuName.toLowerCase();
          case "event":
            return TYPE_LABEL[e.type] || e.type;
          case "units":
            return e.kind === "stock_take" ? (e.warehouseUnits ?? 0) : e.delta;
          case "balance":
            return bal?.warehouse ?? bal?.fba ?? Number.NEGATIVE_INFINITY;
          case "why":
            return eventWhy(e).toLowerCase();
        }
      };
      const av = pick(a, skuA?.productName || "", balA);
      const bv = pick(b, skuB?.productName || "", balB);
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
    return rows.slice(0, 800);
  }, [events, ledgerType, ledgerSort, skuById, balanceByEvent]);

  const summary = useMemo(() => {
    if (!ledgerSku) return null;
    let poIn = 0;
    let b2bOut = 0;
    let fbaSold = 0;
    let fbmSold = 0;
    let temuSold = 0;
    let tiktokSold = 0;
    let returns = 0;
    let stockTakes = 0;
    for (const e of events) {
      if (e.mappingId !== ledgerSku) continue;
      if (e.type === "po_receipt") poIn += Math.max(0, e.delta);
      else if (e.type === "b2b_outbound") b2bOut += Math.abs(e.delta);
      else if (e.type === "daily_sale_fba") fbaSold += Math.abs(e.delta);
      else if (e.type === "daily_sale_fbm") fbmSold += Math.abs(e.delta);
      else if (e.type === "daily_sale_temu") temuSold += Math.abs(e.delta);
      else if (e.type === "daily_sale_tiktok") tiktokSold += Math.abs(e.delta);
      else if (e.kind === "stock_take") stockTakes += 1;
      if (e.returnsUnits) returns += e.returnsUnits;
    }
    return { poIn, b2bOut, fbaSold, fbmSold, temuSold, tiktokSold, returns, stockTakes };
  }, [events, ledgerSku]);

  const selectedSku = ledgerSku ? skuById.get(ledgerSku) : null;

  function toggleLedger(key: LedgerSort) {
    setLedgerSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "when" || key === "units" || key === "balance" ? "desc" : "asc" }));
  }

  function removeMovement(id: string) {
    if (!confirm("Delete this event? Stock will be recalculated without it.")) return;
    startTransition(async () => {
      const res = await deleteMovement(accountId, id);
      if (!res.ok) setNotice({ kind: "error", text: res.error });
      router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      <BusyOverlay show={pending} label="Saving…" />
      {notice ? <Notice kind={notice.kind}>{notice.text}</Notice> : null}

      {summary && selectedSku ? (
        <div className="space-y-2">
          <p className="text-sm text-slate-600">
            Totals for <span className="font-medium text-slate-900">{selectedSku.productName}</span>
            {selectedSku.amazonSku ? <span className="text-slate-500"> · {selectedSku.amazonSku}</span> : null}
            <span className="text-slate-500"> · {formatUkDate(from)} – {formatUkDate(to)}</span>
          </p>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8">
            <Kpi label="PO received" value={fmtInt(summary.poIn)} hint="into 3PL" />
            <Kpi label="B2B out" value={fmtInt(summary.b2bOut)} hint="wholesale / B2B" />
            <Kpi label="Amazon FBA sold" value={fmtInt(summary.fbaSold)} hint="daily sales" />
            <Kpi label="Amazon FBM sold" value={fmtInt(summary.fbmSold)} hint="daily sales" />
            <Kpi label="Temu sold" value={fmtInt(summary.temuSold)} hint="daily sales" />
            <Kpi label="TikTok sold" value={fmtInt(summary.tiktokSold)} hint="daily sales" />
            <Kpi label="Returns logged" value={fmtInt(summary.returns)} hint="on daily sales rows" />
            <Kpi label="Stock takes" value={fmtInt(summary.stockTakes)} hint="counts in this range" />
          </div>
        </div>
      ) : null}

      <Card
        title="Events"
        subtitle="Who changed a stock number, when they did it, and why. Balance is FBA and 3PL remaining after that row. Pick an Amazon SKU to include its own daily sales plus linked Temu/TikTok sales that reduce its 3PL."
        actions={
          <>
            <div style={{ width: 240 }}>
              <SkuPicker
                options={workspace.skus}
                value={ledgerSku}
                onChange={(id) => applyFilters({ sku: id })}
                placeholder="All SKUs"
              />
            </div>
            <label className="flex items-center gap-1 text-xs text-slate-500">
              From
              <input
                type="date"
                value={from}
                onChange={(e) => applyFilters({ from: e.target.value })}
                className={inputSm}
                style={{ width: 140 }}
              />
            </label>
            <label className="flex items-center gap-1 text-xs text-slate-500">
              To
              <input
                type="date"
                value={to}
                onChange={(e) => applyFilters({ to: e.target.value })}
                className={inputSm}
                style={{ width: 140 }}
              />
            </label>
            <select value={ledgerType} onChange={(e) => setLedgerType(e.target.value)} className={inputSm} style={{ width: 190 }}>
              <option value="">All types</option>
              {Object.entries(TYPE_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            {canEdit ? (
              <button type="button" className={btn.small} onClick={() => setAdjusting(true)}>
                Return / adjustment
              </button>
            ) : null}
          </>
        }
      >
        {ledger.length === 0 ? (
          <EmptyState>
            {ledgerSku
              ? "No events for this SKU in this date range. Widen From / To, or check Daily sales for older days."
              : "No events in this date range. Receive a purchase order, ship to FBA, record a stock take, or pick a SKU to include daily sales."}
          </EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="bg-slate-50">
                  <SortHeader label="When" active={ledgerSort.key === "when"} dir={ledgerSort.dir} onClick={() => toggleLedger("when")} />
                  <SortHeader label="Who" active={ledgerSort.key === "who"} dir={ledgerSort.dir} onClick={() => toggleLedger("who")} />
                  <SortHeader label="Product" active={ledgerSort.key === "product"} dir={ledgerSort.dir} onClick={() => toggleLedger("product")} />
                  <SortHeader label="Change" active={ledgerSort.key === "event"} dir={ledgerSort.dir} onClick={() => toggleLedger("event")} />
                  <SortHeader label="Units" align="right" active={ledgerSort.key === "units"} dir={ledgerSort.dir} onClick={() => toggleLedger("units")} />
                  <SortHeader label="Balance" align="right" active={ledgerSort.key === "balance"} dir={ledgerSort.dir} onClick={() => toggleLedger("balance")} />
                  <SortHeader label="Why" active={ledgerSort.key === "why"} dir={ledgerSort.dir} onClick={() => toggleLedger("why")} />
                  <th className={th()}></th>
                </tr>
              </thead>
              <tbody>
                {ledger.map((e) => {
                  const sku = skuById.get(e.mappingId);
                  const when = eventWhen(e);
                  const bal = balanceByEvent.get(`${e.kind}:${e.id}`);
                  return (
                    <tr key={`${e.kind}-${e.id}`} className="border-t border-slate-100">
                      <td className={td("whitespace-nowrap")}>
                        {when.clock}
                        {when.stockDate ? <span className="block text-[11px] text-slate-400">Stock date {when.stockDate}</span> : null}
                      </td>
                      <td className={td()}>{e.actor || "Not recorded"}</td>
                      <td className={td()}>
                        <ProductCell
                          productName={sku?.productName || "Unknown SKU"}
                          amazonSku={sku?.amazonSku}
                          asin={sku?.asin}
                          temuSkuId={sku?.temuSkuId}
                          tiktokSku={sku?.tiktokSku}
                        />
                      </td>
                      <td className={td()}>
                        {TYPE_LABEL[e.type] || e.type}
                        <span className="block text-[11px] text-slate-400">{eventPlace(e)}</span>
                      </td>
                      <td className={td("text-right")}>
                        {e.kind === "stock_take" ? (
                          <span className="text-xs">
                            FBA {fmtInt(e.fba)} · 3PL {fmtInt(e.warehouseUnits)}
                          </span>
                        ) : (
                          <span className={e.delta > 0 ? "text-emerald-700" : "text-rose-700"}>
                            {e.delta > 0 ? "+" : ""}
                            {fmtInt(e.delta)}
                          </span>
                        )}
                      </td>
                      <td className={td("whitespace-nowrap text-right")}>
                        {formatBalance(bal?.fba ?? null, bal?.warehouse ?? null) || <span className="text-xs text-slate-400">—</span>}
                      </td>
                      <td className={td("text-xs text-slate-700")}>
                        {e.reference ? (
                          <>
                            {e.notes?.trim() ? <span className="block">{e.notes.trim()}</span> : null}
                            <Link
                              href={inventoryHref(e.reference.href, accountId, e.kind === "daily_sale" ? { from, to, sku: e.mappingId } : undefined)}
                              className="text-plum-700 hover:underline"
                            >
                              {e.reference.label}
                            </Link>
                          </>
                        ) : (
                          eventWhy(e)
                        )}
                      </td>
                      <td className={td("text-right")}>
                        {canEdit && e.deletable ? (
                          <button type="button" onClick={() => removeMovement(e.id)} className="text-xs text-rose-600 hover:underline" disabled={pending}>
                            delete
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {adjusting ? (
        <AdjustmentModal
          workspace={workspace}
          accountId={accountId}
          onClose={() => setAdjusting(false)}
          onDone={(t) => {
            setAdjusting(false);
            setNotice({ kind: "ok", text: t });
            router.refresh();
          }}
          onError={(t) => setNotice({ kind: "error", text: t })}
        />
      ) : null}
    </div>
  );
}

function AdjustmentModal({
  workspace,
  accountId,
  onClose,
  onDone,
  onError,
}: {
  workspace: InventoryWorkspace;
  accountId: string;
  onClose: () => void;
  onDone: (t: string) => void;
  onError: (t: string) => void;
}) {
  const [pending, startTransition] = useTransition();
  const [mappingId, setMappingId] = useState("");
  const [type, setType] = useState<AdjustmentType>("customer_return");
  const [location, setLocation] = useState<"warehouse" | "amazon">("warehouse");
  const [units, setUnits] = useState("");
  const [date, setDate] = useState(workspace.today);
  const [warehouseId, setWarehouseId] = useState(workspace.defaultWarehouseId || "");
  const [notes, setNotes] = useState("");
  const opt = ADJUSTMENT_OPTIONS.find((o) => o.value === type)!;

  function submit() {
    if (!mappingId) return onError("Pick a SKU first.");
    if (!Number(units)) return onError("Enter the number of units.");
    if (!notes.trim()) return onError("Add a reason for this change.");
    startTransition(async () => {
      const res = await recordAdjustment(accountId, {
        mappingId,
        type,
        location,
        units: Number(units),
        date,
        warehouseId: location === "warehouse" ? warehouseId || null : null,
        notes: notes || null,
      });
      if (!res.ok) onError(res.error);
      else onDone("Adjustment recorded.");
    });
  }

  return (
    <Modal title="Return / adjustment" onClose={onClose} dirty>
      <div className="grid gap-3">
        <Field label="SKU">
          <SkuPicker options={workspace.skus} value={mappingId} onChange={setMappingId} autoFocus />
        </Field>
        <Field label="What happened" hint={opt.hint}>
          <select value={type} onChange={(e) => setType(e.target.value as AdjustmentType)} className={input}>
            {ADJUSTMENT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Location">
            <select value={location} onChange={(e) => setLocation(e.target.value as "warehouse" | "amazon")} className={input}>
              <option value="warehouse">3PL warehouse</option>
              <option value="amazon">Amazon FBA</option>
            </select>
          </Field>
          {location === "warehouse" ? (
            <Field label="Warehouse">
              <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} className={input}>
                <option value="">—</option>
                {workspace.warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <div />
          )}
          <Field label="Units">
            <input
              value={units}
              onChange={(e) => setUnits(e.target.value)}
              className={input}
              inputMode="numeric"
              placeholder={type === "adjustment" ? "e.g. -3 or 12" : "e.g. 5"}
            />
          </Field>
          <Field label="Date">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={input} />
          </Field>
        </div>
        <Field label="Why">
          <input value={notes} onChange={(e) => setNotes(e.target.value)} className={input} placeholder="Why is this stock changing?" />
        </Field>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className={btn.secondary} onClick={onClose} disabled={pending}>
          Cancel
        </button>
        <button type="button" className={btn.primary} onClick={submit} disabled={pending}>
          {pending ? "Saving…" : "Record"}
        </button>
      </div>
    </Modal>
  );
}
