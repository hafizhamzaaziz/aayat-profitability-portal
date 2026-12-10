"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { BlankAdSkuRow } from "@/lib/reports/types";

export type BlankAdSkuDraft = {
  productName: string;
  spend: number;
  sku: string;
};

export function draftsFromBlankRows(rows: BlankAdSkuRow[]): BlankAdSkuDraft[] {
  return rows.map((row) => ({
    productName: row.productName,
    spend: row.spend,
    sku: "",
  }));
}

export default function BlankAdSkuModal({
  currency,
  drafts,
  skuSuggestions,
  applying,
  error,
  onDraftChange,
  onClose,
  onApply,
}: {
  currency: string;
  drafts: BlankAdSkuDraft[];
  /** Optional SKU autocomplete list (e.g. SKUs already in the ads report / account). */
  skuSuggestions?: string[];
  applying: boolean;
  error: string | null;
  onDraftChange: (index: number, patch: Partial<BlankAdSkuDraft>) => void;
  /** Leave blank spend unassigned (still attaches the ads report). */
  onClose: () => void;
  onApply: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);
  if (!mounted) return null;

  const totalBlank = drafts.reduce((acc, d) => acc + d.spend, 0);
  const mappedCount = drafts.filter((d) => d.sku.trim()).length;
  const listId = "blank-ad-sku-suggestions";

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/45 p-4 pt-[5vh] pb-[5vh]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Map ads without SKU"
    >
      <div
        className="flex h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-shrink-0 items-center justify-between border-b border-slate-200 px-5 py-3">
          <div>
            <h5 className="text-base font-semibold text-slate-900">Map ads without SKU</h5>
            <p className="text-xs text-slate-500">
              These ads rows have an Advertised product name but no SKU. Enter the SKU so spend lands on the
              right product. Leave blank to keep spend on &quot;(ads without sku)&quot;.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="rounded-md px-2 py-1 text-sm text-slate-600 hover:bg-slate-100"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {error ? <p className="mb-3 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null}
          <div className="mb-3 flex flex-wrap gap-3 text-xs text-slate-600">
            <span>
              Blank spend:{" "}
              <span className="font-semibold text-slate-900">
                {currency}
                {totalBlank.toFixed(2)}
              </span>
            </span>
            <span>
              Products: <span className="font-semibold text-slate-900">{drafts.length}</span>
            </span>
            <span>
              SKUs entered: <span className="font-semibold text-slate-900">{mappedCount}</span>
            </span>
          </div>
          {skuSuggestions && skuSuggestions.length > 0 ? (
            <datalist id={listId}>
              {skuSuggestions.map((sku) => (
                <option key={sku} value={sku} />
              ))}
            </datalist>
          ) : null}
          <div className="overflow-x-auto rounded-2xl border border-slate-200">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-3 py-2">Advertised product name</th>
                  <th className="px-3 py-2 w-28">Spend ({currency})</th>
                  <th className="px-3 py-2 w-48">SKU</th>
                </tr>
              </thead>
              <tbody>
                {drafts.map((draft, index) => (
                  <tr key={`${draft.productName}-${index}`} className="border-t border-slate-100 align-top">
                    <td className="px-3 py-2 text-slate-800">
                      {draft.productName ? (
                        draft.productName
                      ) : (
                        <span className="italic text-slate-400">(no product name in report)</span>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-slate-800">
                      {draft.spend.toFixed(2)}
                    </td>
                    <td className="px-3 py-2">
                      <input
                        value={draft.sku}
                        onChange={(e) => onDraftChange(index, { sku: e.target.value })}
                        placeholder="e.g. MTP-WHT-SNG"
                        list={skuSuggestions && skuSuggestions.length > 0 ? listId : undefined}
                        className="w-full rounded-lg border border-slate-300 px-2 py-1 font-mono text-xs"
                        autoComplete="off"
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-slate-500">
            Use the product name to identify the listing, then type the matching SKU. Rows left blank stay
            unassigned. Account ad total is unchanged either way.
          </p>
        </div>

        <div className="flex flex-shrink-0 items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={applying}
            className="rounded-xl border border-[var(--md-outline)] bg-white px-4 py-2 text-sm font-semibold text-slate-700 disabled:opacity-60"
          >
            Keep unassigned
          </button>
          <button
            type="button"
            onClick={onApply}
            disabled={applying}
            className="rounded-xl bg-[var(--md-primary)] px-5 py-2 text-sm font-semibold text-[var(--md-on-primary)] disabled:opacity-60"
          >
            {applying ? "Applying..." : "Apply SKU mappings"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
