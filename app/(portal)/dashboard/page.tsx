import type { Metadata } from "next";
import { requireAuth } from "@/lib/auth/guards";
import type { UserRole } from "@/lib/types/auth";
import { getAccountByIdForRole } from "@/lib/data/accounts";
import { preferCanonicalReports } from "@/lib/reports/prefer-canonical-reports";
import { PERIOD_PRESET_LABELS, parsePeriodPreset, resolvePeriod } from "@/lib/utils/period-presets";
import { formatUkDate, todayIsoUtc } from "@/lib/utils/date";
import DashboardFilters from "./dashboard-filters";
import DashboardHub from "./dashboard-hub";

type Search = {
  accountId?: string;
  period?: string;
  periodStart?: string;
  periodEnd?: string;
  platform?: string;
};

export const metadata: Metadata = {
  title: "Dashboard",
};

type ReportRow = {
  id: string;
  platform: string;
  period_start: string;
  period_end: string;
  source?: string | null;
  gross_sales: number;
  breakdown: { summaryLines?: Array<{ label: string; value: number }> } | null;
  total_cogs: number;
  total_fees: number;
  output_vat: number;
  input_vat: number;
  net_profit: number;
};

function salesFromReport(row: ReportRow): number {
  const salesLabel = row.platform === "amazon" ? "Product Sales" : "Order Payments";
  const fromBreakdown = row.breakdown?.summaryLines?.find((line) => line.label === salesLabel)?.value;
  return Number(fromBreakdown ?? row.gross_sales ?? 0);
}

