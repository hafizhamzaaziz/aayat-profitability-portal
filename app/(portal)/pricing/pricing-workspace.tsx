"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { calcAmazon, calcTemu, type AmazonCalc, type AmazonChannel, type TemuCalc } from "@/lib/pricing/calc";
import type { PricingAmazonRow, PricingTemuRow } from "@/lib/pricing/load";
import { bulkSavePricing, createManualPricingRow, deleteManualPricingRow, savePricingInputs, type PricingSaveInput, type PricingSheet } from "./actions";

const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = new Intl.NumberFormat("en-GB", { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 });

const DEFAULT_STORAGE = "0.50";
const DEFAULT_TEMU_SHIP = "1.67";
const DEFAULT_FULFILMENT = "0.50";

function fmtMoney(value: number) {
  return money.format(value);
}
function fmtPct(value: number | null) {
  return value == null ? "—" : pct.format(value);
}
function parseNum(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}
function rowKey(row: { mappingId: string | null; inputId: string | null }) {
  return row.inputId || row.mappingId || "";
}

const inputCls = "w-[5.5rem] rounded border border-slate-300 px-1.5 py-1 text-right text-xs tabular-nums disabled:bg-slate-50 disabled:text-slate-400";
const thBtn = "sticky top-0 z-10 whitespace-nowrap bg-slate-50 px-2 py-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500 hover:text-slate-800";
const td = "whitespace-nowrap border-t border-slate-100 px-2 py-1.5 text-xs tabular-nums text-slate-800";

type Tab = "amazon" | "temu";
type AmazonDraft = { selling: string; fbaFee: string; storage: string; ppc: string; misc: string; deal: string; landing: string; mode: AmazonChannel };
type TemuDraft = { base: string; shipping: string; shipCost: string; fulfilment: string; ads: string; deal: string; landing: string };
function amazonDraft(row: PricingAmazonRow): AmazonDraft {
  return {
    selling: row.inputs.sellingPrice == null && row.listingPrice == null ? "" : String(row.inputs.sellingPrice ?? row.listingPrice ?? ""),
    fbaFee: row.inputs.fbaFee == null ? "" : String(row.inputs.fbaFee),
    storage: row.inputs.storageShip == null ? DEFAULT_STORAGE : String(row.inputs.storageShip),
    ppc: row.inputs.ppcPct == null ? "" : String(row.inputs.ppcPct),
    misc: row.inputs.miscCost == null ? "" : String(row.inputs.miscCost),
    deal: row.inputs.dealPct == null ? "" : String(row.inputs.dealPct),
    landing: row.landing == null ? "" : String(row.landing),
    mode: row.inputs.channelMode || (row.channel === "fbm" ? "fbm" : "fba"),
  };
}
function temuDraft(row: PricingTemuRow): TemuDraft {
  return {
    base: row.inputs.temuBasePrice == null ? "" : String(row.inputs.temuBasePrice),
    shipping: row.inputs.temuShipping == null ? DEFAULT_TEMU_SHIP : String(row.inputs.temuShipping),
    shipCost: row.inputs.temuShipCost == null ? "" : String(row.inputs.temuShipCost),
    fulfilment: row.inputs.temuFulfilment == null ? DEFAULT_FULFILMENT : String(row.inputs.temuFulfilment),
    ads: row.inputs.temuAdsPct == null ? "" : String(row.inputs.temuAdsPct),
    deal: row.inputs.temuDealPct == null ? "" : String(row.inputs.temuDealPct),
    landing: row.landing == null ? "" : String(row.landing),
  };
}
function amazonCalc(row: PricingAmazonRow, draft: AmazonDraft, channel: AmazonChannel): AmazonCalc {
  return calcAmazon({
    selling: parseNum(draft.selling) ?? 0,
    fbaFee: parseNum(draft.fbaFee) ?? 0,
    storageShip: parseNum(draft.storage) ?? 0.5,
    miscOverride: parseNum(draft.misc),
    ppcPct: parseNum(draft.ppc) ?? 0,
    dealPct: parseNum(draft.deal) ?? 0,
    landing: row.manual ? parseNum(draft.landing) ?? 0 : row.landing ?? 0,
    channel,
  });
}
function temuCalc(row: PricingTemuRow, draft: TemuDraft): TemuCalc {
  return calcTemu({
    basePrice: parseNum(draft.base) ?? 0,
    customerShipping: parseNum(draft.shipping) ?? 1.67,
    shipCost: parseNum(draft.shipCost) ?? 0,
    fulfilment: parseNum(draft.fulfilment) ?? 0.5,
    landing: row.manual ? parseNum(draft.landing) ?? 0 : row.landing ?? 0,
    adsPct: parseNum(draft.ads) ?? 0,
    dealPct: parseNum(draft.deal) ?? 0,
  });
}

