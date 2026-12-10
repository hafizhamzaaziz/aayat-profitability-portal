/**
 * Sellerboard-style resumable Amazon Finance sync.
 *
 * Manual month sync no longer tries to finish Finance + P&L + Deferred inside
 * one serverless request (Hobby hard-stops ~60s and busy accounts like
 * HomeandLiving have multi-thousand transaction months).
 *
 * Instead:
 *   1. startAmazonSyncRun — create a row in amazon_sync_runs
 *   2. tickAmazonSyncRun  — process a tiny Finance / Finalize slice
 *   3. Background worker (/api/amazon/sync/worker via pg_cron) advances
 *      running jobs; Settings only queues and returns. On done/fail the
 *      starter gets an in-app notification (+ optional UI chime).
 *
 * Finance ticks only append transactions (no full-month P&L rewrite).
 * Finalize rebuilds each calendar month once from stored transactions.
 * Deferred (unreleased orders) is skipped on month sync — Orders API item
 * fetches time out on Hobby for busy sellers; hourly covers recent days.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadSpApiClient, updateSyncStatus } from "../credentials";
import { mapFinancialEvents, type CsvRow, type MapStats } from "./finance-mapper";
import { notifyAmazonSyncRunFinished } from "./sync-notify";

const FINANCE_SLICE_DAYS = 1;
/** Keep upserts small — busy days (Fivemoons etc.) time out at 400-row JSON chunks. */
const TX_INSERT_CHUNK = 80;

export type AmazonSyncRunRow = {
  id: string;
  account_id: string;
  range_from: string;
  range_to: string;
  phase: "finance" | "deferred" | "finalize" | "done" | "failed";
  cursor_date: string;
  finance_days_total: number;
  finance_days_done: number;
  deferred_days_total: number;
  deferred_days_done: number;
  status: "running" | "done" | "failed";
  last_error: string | null;
  warnings: string[] | unknown;
  result: unknown;
  created_by?: string | null;
};

export type SyncTickResult = {
  ok: boolean;
  done: boolean;
  run: AmazonSyncRunRow;
  message: string;
  error?: string;
};

