"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";

function previousCalendarMonth(): { from: string; to: string } {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth(); // 0-based; previous month = m - 1
  const fromDate = new Date(Date.UTC(y, m - 1, 1));
  const toDate = new Date(Date.UTC(y, m, 0)); // last day of previous month
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(fromDate), to: iso(toDate) };
}

async function parseApiJson<T>(res: Response): Promise<T & { ok?: boolean; error?: string }> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T & { ok?: boolean; error?: string };
  } catch {
    throw new Error(text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 220) || `Request failed (${res.status}).`);
  }
}

/**
 * Account-agnostic Finance + Ads sync controls (date range + sync all).
 * Lives above the per-account list so bulk jobs are not buried inside Edit.
 */
export default function BulkAmazonSyncPanel() {
  const initial = useMemo(() => previousCalendarMonth(), []);
  const [financeFrom, setFinanceFrom] = useState(initial.from);
  const [financeTo, setFinanceTo] = useState(initial.to);
  const [adsFrom, setAdsFrom] = useState(initial.from);
  const [adsTo, setAdsTo] = useState(initial.to);
  const [adsCountries, setAdsCountries] = useState<string[]>([]);
  const [selectedCountries, setSelectedCountries] = useState<string[]>([]);
  const [financeBusy, setFinanceBusy] = useState(false);
  const [adsBusy, setAdsBusy] = useState(false);
  const [stopBusy, setStopBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadMarkets = async () => {
      const supabase = createClient();
      const [{ data: creds }, { data: accounts }] = await Promise.all([
        supabase
          .from("account_amazon_credentials")
          .select("account_id, ads_profile_ids")
          .eq("provider", "ads-api")
          .not("refresh_token_encrypted", "is", null),
        supabase.from("accounts").select("id, is_active"),
      ]);
      if (cancelled) return;
      const active = new Set(
        (accounts || [])
          .filter((a) => a.is_active !== false)
          .map((a) => String(a.id))
      );
      const countries = new Set<string>();
      for (const row of creds || []) {
        if (!active.has(String(row.account_id))) continue;
        const profiles = (row.ads_profile_ids || {}) as Record<string, number>;
        for (const code of Object.keys(profiles)) {
          if (code.trim()) countries.add(code.trim().toUpperCase());
        }
      }
      const list = Array.from(countries).sort();
      setAdsCountries(list);
      setSelectedCountries((prev) => {
        if (prev.length > 0) return prev.filter((c) => list.includes(c));
        if (list.includes("UK")) return ["UK"];
        return list.slice(0, 1);
      });
    };
    void loadMarkets();
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleCountry = (code: string) => {
    setSelectedCountries((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  };

  const runFinanceAll = async () => {
    setFinanceBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/amazon/sync/enqueue-all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: financeFrom, to: financeTo }),
      });
      const json = await parseApiJson<{
        accounts?: number;
        skippedInactive?: number;
        queued?: number;
        alreadyQueued?: number;
        failures?: string[];
      }>(res);
      if (!json.ok && !(json.queued || json.alreadyQueued)) {
        throw new Error(json.error || json.failures?.[0] || "Could not queue Finance sync.");
      }
      setMessage(
        `Finance: queued ${json.queued || 0} active account(s) for ${financeFrom} → ${financeTo}` +
          `${json.alreadyQueued ? ` (${json.alreadyQueued} already waiting)` : ""}` +
          `${json.skippedInactive ? ` · skipped ${json.skippedInactive} inactive` : ""}. ` +
          "Watch the bell for live progress — you can leave this page."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Finance sync-all failed.");
    } finally {
      setFinanceBusy(false);
    }
  };

  const stopAllSyncs = async () => {
    if (!window.confirm("Stop every queued and in-progress Finance and Ads sync?")) return;
    setStopBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/amazon/sync/stop-all", { method: "POST" });
      const json = await parseApiJson<{
        cancelledQueue?: number;
        stoppedRuns?: number;
        stoppedAdsJobs?: number;
      }>(res);
      if (!json.ok) throw new Error(json.error || "Could not stop syncs.");
      setMessage(
        `Stopped syncs: ${json.cancelledQueue || 0} Finance queue, ${json.stoppedRuns || 0} running Finance, ${json.stoppedAdsJobs || 0} Ads report job(s).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Stop-all failed.");
    } finally {
      setStopBusy(false);
    }
  };

  const runAdsAll = async () => {
    if (selectedCountries.length === 0) {
      setError("Select at least one Ads marketplace.");
      return;
    }
    setAdsBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/amazon/ads/sync/enqueue-all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: adsFrom, to: adsTo, countryCodes: selectedCountries }),
      });
      const json = await parseApiJson<{
        accounts?: number;
        skippedInactive?: number;
        started?: number;
        jobsRequested?: number;
        countryCodes?: string[];
        failures?: string[];
      }>(res);
      if (!json.ok && !(json.started && json.started > 0)) {
        throw new Error(json.error || json.failures?.[0] || "Could not start Ads sync.");
      }
      setMessage(
        `Ads: started ${json.started || 0} active account(s) for ${adsFrom} → ${adsTo}` +
          ` · ${(json.countryCodes || selectedCountries).join(", ")}` +
          `${json.jobsRequested ? ` (${json.jobsRequested.toLocaleString("en-GB")} reports requested)` : ""}` +
          `${json.skippedInactive ? ` · skipped ${json.skippedInactive} inactive` : ""}. ` +
          "Amazon generates them in the background — watch the bell for progress."
      );
      if (json.failures?.length) {
        setError(`Some accounts failed: ${json.failures.slice(0, 4).join(" · ")}${json.failures.length > 4 ? "…" : ""}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Ads sync-all failed.");
    } finally {
      setAdsBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="text-lg font-semibold text-slate-900">Bulk Amazon sync</h4>
          <p className="mt-1 max-w-3xl text-sm text-slate-600">
            Queue Finance or Ads for every <strong>active</strong> connected account. Ads only pulls the
            marketplaces you select. Open the bell for progress; use Stop all to cancel Finance and Ads.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void stopAllSyncs()}
          disabled={stopBusy || financeBusy || adsBusy}
          className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60"
          title="Cancel queued Finance jobs, stop running Finance syncs, and fail pending/in-progress Ads reports"
        >
          {stopBusy ? "Stopping…" : "Stop all syncs"}
        </button>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3">
          <p className="text-sm font-semibold text-slate-800">Finance (SP-API)</p>
          <p className="mt-0.5 text-xs text-slate-500">One account at a time. Notification when each finishes.</p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">From</label>
              <input
                type="date"
                value={financeFrom}
                onChange={(e) => setFinanceFrom(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">To</label>
              <input
                type="date"
                value={financeTo}
                onChange={(e) => setFinanceTo(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                const m = previousCalendarMonth();
                setFinanceFrom(m.from);
                setFinanceTo(m.to);
              }}
              disabled={financeBusy}
              className="rounded-lg bg-white px-3 py-2 text-xs font-semibold text-slate-700 ring-1 ring-slate-300 disabled:opacity-60"
            >
              Previous month
            </button>
            <button
              type="button"
              onClick={() => void runFinanceAll()}
              disabled={financeBusy || !financeFrom || !financeTo || financeFrom > financeTo}
              className="rounded-lg bg-[var(--md-primary)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
            >
              {financeBusy ? "Queuing…" : "Sync all accounts"}
            </button>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3">
          <p className="text-sm font-semibold text-slate-800">Ads (Ads API)</p>
          <p className="mt-0.5 text-xs text-slate-500">
            Only selected marketplaces are requested. Fewer markets = faster sync.
          </p>
          {adsCountries.length > 0 ? (
            <div className="mt-3">
              <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs">
                <span className="font-medium text-slate-700">Marketplaces</span>
                <button
                  type="button"
                  onClick={() => setSelectedCountries(adsCountries)}
                  className="font-semibold text-slate-500 hover:underline"
                >
                  Select all
                </button>
                <span className="text-slate-300">|</span>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedCountries(adsCountries.includes("UK") ? ["UK"] : adsCountries.slice(0, 1))
                  }
                  className="font-semibold text-slate-500 hover:underline"
                >
                  UK only
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {adsCountries.map((c) => {
                  const active = selectedCountries.includes(c);
                  return (
                    <button
                      key={c}
                      type="button"
                      onClick={() => toggleCountry(c)}
                      className={`rounded-full px-2.5 py-1 text-xs font-semibold transition-colors ${
                        active
                          ? "bg-[var(--md-primary)] text-white"
                          : "bg-white text-slate-600 ring-1 ring-slate-300 hover:bg-slate-100"
                      }`}
                    >
                      {c}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <p className="mt-3 text-xs text-slate-500">No Ads marketplaces discovered yet. Connect Ads on an active account first.</p>
          )}
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">From</label>
              <input
                type="date"
                value={adsFrom}
                onChange={(e) => setAdsFrom(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">To</label>
              <input
                type="date"
                value={adsTo}
                onChange={(e) => setAdsTo(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                const m = previousCalendarMonth();
                setAdsFrom(m.from);
                setAdsTo(m.to);
              }}
              disabled={adsBusy}
              className="rounded-lg bg-white px-3 py-2 text-xs font-semibold text-slate-700 ring-1 ring-slate-300 disabled:opacity-60"
            >
              Previous month
            </button>
            <button
              type="button"
              onClick={() => void runAdsAll()}
              disabled={
                adsBusy ||
                !adsFrom ||
                !adsTo ||
                adsFrom > adsTo ||
                selectedCountries.length === 0
              }
              className="rounded-lg bg-[var(--md-primary)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
            >
              {adsBusy ? "Starting…" : "Sync ads for all accounts"}
            </button>
          </div>
        </div>
      </div>

      {message ? <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">{message}</p> : null}
      {error ? <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p> : null}
    </section>
  );
}