export default async function DashboardPage({ searchParams }: { searchParams: Search }) {
  const { supabase, user } = await requireAuth();

  const { data: userRow } = await supabase.from("users").select("role").eq("id", user.id).single();
  const role = ((userRow?.role as UserRole) || "client") as UserRole;

  const accountId = searchParams.accountId;
  const account = accountId ? await getAccountByIdForRole(supabase, accountId, role, user.id) : null;
  const period = resolvePeriod({
    preset: searchParams.period || "mtd",
    from: searchParams.periodStart,
    to: searchParams.periodEnd,
  });
  const platform = searchParams.platform && searchParams.platform !== "all" ? searchParams.platform : "all";
  const preset = parsePeriodPreset(searchParams.period || "mtd");
  const currency = account?.currency || "£";
  const today = todayIsoUtc();
  const monthStart = `${today.slice(0, 7)}-01`;

  let reports: ReportRow[] = [];
  let performance = {
    rowsThisMonth: 0,
    latestDate: null as string | null,
    latestTotalSales: null as number | null,
  };
  let inventory = { openPos: 0, openShipments: 0, fbaUnits: 0 };
  const tasks = { open: 0, inProgress: 0, overdue: 0, done: 0 };

  if (account) {
    let query = supabase
      .from("reports")
      .select(
        "id, platform, period_start, period_end, source, gross_sales, breakdown, total_cogs, total_fees, output_vat, input_vat, net_profit"
      )
      .eq("account_id", account.id)
      .or("source.is.null,source.neq.sp_api")
      .lte("period_start", period.to)
      .gte("period_end", period.from)
      .order("period_start", { ascending: false });
    if (platform !== "all") query = query.eq("platform", platform);
    const { data } = await query;
    reports = preferCanonicalReports((data || []) as ReportRow[]);

    const [
      { count: perfCount },
      { data: latestPerf },
      { count: openPoCount },
      { count: openShipCount },
      { data: fbaRows },
      { data: taskRows },
    ] = await Promise.all([
      supabase
        .from("performance_metrics")
        .select("id", { count: "exact", head: true })
        .eq("account_id", account.id)
        .gte("recorded_date", monthStart)
        .lte("recorded_date", today),
      supabase
        .from("performance_metrics")
        .select("recorded_date, total_sales")
        .eq("account_id", account.id)
        .order("recorded_date", { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabase
        .from("purchase_orders")
        .select("id", { count: "exact", head: true })
        .eq("account_id", account.id)
        .not("status", "in", "(closed,cancelled,received)"),
      supabase
        .from("fba_shipments")
        .select("id", { count: "exact", head: true })
        .eq("account_id", account.id)
        .not("status", "in", "(closed,cancelled)"),
      supabase.from("amazon_fba_inventory").select("fulfillable").eq("account_id", account.id),
      supabase
        .from("tasks")
        .select("id, status, deadline")
        .eq("account_id", account.id),
    ]);

    performance = {
      rowsThisMonth: Number(perfCount || 0),
      latestDate: latestPerf?.recorded_date ? formatUkDate(String(latestPerf.recorded_date).slice(0, 10)) : null,
      latestTotalSales:
        latestPerf?.total_sales != null && Number.isFinite(Number(latestPerf.total_sales))
          ? Number(latestPerf.total_sales)
          : null,
    };

    inventory = {
      openPos: Number(openPoCount || 0),
      openShipments: Number(openShipCount || 0),
      fbaUnits: (fbaRows || []).reduce((acc, row) => acc + Number(row.fulfillable || 0), 0),
    };

    const todayUk = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
    for (const task of taskRows || []) {
      const status = String(task.status || "");
      if (status === "done") tasks.done += 1;
      else if (status === "in_progress") tasks.inProgress += 1;
      else tasks.open += 1;
      if (status !== "done" && String(task.deadline || "") < todayUk) tasks.overdue += 1;
    }
  }

  const totals = reports.reduce(
    (acc, row) => {
      acc.totalSales += salesFromReport(row);
      acc.netProfit += Number(row.net_profit || 0);
      acc.totalCogs += Number(row.total_cogs || 0);
      acc.totalFees += Number(row.total_fees || 0);
      return acc;
    },
    { totalSales: 0, netProfit: 0, totalCogs: 0, totalFees: 0 }
  );

  const periodLabel =
    preset === "custom"
      ? `${formatUkDate(period.from)} – ${formatUkDate(period.to)}`
      : `${PERIOD_PRESET_LABELS[preset]} · ${formatUkDate(period.from)} – ${formatUkDate(period.to)}`;

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-[var(--md-outline)] bg-gradient-to-br from-[var(--md-secondary-container)] via-white to-[var(--md-primary-container)] p-5">
        <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[var(--md-tertiary)]">Overview</p>
        <h1 className="mt-1 font-[family-name:var(--font-display)] text-2xl font-semibold text-[var(--md-secondary)]">
          {account?.name ?? "Select an account"}
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Signed in as {user.email}. Summary of reports, performance, inventory, and tasks.
        </p>
      </div>

      {!account ? (
        <p className="rounded-2xl border border-slate-200 bg-white p-4 text-sm text-slate-600">
          Choose an account from the top bar to load the dashboard.
        </p>
      ) : (
        <>
          <DashboardFilters />

          <DashboardHub
            accountId={account.id}
            currency={currency}
            periodLabel={periodLabel}
            reports={{
              count: reports.length,
              totalSales: totals.totalSales,
              netProfit: totals.netProfit,
              totalCogs: totals.totalCogs,
              totalFees: totals.totalFees,
              marginPct: totals.totalSales > 0 ? (totals.netProfit / totals.totalSales) * 100 : null,
            }}
            performance={performance}
            inventory={inventory}
            tasks={tasks}
          />

          <div className="rounded-2xl border border-slate-200 bg-white p-4">
            <h4 className="mb-3 text-sm font-semibold text-slate-800">Reports in this period</h4>
            {reports.length === 0 ? (
              <p className="text-sm text-slate-500">No uploaded reports overlap the selected dates.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-sm">
                  <thead className="text-left text-xs uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="py-2 pr-4">Platform</th>
                      <th className="py-2 pr-4">Start</th>
                      <th className="py-2 pr-4">End</th>
                      <th className="py-2 pr-4">Sales</th>
                      <th className="py-2 pr-4">Net Profit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reports.map((report) => (
                      <tr key={report.id} className="border-t border-slate-100">
                        <td className="py-2 pr-4 capitalize">{report.platform}</td>
                        <td className="py-2 pr-4">{formatUkDate(report.period_start)}</td>
                        <td className="py-2 pr-4">{formatUkDate(report.period_end)}</td>
                        <td className="py-2 pr-4 tabular-nums">
                          {currency}
                          {salesFromReport(report).toFixed(2)}
                        </td>
                        <td className="py-2 pr-4 tabular-nums">
                          {currency}
                          {Number(report.net_profit).toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