function addUtcDays(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`) + days * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

function daysInclusive(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0;
  return Math.floor((b - a) / 86400000) + 1;
}

function monthBounds(isoDate: string): { start: string; end: string; key: string } {
  const [y, m] = isoDate.split("-");
  const year = Number(y);
  const month = Number(m);
  const start = `${y}-${m}-01`;
  const lastDate = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const end = `${y}-${m}-${String(lastDate).padStart(2, "0")}`;
  return { start, end, key: `${y}-${m}` };
}

function asWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((w) => String(w)).filter(Boolean);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function pullFinanceWindow(accountId: string, from: string, to: string): Promise<{ rows: CsvRow[]; stats: MapStats }> {
  const { client } = await loadSpApiClient(accountId);
  const allRows: CsvRow[] = [];
  const aggStats: MapStats = {
    shipment: 0,
    refund: 0,
    guaranteeClaim: 0,
    chargeback: 0,
    serviceFee: 0,
    serviceFeeSkipped: 0,
    adjustment: 0,
    retrocharge: 0,
    productAdsIngested: 0,
    unknownLists: [],
  };

  const start = new Date(`${from}T00:00:00Z`).getTime();
  const requested = new Date(`${to}T23:59:59Z`).getTime();
  const end = Math.min(requested, Date.now() - 5 * 60 * 1000);
  if (end < start) return { rows: [], stats: aggStats };

  const postedAfter = new Date(start).toISOString();
  const postedBefore = new Date(end).toISOString();
  let nextToken: string | undefined;
  do {
    const resp = await client.listFinancialEvents({
      postedAfter,
      postedBefore,
      maxResultsPerPage: 100,
      nextToken,
    });
    const { rows, stats } = mapFinancialEvents(resp.payload?.FinancialEvents);
    allRows.push(...rows);
    aggStats.shipment += stats.shipment;
    aggStats.refund += stats.refund;
    aggStats.guaranteeClaim += stats.guaranteeClaim;
    aggStats.chargeback += stats.chargeback;
    aggStats.serviceFee += stats.serviceFee;
    aggStats.serviceFeeSkipped += stats.serviceFeeSkipped;
    aggStats.adjustment += stats.adjustment;
    aggStats.retrocharge += stats.retrocharge;
    aggStats.productAdsIngested += stats.productAdsIngested;
    for (const u of stats.unknownLists) {
      if (!aggStats.unknownLists.includes(u)) aggStats.unknownLists.push(u);
    }
    nextToken = resp.payload?.NextToken;
    if (nextToken) await sleep(600);
  } while (nextToken);

  return { rows: allRows, stats: aggStats };
}

async function getOrCreateSpApiReport(input: {
  supabase: SupabaseClient;
  accountId: string;
  periodStart: string;
  periodEnd: string;
}): Promise<string> {
  const { supabase, accountId, periodStart, periodEnd } = input;
  const { data: existing } = await supabase
    .from("reports")
    .select("id")
    .eq("account_id", accountId)
    .eq("period_start", periodStart)
    .eq("period_end", periodEnd)
    .eq("platform", "amazon")
    .eq("source", "sp_api")
    .maybeSingle();
  if (existing?.id) return String(existing.id);

  const { data: created, error } = await supabase
    .from("reports")
    .insert({
      account_id: accountId,
      period_start: periodStart,
      period_end: periodEnd,
      platform: "amazon",
      source: "sp_api",
      gross_sales: 0,
      total_cogs: 0,
      total_fees: 0,
      output_vat: 0,
      input_vat: 0,
      net_profit: 0,
      breakdown: {
        platform: "amazon",
        sourceMeta: { source: "sp_api", pendingRebuild: true, syncedAt: new Date().toISOString() },
      },
    })
    .select("id")
    .single();
  if (error || !created?.id) throw new Error(error?.message || "Could not create SP-API report shell.");
  return String(created.id);
}

async function upsertTransactionChunks(
  supabase: SupabaseClient,
  rows: Array<Record<string, unknown>>,
  chunkSize = TX_INSERT_CHUNK
) {
  for (let i = 0; i < rows.length; ) {
    const chunk = rows.slice(i, i + chunkSize);
    const { error: txError } = await supabase.from("report_transactions").upsert(chunk, {
      onConflict: "report_id,amazon_event_id",
      ignoreDuplicates: false,
    });
    if (!txError) {
      i += chunk.length;
      continue;
    }
    const msg = txError.message || "";
    // Busy accounts can blow the statement timeout on large JSON upserts —
    // retry the same window with a smaller chunk instead of failing the day.
    if (/statement timeout|canceling statement/i.test(msg) && chunkSize > 15) {
      const nextSize = Math.max(15, Math.floor(chunkSize / 2));
      await upsertTransactionChunks(supabase, chunk, nextSize);
      i += chunk.length;
      continue;
    }
    throw new Error(`Could not store transactions: ${msg}`);
  }
}

/** Append Finance rows for one small posted-date window without rebuilding P&L. */
async function appendFinanceSlice(input: {
  supabase: SupabaseClient;
  accountId: string;
  from: string;
  to: string;
}): Promise<{ rows: number; months: string[]; warnings: string[] }> {
  const { supabase, accountId, from, to } = input;
  const warnings: string[] = [];
  // Pull only this slice. Day-by-day sync already covers the month; pulling
  // +7 days on every tick was re-upserting huge overlapping windows and
  // timing out on busy sellers (Fivemoons / HomeandLiving).
  const { rows, stats } = await pullFinanceWindow(accountId, from, to);
  if (stats.serviceFeeSkipped > 0) {
    warnings.push(`Skipped ${stats.serviceFeeSkipped} advertising Service Fee event(s) (PPC stays on Ads sync).`);
  }
  if (rows.length === 0) {
    return { rows: 0, months: [], warnings };
  }

  const byMonth = new Map<string, { start: string; end: string; rows: CsvRow[] }>();
  for (const row of rows) {
    const posted = String(row.__posted_date || "").slice(0, 10);
    const d = /^\d{4}-\d{2}-\d{2}$/.test(posted) ? posted : to;
    // Strict: only store events whose posted date falls in this slice.
    if (d < from || d > to) continue;
    const b = monthBounds(d);
    if (!byMonth.has(b.key)) byMonth.set(b.key, { start: b.start, end: b.end, rows: [] });
    byMonth.get(b.key)!.rows.push(row);
  }

  const months: string[] = [];
  let stored = 0;
  for (const [key, bucket] of byMonth) {
    months.push(key);
    const reportId = await getOrCreateSpApiReport({
      supabase,
      accountId,
      periodStart: bucket.start,
      periodEnd: bucket.end,
    });

    // Upsert by (report_id, amazon_event_id) — never delete-then-insert.
    // A timeout after delete previously wiped Rexo October Order rows and left
    // only Delivery Services / Adjustments (£0 sales).
    const byEvent = new Map<string, (typeof bucket.rows)[number]>();
    for (const r of bucket.rows) {
      const eid = String(r.__amazon_event_id || "").trim();
      if (!eid) continue;
      byEvent.set(eid, r);
    }
    const txPayload = Array.from(byEvent.values()).map((r) => {
      const { __amazon_event_id, __posted_date, __sku, __quantity, ...rawRow } = r;
      return {
        report_id: reportId,
        account_id: accountId,
        platform: "amazon" as const,
        transaction_date: __posted_date || to,
        sku: __sku,
        quantity: __quantity,
        raw_row: rawRow,
        source: "sp_api" as const,
        amazon_event_id: __amazon_event_id,
      };
    });
    await upsertTransactionChunks(supabase, txPayload);
    stored += txPayload.length;
  }

  return { rows: stored, months, warnings };
}

function monthsOverlapping(from: string, to: string): Array<{ start: string; end: string; key: string }> {
  const out: Array<{ start: string; end: string; key: string }> = [];
  let cursor = `${from.slice(0, 7)}-01`;
  while (cursor <= to) {
    const b = monthBounds(cursor);
    if (b.end >= from && b.start <= to) out.push(b);
    const [y, m] = b.start.split("-").map(Number);
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    if (next <= cursor) break;
    cursor = next;
  }
  return out;
}

async function patchRun(
  supabase: SupabaseClient,
  runId: string,
  patch: Record<string, unknown>
): Promise<AmazonSyncRunRow> {
  const { data, error } = await supabase
    .from("amazon_sync_runs")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", runId)
    .select("*")
    .single();
  if (error || !data) throw new Error(error?.message || "Could not update sync run.");
  return data as AmazonSyncRunRow;
}

export async function startAmazonSyncRun(input: {
  supabase: SupabaseClient;
  accountId: string;
  from: string;
  to: string;
  createdBy?: string | null;
  /**
   * When true (Settings Sync button), always start a fresh Finance→Finalize
   * run so re-sync re-pulls Amazon and rebuilds figures. When false, resume a
   * recent in-progress run (cron / crash recovery).
   */
  forceRefresh?: boolean;
}): Promise<AmazonSyncRunRow> {
  const { supabase, accountId, from, to, createdBy } = input;
  if (from > to) throw new Error("from must be on or before to");

  const forceRefresh = input.forceRefresh !== false;

  if (!forceRefresh) {
    // Resume only a very recent in-progress run (crash recovery).
    const { data: existing } = await supabase
      .from("amazon_sync_runs")
      .select("*")
      .eq("account_id", accountId)
      .eq("status", "running")
      .eq("range_from", from)
      .eq("range_to", to)
      .gte("updated_at", new Date(Date.now() - 15 * 60 * 1000).toISOString())
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existing) return existing as AmazonSyncRunRow;
  }

  // Cancel any active runs for this account — Sync means "pull again".
  await supabase
    .from("amazon_sync_runs")
    .update({
      status: "failed",
      phase: "failed",
      last_error: forceRefresh ? "Superseded by a fresh Sync from Amazon." : "Superseded by a newer sync.",
      updated_at: new Date().toISOString(),
    })
    .eq("account_id", accountId)
    .eq("status", "running");

  const total = daysInclusive(from, to);
  // Month backfills skip Deferred on Hobby: Orders-API item fetches for busy
  // days routinely exceed the ~60s function limit. Finance + Finalize is enough
  // for settled P&L; hourly sync covers recent Deferred lookback.
  const { data, error } = await supabase
    .from("amazon_sync_runs")
    .insert({
      account_id: accountId,
      range_from: from,
      range_to: to,
      phase: "finance",
      cursor_date: from,
      finance_days_total: total,
      finance_days_done: 0,
      deferred_days_total: 0,
      deferred_days_done: 0,
      status: "running",
      warnings: [
        "Fresh sync: re-pull Finance from Amazon, stamp purchase dates, rebuild P&L. Deferred (unreleased) orders are skipped on month sync — hourly covers recent days.",
      ],
      created_by: createdBy || null,
    })
    .select("*")
    .single();
  if (error || !data) throw new Error(error?.message || "Could not start sync run.");
  return data as AmazonSyncRunRow;
}

export async function tickAmazonSyncRun(input: {
  supabase: SupabaseClient;
  runId: string;
  vatRatePct: number;
  cogsVatReclaimPct: number;
}): Promise<SyncTickResult> {
  const { supabase, runId, vatRatePct, cogsVatReclaimPct } = input;
  const { data: runRaw, error } = await supabase.from("amazon_sync_runs").select("*").eq("id", runId).single();
  if (error || !runRaw) {
    return {
      ok: false,
      done: true,
      run: runRaw as AmazonSyncRunRow,
      message: "Sync run not found.",
      error: error?.message || "Sync run not found.",
    };
  }
  let run = runRaw as AmazonSyncRunRow;
  if (run.status !== "running") {
    if (run.status === "done" || (run.status === "failed" && !String(run.last_error || "").includes("Superseded"))) {
      await notifyAmazonSyncRunFinished({ supabase, run }).catch(() => {});
    }
    return {
      ok: run.status === "done",
      done: true,
      run,
      message: run.status === "done" ? "Sync already complete." : run.last_error || "Sync failed.",
      error: run.status === "failed" ? run.last_error || "Sync failed." : undefined,
    };
  }

  const warnings = asWarnings(run.warnings);

  const finishTick = async (result: SyncTickResult): Promise<SyncTickResult> => {
    if (result.done) {
      await notifyAmazonSyncRunFinished({ supabase, run: result.run }).catch(() => {});
    }
    return result;
  };

  try {
    if (run.phase === "finance") {
      const sliceFrom = run.cursor_date;
      const sliceTo = addUtcDays(sliceFrom, FINANCE_SLICE_DAYS - 1) > run.range_to
        ? run.range_to
        : addUtcDays(sliceFrom, FINANCE_SLICE_DAYS - 1);
      const appended = await appendFinanceSlice({
        supabase,
        accountId: run.account_id,
        from: sliceFrom,
        to: sliceTo,
      });
      warnings.push(...appended.warnings);
      const nextCursor = addUtcDays(sliceTo, 1);
      const daysDone = Math.min(
        run.finance_days_total,
        daysInclusive(run.range_from, sliceTo)
      );
      const financeDone = nextCursor > run.range_to;
      // Skip Deferred on month sync (Hobby timeouts). Old runs with
      // deferred_days_total>0 still short-circuit to finalize below.
      const nextPhase = financeDone ? "finalize" : "finance";
      run = await patchRun(supabase, runId, {
        cursor_date: financeDone ? run.range_from : nextCursor,
        finance_days_done: daysDone,
        phase: nextPhase,
        warnings,
        last_error: null,
      });
      await updateSyncStatus(run.account_id, { ok: true, financeSyncedThrough: sliceTo }).catch(() => {});
      return finishTick({
        ok: true,
        done: false,
        run,
        message: financeDone
          ? `Finance stored (${daysDone}/${run.finance_days_total} days). Rebuilding month P&L…`
          : `Finance ${sliceFrom}→${sliceTo}: ${appended.rows.toLocaleString("en-GB")} events stored (${daysDone}/${run.finance_days_total} days).`,
      });
    }

    if (run.phase === "deferred") {
      // Legacy / in-flight runs: do not keep grinding Orders API. Jump to Finalize.
      if (!warnings.some((w) => w.includes("Deferred (unreleased)"))) {
        warnings.push(
          `Skipped remaining Deferred days (was at ${run.cursor_date}) — Hobby Orders-API pulls time out on busy accounts. Finalizing settled Finance data.`
        );
      }
      run = await patchRun(supabase, runId, {
        cursor_date: run.range_from,
        deferred_days_done: run.deferred_days_total,
        phase: "finalize",
        warnings,
        last_error: null,
      });
      return finishTick({
        ok: true,
        done: false,
        run,
        message: "Skipping remaining Deferred (Orders API too slow on this plan). Rebuilding month P&L…",
      });
    }

    if (run.phase === "finalize") {
      // Include neighbouring months so PurchaseDate re-bucketing can move
      // late-posted / early-posted orders into the right calendar month.
      const prevMonth = monthBounds(addUtcDays(monthBounds(run.range_from).start, -1));
      const nextMonth = monthBounds(addUtcDays(run.range_to, 1));
      const months = monthsOverlapping(prevMonth.start, nextMonth.end);
      const cursorKey = String(run.cursor_date).slice(0, 7);
      const idx = Math.max(
        0,
        months.findIndex((m) => m.key === cursorKey || m.start >= run.cursor_date)
      );
      const month = months[idx] || months[months.length - 1];
      if (!month) {
        run = await patchRun(supabase, runId, {
          phase: "done",
          status: "done",
          warnings,
          result: { range: { from: run.range_from, to: run.range_to } },
        });
        return finishTick({ ok: true, done: true, run, message: "Sync complete." });
      }

      const finalize = await finalizeStoredMonth({
        supabase,
        accountId: run.account_id,
        vatRatePct,
        cogsVatReclaimPct,
        periodStart: month.start,
        periodEnd: month.end,
      });
      for (const w of finalize.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }

      // Stay on this month until purchase dates are fully stamped.
      if (finalize.needsMoreStamping) {
        run = await patchRun(supabase, runId, {
          cursor_date: month.start,
          phase: "finalize",
          warnings,
          last_error: null,
        });
        return finishTick({
          ok: true,
          done: false,
          run,
          message: `Stamping purchase dates for ${month.key}…`,
        });
      }

      const nextIdx = idx + 1;
      const finalizedRows = Number((run.result as { totalRows?: number } | null)?.totalRows || 0) + finalize.rows;
      if (nextIdx >= months.length) {
        run = await patchRun(supabase, runId, {
          phase: "done",
          status: "done",
          warnings,
          result: {
            range: { from: run.range_from, to: run.range_to },
            months: months.map((m) => m.key),
            totalRows: finalizedRows,
            financeDays: run.finance_days_done,
          },
          last_error: null,
        });
        await updateSyncStatus(run.account_id, {
          ok: true,
          financeSyncedThrough: run.range_to,
        }).catch(() => {});
        return finishTick({
          ok: true,
          done: true,
          run,
          message: `Sync complete. Rebuilt ${months.map((m) => m.key).join(", ")} (${finalizedRows.toLocaleString("en-GB")} rows).`,
        });
      }

      run = await patchRun(supabase, runId, {
        cursor_date: months[nextIdx].start,
        phase: "finalize",
        warnings,
        result: { totalRows: finalizedRows },
        last_error: null,
      });
      return finishTick({
        ok: true,
        done: false,
        run,
        message: `Rebuilt ${month.key} P&L (${finalize.rows.toLocaleString("en-GB")} rows). ${months.length - nextIdx} month(s) left…`,
      });
    }

    run = await patchRun(supabase, runId, {
      status: "done",
      phase: "done",
      warnings,
    });
    return finishTick({ ok: true, done: true, run, message: "Sync complete." });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 401/403 will not succeed on retry and would block every account behind this one.
    const authDenied = /→\s*(401|403)\b|\b(401|403)\b/.test(message);
    if (authDenied) {
      const reason = `${message} Amazon refused this API for the account, so the sync was stopped.`;
      run = await patchRun(supabase, runId, {
        status: "failed",
        phase: "failed",
        last_error: reason,
        warnings: [...warnings, `Tick error: ${message}`],
      });
      return finishTick({
        ok: false,
        done: true,
        run,
        message: reason,
        error: reason,
      });
    }
    run = await patchRun(supabase, runId, {
      last_error: message,
      // Keep status=running so the worker can retry the same tick.
      warnings: [...warnings, `Tick error: ${message}`],
    });
    return finishTick({
      ok: false,
      done: false,
      run,
      message: `Slice failed — will retry. ${message}`,
      error: message,
    });
  }
}

/**
 * Rebuild one SP-API month report from transactions already stored in DB.
 * Exported for the finalize phase — avoids re-pulling Finance from Amazon.
 */
async function finalizeStoredMonth(input: {
  supabase: SupabaseClient;
  accountId: string;
  vatRatePct: number;
  cogsVatReclaimPct: number;
  periodStart: string;
  periodEnd: string;
}): Promise<{ rows: number; warnings: string[]; needsMoreStamping?: boolean }> {
  const { rebuildSpApiMonthFromStoredTransactions } = await import("./orchestrate");
  return rebuildSpApiMonthFromStoredTransactions(input);
}