export default function PricingWorkspace({
  accountId,
  canEdit,
  amazon,
  temu,
}: {
  accountId: string;
  canEdit: boolean;
  amazon: PricingAmazonRow[];
  temu: PricingTemuRow[];
}) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("amazon");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [amazonDrafts, setAmazonDrafts] = useState<Record<string, AmazonDraft>>({});
  const [temuDrafts, setTemuDrafts] = useState<Record<string, TemuDraft>>({});

  const q = query.trim().toLowerCase();
  const amazonRows = amazon.filter((r) => !q || `${r.productName} ${r.sku} ${r.asin || ""}`.toLowerCase().includes(q));
  const temuRows = temu.filter((r) => !q || `${r.productName} ${r.sku} ${r.goodsId || ""} ${r.linkedAmazonSku || ""}`.toLowerCase().includes(q));

  function getAmazon(row: PricingAmazonRow) {
    return amazonDrafts[rowKey(row)] || amazonDraft(row);
  }
  function getTemu(row: PricingTemuRow) {
    return temuDrafts[rowKey(row)] || temuDraft(row);
  }
  function save(input: PricingSaveInput) {
    startTransition(async () => {
      const res = await savePricingInputs(accountId, input);
      setNotice(res.ok ? null : res.error);
    });
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => setTab("amazon")} className={tabBtn(tab === "amazon")}>Amazon ({amazon.length})</button>
        <button type="button" onClick={() => setTab("temu")} className={tabBtn(tab === "temu")}>Temu ({temu.length})</button>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search product or SKU" className="ml-auto w-64 rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
      </div>
      {tab === "amazon" ? <p className="text-xs text-slate-500"><span className="mr-2 rounded bg-amber-200 px-1.5 py-0.5 font-semibold text-amber-950">FBA</span><span className="mr-2 rounded bg-sky-200 px-1.5 py-0.5 font-semibold text-sky-950">FBM</span>Margin, ROI and net are green when positive and red when negative. FBA fee stays manual while the Amazon app is under review.</p> : null}
      {tab === "temu" ? <p className="text-xs text-slate-500">Enter the base price. Platform price is (base × 1.2 + £2) / 0.85. Customer shipping defaults to £1.67 and fulfilment to £0.50. Ads % is of estimated revenue, with 20% VAT, the same way Amazon PPC works.</p> : null}
      {notice ? <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{notice}</p> : null}
      {canEdit ? (
        <AddRow
          pending={pending}
          sheet={tab === "amazon" ? "amazon_fba" : "temu"}
          onAdd={(input) => {
            startTransition(async () => {
              const res = await createManualPricingRow(accountId, input);
              if (!res.ok) setNotice(res.error);
              else {
                setNotice(null);
                router.refresh();
              }
            });
          }}
        />
      ) : null}
      {tab === "temu" ? (
        <TemuTable
          rows={temuRows}
          canEdit={canEdit}
          pending={pending}
          draftOf={getTemu}
          onDraft={(row, draft) => setTemuDrafts((cur) => ({ ...cur, [rowKey(row)]: draft }))}
          onSave={save}
          onDelete={(id) => {
            startTransition(async () => {
              const res = await deleteManualPricingRow(accountId, id);
              if (!res.ok) setNotice(res.error);
              else router.refresh();
            });
          }}
          onBulk={(inputs) => {
            startTransition(async () => {
              const res = await bulkSavePricing(accountId, inputs);
              setNotice(res.ok ? null : res.error);
            });
          }}
        />
      ) : (
        <AmazonTable
          rows={amazonRows}
          canEdit={canEdit}
          pending={pending}
          draftOf={getAmazon}
          onDraft={(row, draft) => setAmazonDrafts((cur) => ({ ...cur, [rowKey(row)]: draft }))}
          onSave={save}
          onDelete={(id) => {
            startTransition(async () => {
              const res = await deleteManualPricingRow(accountId, id);
              if (!res.ok) setNotice(res.error);
              else router.refresh();
            });
          }}
          onBulk={(inputs) => {
            startTransition(async () => {
              const res = await bulkSavePricing(accountId, inputs);
              setNotice(res.ok ? null : res.error);
            });
          }}
        />
      )}
    </div>
  );
}

function tabBtn(active: boolean) {
  return `rounded-lg px-3 py-1.5 text-sm font-medium ${active ? "bg-slate-900 text-white" : "bg-white text-slate-700 ring-1 ring-slate-200"}`;
}

