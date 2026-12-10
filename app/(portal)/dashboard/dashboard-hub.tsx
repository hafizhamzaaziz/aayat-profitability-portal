import Link from "next/link";
import type { ReactNode } from "react";

function money(value: number, currency: string) {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  return `${sign}${currency}${abs.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function HubCard({
  title,
  href,
  children,
  accent,
}: {
  title: string;
  href: string;
  children: ReactNode;
  accent?: string;
}) {
  return (
    <section className="flex flex-col rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="font-[family-name:var(--font-display)] text-base font-semibold text-[var(--md-secondary)]">
          {title}
        </h3>
        <Link
          href={href}
          className="text-xs font-semibold text-[var(--md-primary)] hover:text-[var(--md-primary-hover)]"
        >
          Open →
        </Link>
      </div>
      {accent ? <p className="mb-3 text-xs text-slate-500">{accent}</p> : null}
      <div className="flex-1">{children}</div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-[var(--md-secondary-container)] px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900">{value}</p>
    </div>
  );
}

export default function DashboardHub({
  accountId,
  currency,
  periodLabel,
  reports,
  performance,
  inventory,
  tasks,
}: {
  accountId: string;
  currency: string;
  periodLabel: string;
  reports: {
    count: number;
    totalSales: number;
    netProfit: number;
    totalCogs: number;
    totalFees: number;
    marginPct: number | null;
  };
  performance: {
    rowsThisMonth: number;
    latestDate: string | null;
    latestTotalSales: number | null;
  };
  inventory: {
    openPos: number;
    openShipments: number;
    fbaUnits: number;
  };
  tasks: {
    open: number;
    inProgress: number;
    overdue: number;
    done: number;
  };
}) {
  const q = `accountId=${encodeURIComponent(accountId)}`;

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <HubCard title="Reports" href={`/reports?${q}`} accent={periodLabel}>
        <div className="grid grid-cols-2 gap-2">
          <Stat label="Sales" value={money(reports.totalSales, currency)} />
          <Stat label="Net profit" value={money(reports.netProfit, currency)} />
          <Stat label="COGS" value={money(reports.totalCogs, currency)} />
          <Stat label="Fees" value={money(reports.totalFees, currency)} />
        </div>
        <p className="mt-3 text-xs text-slate-500">
          {reports.count} saved report{reports.count === 1 ? "" : "s"} in this period
          {reports.marginPct != null ? ` · margin ${reports.marginPct.toFixed(1)}%` : ""}
        </p>
      </HubCard>

      <HubCard title="Performance" href={`/performance?${q}`}>
        <div className="grid grid-cols-2 gap-2">
          <Stat label="Rows this month" value={String(performance.rowsThisMonth)} />
          <Stat
            label="Latest week sales"
            value={
              performance.latestTotalSales == null
                ? "—"
                : money(performance.latestTotalSales, currency)
            }
          />
        </div>
        <p className="mt-3 text-xs text-slate-500">
          {performance.latestDate
            ? `Latest recorded ${performance.latestDate}`
            : "No performance rows yet for this account"}
        </p>
      </HubCard>

      <HubCard title="Inventory" href={`/inventory?${q}`}>
        <div className="grid grid-cols-3 gap-2">
          <Stat label="Open POs" value={String(inventory.openPos)} />
          <Stat label="FBA ships" value={String(inventory.openShipments)} />
          <Stat label="FBA units" value={inventory.fbaUnits.toLocaleString()} />
        </div>
        <p className="mt-3 text-xs text-slate-500">Planner, purchase orders, and FBA shipments</p>
      </HubCard>

      <HubCard title="Tasks" href={`/tasks?${q}`}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="To do" value={String(tasks.open)} />
          <Stat label="In progress" value={String(tasks.inProgress)} />
          <Stat label="Overdue" value={String(tasks.overdue)} />
          <Stat label="Done" value={String(tasks.done)} />
        </div>
        <p className="mt-3 text-xs text-slate-500">
          {tasks.overdue > 0
            ? `${tasks.overdue} overdue — open Tasks to clear them`
            : "Nothing overdue"}
        </p>
      </HubCard>
    </div>
  );
}