function AddRow({ sheet, pending, onAdd }: { sheet: PricingSheet; pending: boolean; onAdd: (input: ManualRowInput) => void }) {
  const amazon = sheet !== "temu";
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [channel, setChannel] = useState<"fba" | "fbm">("fba");
  const [selling, setSelling] = useState("");
  const [fbaFee, setFbaFee] = useState("");
  const [storage, setStorage] = useState(DEFAULT_STORAGE);
  const [ppc, setPpc] = useState("");
  const [misc, setMisc] = useState("");
  const [deal, setDeal] = useState("");
  const [landing, setLanding] = useState("");
  const [base, setBase] = useState("");
  const [custShip, setCustShip] = useState(DEFAULT_TEMU_SHIP);
  const [shipCost, setShipCost] = useState("");
  const [fulfilment, setFulfilment] = useState(DEFAULT_FULFILMENT);
  const [ads, setAds] = useState("");
  const field = "mt-1 block w-24 rounded border border-slate-300 px-2 py-1 text-right text-sm text-slate-900";
  return (
    <form
      className="flex flex-wrap items-end gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim()) return;
        onAdd({
          sheet: amazon ? (channel === "fbm" ? "amazon_fbm" : "amazon_fba") : "temu",
          productName: name.trim(),
          sku: sku.trim(),
          landing: parseNum(landing),
          sellingPrice: parseNum(selling),
          fbaFee: parseNum(fbaFee),
          storageShip: parseNum(storage),
          ppcPct: parseNum(ppc),
          miscCost: parseNum(misc),
          dealPct: parseNum(deal),
          temuBasePrice: parseNum(base),
          temuShipping: parseNum(custShip),
          temuShipCost: parseNum(shipCost),
          temuFulfilment: parseNum(fulfilment),
          temuAdsPct: parseNum(ads),
          temuDealPct: parseNum(deal),
        });
        setName("");
        setSku("");
        setSelling("");
        setFbaFee("");
        setPpc("");
        setMisc("");
        setDeal("");
        setLanding("");
        setBase("");
        setShipCost("");
        setAds("");
      }}
    >
      <label className="text-xs text-slate-500">Name<input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 block w-44 rounded border border-slate-300 px-2 py-1 text-sm text-slate-900" /></label>
      <label className="text-xs text-slate-500">SKU<input value={sku} onChange={(e) => setSku(e.target.value)} className="mt-1 block w-28 rounded border border-slate-300 px-2 py-1 text-sm text-slate-900" /></label>
      {amazon ? <label className="text-xs text-slate-500">Channel<select value={channel} onChange={(e) => setChannel(e.target.value as "fba" | "fbm")} className="mt-1 block rounded border border-slate-300 px-2 py-1 text-sm"><option value="fba">FBA</option><option value="fbm">FBM</option></select></label> : null}
      {amazon ? <label className="text-xs text-slate-500">Selling<input value={selling} onChange={(e) => setSelling(e.target.value)} inputMode="decimal" className={field} /></label> : <label className="text-xs text-slate-500">Base<input value={base} onChange={(e) => setBase(e.target.value)} inputMode="decimal" className={field} /></label>}
      {amazon && channel === "fba" ? <label className="text-xs text-slate-500">FBA fee<input value={fbaFee} onChange={(e) => setFbaFee(e.target.value)} inputMode="decimal" className={field} /></label> : null}
      {amazon ? <label className="text-xs text-slate-500">Store+ship<input value={storage} onChange={(e) => setStorage(e.target.value)} inputMode="decimal" className={field} /></label> : <label className="text-xs text-slate-500">Cust. ship<input value={custShip} onChange={(e) => setCustShip(e.target.value)} inputMode="decimal" className={field} /></label>}
      {amazon ? <label className="text-xs text-slate-500">PPC %<input value={ppc} onChange={(e) => setPpc(e.target.value)} inputMode="decimal" className={field} /></label> : <label className="text-xs text-slate-500">Ship cost<input value={shipCost} onChange={(e) => setShipCost(e.target.value)} inputMode="decimal" className={field} /></label>}
      {amazon ? <label className="text-xs text-slate-500">Misc £<input value={misc} onChange={(e) => setMisc(e.target.value)} placeholder="2%" inputMode="decimal" className={field} /></label> : <label className="text-xs text-slate-500">Fulfilment<input value={fulfilment} onChange={(e) => setFulfilment(e.target.value)} inputMode="decimal" className={field} /></label>}
      {amazon ? null : <label className="text-xs text-slate-500">Ads %<input value={ads} onChange={(e) => setAds(e.target.value)} inputMode="decimal" className={field} /></label>}
      <label className="text-xs text-slate-500">Landing<input value={landing} onChange={(e) => setLanding(e.target.value)} inputMode="decimal" className={field} /></label>
      <label className="text-xs text-slate-500">Deal %<input value={deal} onChange={(e) => setDeal(e.target.value)} inputMode="decimal" className={field} /></label>
      <button type="submit" disabled={pending || !name.trim()} className="rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">Add row</button>
    </form>
  );
}

type ManualRowInput = {
  sheet: PricingSheet;
  productName: string;
  sku: string;
  landing: number | null;
  sellingPrice: number | null;
  fbaFee: number | null;
  storageShip: number | null;
  ppcPct: number | null;
  miscCost: number | null;
  dealPct: number | null;
  temuBasePrice: number | null;
  temuShipping: number | null;
  temuShipCost: number | null;
  temuFulfilment: number | null;
  temuAdsPct: number | null;
  temuDealPct: number | null;
};

function BulkBar({
  count,
  fields,
  pending,
  onApply,
}: {
  count: number;
  fields: Array<{ id: string; label: string }>;
  pending: boolean;
  onApply: (field: string, value: string) => void;
}) {
  const [field, setField] = useState(fields[0]?.id || "");
  const [value, setValue] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-slate-600">{count} selected</span>
      <select value={field} onChange={(e) => setField(e.target.value)} className="rounded border border-slate-300 px-2 py-1">
        {fields.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
      </select>
      <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="Value" inputMode="decimal" className="w-24 rounded border border-slate-300 px-2 py-1 text-right" />
      <button type="button" disabled={pending || count === 0 || !value.trim()} onClick={() => onApply(field, value)} className="rounded-lg bg-slate-900 px-3 py-1 text-white disabled:opacity-50">Apply to selected</button>
    </div>
  );
}

type AmazonSort = "product" | "channel" | "selling" | "afterVat" | "sellVat" | "referral" | "refVat" | "fbaFee" | "fbaVat" | "dsf" | "dsfVat" | "landing" | "buyVat" | "ppcPct" | "ppc" | "ppcVat" | "storage" | "misc" | "actualVat" | "margin" | "roi" | "net" | "deal" | "dealMargin" | "dealNet";

function AmazonTable({
  rows,
  canEdit,
  pending,
  draftOf,
  onDraft,
  onSave,
  onDelete,
  onBulk,
}: {
  rows: PricingAmazonRow[];
  canEdit: boolean;
  pending: boolean;
  draftOf: (row: PricingAmazonRow) => AmazonDraft;
  onDraft: (row: PricingAmazonRow, draft: AmazonDraft) => void;
  onSave: (input: PricingSaveInput) => void;
  onDelete: (id: string) => void;
  onBulk: (inputs: PricingSaveInput[]) => void;
}) {
  const [sort, setSort] = useState<{ key: AmazonSort; dir: "asc" | "desc" }>({ key: "product", dir: "asc" });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const sorted = useMemo(() => {
    const list = [...rows];
    const dir = sort.dir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      const av = amazonSortValue(a, draftOf(a), sort.key);
      const bv = amazonSortValue(b, draftOf(b), sort.key);
      if (typeof av === "string" || typeof bv === "string") return String(av).localeCompare(String(bv)) * dir;
      return ((av as number) - (bv as number)) * dir;
    });
    return list;
  }, [rows, sort, draftOf]);

  function toggleSort(key: AmazonSort) {
    setSort((cur) => ({ key, dir: cur.key === key && cur.dir === "asc" ? "desc" : "asc" }));
  }
  function persist(row: PricingAmazonRow, draft: AmazonDraft) {
    if (!canEdit) return;
    onSave({
      mappingId: row.mappingId,
      inputId: row.inputId,
      sellingPrice: parseNum(draft.selling),
      fbaFee: parseNum(draft.fbaFee),
      storageShip: parseNum(draft.storage),
      miscCost: parseNum(draft.misc),
      ppcPct: parseNum(draft.ppc),
      dealPct: parseNum(draft.deal),
      ...(row.manual ? { landingCost: parseNum(draft.landing) } : {}),
    });
  }
  const cols = amazonColumns();
  const fields = [
    { id: "selling", label: "Selling price" },
    { id: "fbaFee", label: "FBA fee" },
    { id: "storage", label: "Storage + ship" },
    { id: "ppc", label: "PPC %" },
    { id: "misc", label: "Misc £" },
    { id: "deal", label: "Deal %" },
    { id: "landing", label: "Landing (manual rows)" },
  ];

  return (
    <div className="space-y-2">
      {canEdit ? (
        <BulkBar
          count={selected.size}
          fields={fields}
          pending={pending}
          onApply={(field, value) => {
            const inputs: PricingSaveInput[] = [];
            for (const row of rows) {
              if (!selected.has(rowKey(row))) continue;
              if (field === "landing" && !row.manual) continue;
              const next = { ...draftOf(row), [field]: value };
              onDraft(row, next);
              inputs.push(saveShape(row, next));
            }
            if (inputs.length) onBulk(inputs);
          }}
        />
      ) : null}
      <div className="overflow-auto rounded-2xl border border-slate-200 bg-white" style={{ maxHeight: "68vh" }}>
        <table className="min-w-full border-separate border-spacing-0">
          <thead>
            <tr>
              <th className={`${thBtn} left-0 z-20`}>
                <input type="checkbox" checked={sorted.length > 0 && selected.size === sorted.length} onChange={(e) => setSelected(e.target.checked ? new Set(sorted.map(rowKey)) : new Set())} />
              </th>
              {cols.map((c) => (
                <th key={c.key} className={`${thBtn} ${c.key === "product" ? "left-8 z-20 text-left" : "text-right"}`}>
                  <button type="button" onClick={() => toggleSort(c.key)}>{c.label}{sort.key === c.key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}</button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.length === 0 ? (
              <tr><td className={td} colSpan={cols.length + 1}>No rows on this sheet.</td></tr>
            ) : sorted.map((row) => {
              const draft = draftOf(row);
              const calc = amazonCalc(row, draft, draft.mode);
              const channelBg = draft.mode === "fbm" ? "bg-sky-50" : "bg-amber-50";
              const key = rowKey(row);
              return (
                <tr key={key}>
                  <td className={`${td} sticky left-0 z-[1] ${channelBg}`}>
                    <input type="checkbox" checked={selected.has(key)} onChange={(e) => setSelected((cur) => { const next = new Set(cur); if (e.target.checked) next.add(key); else next.delete(key); return next; })} />
                  </td>
                  <td className={`${td} sticky left-8 z-[1] ${channelBg}`}>
                    <div className="flex items-start gap-2">
                      <div>
                        <div className="max-w-[14rem] truncate font-medium" title={row.productName}>{row.productName}{row.manual ? <span className="ml-1 text-[10px] font-normal text-slate-400">manual</span> : null}</div>
                        <div className="text-[11px] text-slate-500">{row.sku}{row.asin ? ` · ${row.asin}` : ""}</div>
                      </div>
                      {row.manual && row.inputId && canEdit ? <button type="button" className="text-[11px] text-red-600" onClick={() => onDelete(row.inputId!)}>Remove</button> : null}
                    </div>
                  </td>
                  <td className={`${td} ${channelBg}`}>
                    {row.channel === "both" ? (
                      <select value={draft.mode} disabled={!canEdit || pending} className="rounded bg-violet-100 px-1 py-1 text-[11px] font-semibold text-violet-950" onChange={(e) => onDraft(row, { ...draft, mode: e.target.value as AmazonChannel })}>
                        <option value="fba">FBA</option>
                        <option value="fbm">FBM</option>
                      </select>
                    ) : (
                      <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${draft.mode === "fbm" ? "bg-sky-200 text-sky-950" : "bg-amber-200 text-amber-950"}`}>{draft.mode.toUpperCase()}</span>
                    )}
                  </td>
                  <Num value={draft.selling} disabled={!canEdit || pending} onChange={(selling) => onDraft(row, { ...draft, selling })} onBlur={(selling) => { const next = { ...draft, selling }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.base.afterVat} />
                  <Money v={calc.base.sellingVat} />
                  <Money v={calc.base.referral} />
                  <Money v={calc.base.referralVat} />
                  <Num value={draft.fbaFee} disabled={!canEdit || pending || draft.mode === "fbm"} onChange={(fbaFee) => onDraft(row, { ...draft, fbaFee })} onBlur={(fbaFee) => { const next = { ...draft, fbaFee }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.base.fbaVat} />
                  <Money v={calc.base.dsf} />
                  <Money v={calc.base.dsfVat} />
                  {row.manual ? <Num value={draft.landing} disabled={!canEdit || pending} onChange={(landing) => onDraft(row, { ...draft, landing })} onBlur={(landing) => { const next = { ...draft, landing }; onDraft(row, next); persist(row, next); }} /> : <td className={`${td} text-right`}>{row.landing == null ? "—" : fmtMoney(row.landing)}</td>}
                  <Money v={calc.base.buyingVat} />
                  <Num value={draft.ppc} disabled={!canEdit || pending} onChange={(ppc) => onDraft(row, { ...draft, ppc })} onBlur={(ppc) => { const next = { ...draft, ppc }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.base.ppc} />
                  <Money v={calc.base.ppcVat} />
                  <Num value={draft.storage} disabled={!canEdit || pending} onChange={(storage) => onDraft(row, { ...draft, storage })} onBlur={(storage) => { const next = { ...draft, storage }; onDraft(row, next); persist(row, next); }} />
                  <Num value={draft.misc} placeholder={calc.base.misc.toFixed(2)} disabled={!canEdit || pending} onChange={(misc) => onDraft(row, { ...draft, misc })} onBlur={(misc) => { const next = { ...draft, misc }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.base.actualVat} signed />
                  <Money v={calc.base.margin} signed />
                  <Pct v={calc.base.roi} />
                  <Pct v={calc.base.net} />
                  <Num value={draft.deal} disabled={!canEdit || pending} onChange={(deal) => onDraft(row, { ...draft, deal })} onBlur={(deal) => { const next = { ...draft, deal }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.deal.margin} signed />
                  <Pct v={calc.deal.net} />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function amazonColumns(): Array<{ key: AmazonSort; label: string }> {
  const cols: Array<{ key: AmazonSort; label: string }> = [
    { key: "product", label: "Product" },
    { key: "channel", label: "Channel" },
    { key: "selling", label: "Selling" },
    { key: "afterVat", label: "After VAT" },
    { key: "sellVat", label: "Sell VAT" },
    { key: "referral", label: "Referral" },
    { key: "refVat", label: "Ref VAT" },
    { key: "fbaFee", label: "FBA fee" },
    { key: "fbaVat", label: "FBA VAT" },
  ];
  cols.push(
    { key: "dsf", label: "DSF" },
    { key: "dsfVat", label: "DSF VAT" },
    { key: "landing", label: "Landing ex VAT" },
    { key: "buyVat", label: "Buy VAT" },
    { key: "ppcPct", label: "PPC %" },
    { key: "ppc", label: "PPC" },
    { key: "ppcVat", label: "PPC VAT" },
    { key: "storage", label: "Store+ship" },
    { key: "misc", label: "Misc 2%" },
    { key: "actualVat", label: "Actual VAT" },
    { key: "margin", label: "Margin" },
    { key: "roi", label: "ROI" },
    { key: "net", label: "Net" },
    { key: "deal", label: "Deal %" },
    { key: "dealMargin", label: "Deal margin" },
    { key: "dealNet", label: "Deal net" },
  );
  return cols;
}

function amazonSortValue(row: PricingAmazonRow, draft: AmazonDraft, key: AmazonSort): string | number {
  const c = amazonCalc(row, draft, draft.mode);
  const landing = row.manual ? parseNum(draft.landing) ?? 0 : row.landing ?? 0;
  switch (key) {
    case "product": return row.productName;
    case "channel": return draft.mode;
    case "selling": return parseNum(draft.selling) ?? 0;
    case "afterVat": return c.base.afterVat;
    case "sellVat": return c.base.sellingVat;
    case "referral": return c.base.referral;
    case "refVat": return c.base.referralVat;
    case "fbaFee": return c.base.fbaFee;
    case "fbaVat": return c.base.fbaVat;
    case "dsf": return c.base.dsf;
    case "dsfVat": return c.base.dsfVat;
    case "landing": return landing;
    case "buyVat": return c.base.buyingVat;
    case "ppcPct": return parseNum(draft.ppc) ?? 0;
    case "ppc": return c.base.ppc;
    case "ppcVat": return c.base.ppcVat;
    case "storage": return c.base.storageShip;
    case "misc": return c.base.misc;
    case "actualVat": return c.base.actualVat;
    case "margin": return c.base.margin;
    case "roi": return c.base.roi ?? -Infinity;
    case "net": return c.base.net ?? -Infinity;
    case "deal": return parseNum(draft.deal) ?? 0;
    case "dealMargin": return c.deal.margin;
    case "dealNet": return c.deal.net ?? -Infinity;
    default: return 0;
  }
}

function saveShape(row: PricingAmazonRow, draft: AmazonDraft): PricingSaveInput {
  return {
    mappingId: row.mappingId,
    inputId: row.inputId,
    sellingPrice: parseNum(draft.selling),
    fbaFee: parseNum(draft.fbaFee),
    storageShip: parseNum(draft.storage),
    miscCost: parseNum(draft.misc),
    ppcPct: parseNum(draft.ppc),
    dealPct: parseNum(draft.deal),
    ...(row.manual ? { landingCost: parseNum(draft.landing) } : {}),
  };
}

type TemuSort = "product" | "platform" | "base" | "shipping" | "est" | "exVat" | "sellVat" | "landing" | "buyVat" | "ship" | "shipVat" | "fulfil" | "adsPct" | "ads" | "adsVat" | "actualVat" | "margin" | "roi" | "net" | "roas" | "deal" | "dealMargin" | "dealNet";

function TemuTable({
  rows,
  canEdit,
  pending,
  draftOf,
  onDraft,
  onSave,
  onDelete,
  onBulk,
}: {
  rows: PricingTemuRow[];
  canEdit: boolean;
  pending: boolean;
  draftOf: (row: PricingTemuRow) => TemuDraft;
  onDraft: (row: PricingTemuRow, draft: TemuDraft) => void;
  onSave: (input: PricingSaveInput) => void;
  onDelete: (id: string) => void;
  onBulk: (inputs: PricingSaveInput[]) => void;
}) {
  const [sort, setSort] = useState<{ key: TemuSort; dir: "asc" | "desc" }>({ key: "product", dir: "asc" });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const sorted = useMemo(() => {
    const list = [...rows];
    const dir = sort.dir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      const av = temuSortValue(a, draftOf(a), sort.key);
      const bv = temuSortValue(b, draftOf(b), sort.key);
      if (typeof av === "string" || typeof bv === "string") return String(av).localeCompare(String(bv)) * dir;
      return ((av as number) - (bv as number)) * dir;
    });
    return list;
  }, [rows, sort, draftOf]);
  const headers: Array<{ key: TemuSort; label: string }> = [
    { key: "product", label: "Product" },
    { key: "base", label: "Base" },
    { key: "platform", label: "Platform" },
    { key: "shipping", label: "Cust. ship" },
    { key: "est", label: "Est rev" },
    { key: "exVat", label: "Ex VAT" },
    { key: "sellVat", label: "Sell VAT" },
    { key: "landing", label: "Landing ex VAT" },
    { key: "buyVat", label: "Buy VAT" },
    { key: "ship", label: "Ship cost" },
    { key: "shipVat", label: "Ship VAT" },
    { key: "fulfil", label: "Fulfilment" },
    { key: "adsPct", label: "Ads %" },
    { key: "ads", label: "Ads" },
    { key: "adsVat", label: "Ads VAT" },
    { key: "actualVat", label: "Actual VAT" },
    { key: "margin", label: "Margin" },
    { key: "roi", label: "ROI" },
    { key: "net", label: "Net" },
    { key: "roas", label: "ROAS" },
    { key: "deal", label: "Deal %" },
    { key: "dealMargin", label: "Deal margin" },
    { key: "dealNet", label: "Deal net" },
  ];
  function persist(row: PricingTemuRow, draft: TemuDraft) {
    if (!canEdit) return;
    onSave({
      mappingId: row.mappingId,
      inputId: row.inputId,
      temuBasePrice: parseNum(draft.base),
      temuShipping: parseNum(draft.shipping),
      temuShipCost: parseNum(draft.shipCost),
      temuFulfilment: parseNum(draft.fulfilment),
      temuAdsPct: parseNum(draft.ads),
      temuDealPct: parseNum(draft.deal),
      ...(row.manual ? { landingCost: parseNum(draft.landing) } : {}),
    });
  }
  return (
    <div className="space-y-2">
      {canEdit ? (
        <BulkBar
          count={selected.size}
          pending={pending}
          fields={[
            { id: "base", label: "Base price" },
            { id: "shipping", label: "Cust. ship" },
            { id: "shipCost", label: "Ship cost" },
            { id: "fulfilment", label: "Fulfilment" },
            { id: "ads", label: "Ads %" },
            { id: "deal", label: "Deal %" },
            { id: "landing", label: "Landing (manual rows)" },
          ]}
          onApply={(field, value) => {
            const inputs: PricingSaveInput[] = [];
            for (const row of rows) {
              if (!selected.has(rowKey(row))) continue;
              if (field === "landing" && !row.manual) continue;
              const next = { ...draftOf(row), [field]: value } as TemuDraft;
              onDraft(row, next);
              inputs.push({
                mappingId: row.mappingId,
                inputId: row.inputId,
                temuBasePrice: parseNum(next.base),
                temuShipping: parseNum(next.shipping),
                temuShipCost: parseNum(next.shipCost),
                temuFulfilment: parseNum(next.fulfilment),
                temuAdsPct: parseNum(next.ads),
                temuDealPct: parseNum(next.deal),
                ...(row.manual ? { landingCost: parseNum(next.landing) } : {}),
              });
            }
            if (inputs.length) onBulk(inputs);
          }}
        />
      ) : null}
      <div className="overflow-auto rounded-2xl border border-slate-200 bg-white" style={{ maxHeight: "68vh" }}>
        <table className="min-w-full border-separate border-spacing-0">
          <thead>
            <tr>
              <th className={`${thBtn} left-0 z-20`}>
                <input type="checkbox" checked={sorted.length > 0 && selected.size === sorted.length} onChange={(e) => setSelected(e.target.checked ? new Set(sorted.map(rowKey)) : new Set())} />
              </th>
              {headers.map((h) => (
                <th key={h.key} className={`${thBtn} ${h.key === "product" ? "left-8 z-20 text-left" : "text-right"}`}>
                  <button type="button" onClick={() => setSort((cur) => ({ key: h.key, dir: cur.key === h.key && cur.dir === "asc" ? "desc" : "asc" }))}>{h.label}{sort.key === h.key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}</button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.length === 0 ? <tr><td className={td} colSpan={24}>No Temu rows.</td></tr> : sorted.map((row) => {
              const draft = draftOf(row);
              const calc = temuCalc(row, draft);
              const key = rowKey(row);
              return (
                <tr key={key}>
                  <td className={`${td} sticky left-0 z-[1] bg-white`}>
                    <input type="checkbox" checked={selected.has(key)} onChange={(e) => setSelected((cur) => { const next = new Set(cur); if (e.target.checked) next.add(key); else next.delete(key); return next; })} />
                  </td>
                  <td className={`${td} sticky left-8 z-[1] bg-white`}>
                    <div className="flex items-start gap-2">
                      <div>
                        <div className="max-w-[14rem] truncate font-medium">{row.productName}{row.manual ? <span className="ml-1 text-[10px] font-normal text-slate-400">manual</span> : null}</div>
                        <div className="text-[11px] text-slate-500">{row.sku}{row.linkedAmazonSku ? ` · ${row.linkedAmazonSku}` : ""}</div>
                      </div>
                      {row.manual && row.inputId && canEdit ? <button type="button" className="text-[11px] text-red-600" onClick={() => onDelete(row.inputId!)}>Remove</button> : null}
                    </div>
                  </td>
                  <Num value={draft.base} disabled={!canEdit || pending} onChange={(base) => onDraft(row, { ...draft, base })} onBlur={(base) => { const next = { ...draft, base }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.platformPrice} />
                  <Num value={draft.shipping} disabled={!canEdit || pending} onChange={(shipping) => onDraft(row, { ...draft, shipping })} onBlur={(shipping) => { const next = { ...draft, shipping }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.base.estRev} />
                  <Money v={calc.base.exclVat} />
                  <Money v={calc.base.sellingVat} />
                  {row.manual ? <Num value={draft.landing} disabled={!canEdit || pending} onChange={(landing) => onDraft(row, { ...draft, landing })} onBlur={(landing) => { const next = { ...draft, landing }; onDraft(row, next); persist(row, next); }} /> : <td className={`${td} text-right`}>{row.landing == null ? "—" : fmtMoney(row.landing)}</td>}
                  <Money v={calc.base.buyingVat} />
                  <Num value={draft.shipCost} disabled={!canEdit || pending} onChange={(shipCost) => onDraft(row, { ...draft, shipCost })} onBlur={(shipCost) => { const next = { ...draft, shipCost }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.base.shipVat} />
                  <Num value={draft.fulfilment} disabled={!canEdit || pending} onChange={(fulfilment) => onDraft(row, { ...draft, fulfilment })} onBlur={(fulfilment) => { const next = { ...draft, fulfilment }; onDraft(row, next); persist(row, next); }} />
                  <Num value={draft.ads} disabled={!canEdit || pending} onChange={(ads) => onDraft(row, { ...draft, ads })} onBlur={(ads) => { const next = { ...draft, ads }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.base.ads} />
                  <Money v={calc.base.adsVat} />
                  <Money v={calc.base.actualVat} signed />
                  <Money v={calc.base.margin} signed />
                  <Pct v={calc.base.roi} />
                  <Pct v={calc.base.net} />
                  <td className={`${td} text-right`} style={profitStyle(calc.base.targetRoas)}>{calc.base.targetRoas == null ? "—" : calc.base.targetRoas.toFixed(2)}</td>
                  <Num value={draft.deal} disabled={!canEdit || pending} onChange={(deal) => onDraft(row, { ...draft, deal })} onBlur={(deal) => { const next = { ...draft, deal }; onDraft(row, next); persist(row, next); }} />
                  <Money v={calc.deal.margin} signed />
                  <Pct v={calc.deal.net} />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function temuSortValue(row: PricingTemuRow, draft: TemuDraft, key: TemuSort): string | number {
  const c = temuCalc(row, draft);
  const landing = row.manual ? parseNum(draft.landing) ?? 0 : row.landing ?? 0;
  switch (key) {
    case "product": return row.productName;
    case "base": return parseNum(draft.base) ?? 0;
    case "platform": return c.platformPrice;
    case "shipping": return c.base.customerShipping;
    case "est": return c.base.estRev;
    case "exVat": return c.base.exclVat;
    case "sellVat": return c.base.sellingVat;
    case "landing": return landing;
    case "buyVat": return c.base.buyingVat;
    case "ship": return c.base.shipCost;
    case "shipVat": return c.base.shipVat;
    case "fulfil": return c.base.fulfilment;
    case "adsPct": return parseNum(draft.ads) ?? 0;
    case "ads": return c.base.ads;
    case "adsVat": return c.base.adsVat;
    case "actualVat": return c.base.actualVat;
    case "margin": return c.base.margin;
    case "roi": return c.base.roi ?? -Infinity;
    case "net": return c.base.net ?? -Infinity;
    case "roas": return c.base.targetRoas ?? -Infinity;
    case "deal": return parseNum(draft.deal) ?? 0;
    case "dealMargin": return c.deal.margin;
    case "dealNet": return c.deal.net ?? -Infinity;
    default: return 0;
  }
}

function Num({ value, onChange, onBlur, disabled, placeholder }: { value: string; onChange: (v: string) => void; onBlur: (v: string) => void; disabled?: boolean; placeholder?: string }) {
  return (
    <td className={`${td} text-right`}>
      <input value={value} placeholder={placeholder} disabled={disabled} inputMode="decimal" className={inputCls} onChange={(e) => onChange(e.target.value)} onBlur={(e) => onBlur(e.currentTarget.value)} />
    </td>
  );
}
function profitStyle(value: number | null) {
  if (value == null || value === 0) return undefined;
  return value > 0
    ? { color: "#065f46", backgroundColor: "#a7f3d0", fontWeight: 700 }
    : { color: "#991b1b", backgroundColor: "#fecaca", fontWeight: 700 };
}
function Money({ v, signed }: { v: number; signed?: boolean }) {
  return <td className={`${td} text-right`} style={signed ? profitStyle(v) : undefined}>{fmtMoney(v)}</td>;
}
function Pct({ v }: { v: number | null }) {
  return <td className={`${td} text-right`} style={profitStyle(v)}>{fmtPct(v)}</td>;
}
