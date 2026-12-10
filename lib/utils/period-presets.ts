import { addDays, todayIsoUtc } from "@/lib/utils/date";

/**
 * UI presets are month-on-month. Legacy day/forecast keys remain so stored
 * Amazon dashboard snapshots and parent-item cards keep resolving.
 */
export type PeriodPreset =
  | "mtd"
  | "last_month"
  | "months_ago_2"
  | "months_ago_3"
  | "custom"
  | "all"
  | "today"
  | "yesterday"
  | "this_month_forecast";

export type ResolvedPeriod = {
  preset: PeriodPreset;
  from: string;
  to: string;
  /** Inclusive day count of the selected window. */
  days: number;
  /** For forecast: MTD window used as the pace base. */
  paceFrom?: string;
  paceTo?: string;
  forecastFactor?: number;
};

function utcParts(iso: string) {
  const [y, m, d] = iso.split("-").map(Number);
  return { y, m, d };
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}

function monthStart(iso: string) {
  const { y, m } = utcParts(iso);
  return `${y}-${pad(m)}-01`;
}

function monthEnd(iso: string) {
  const { y, m } = utcParts(iso);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${pad(m)}-${pad(last)}`;
}

function shiftCalendarMonth(iso: string, monthsBack: number) {
  const { y, m } = utcParts(iso);
  const idx = y * 12 + (m - 1) - monthsBack;
  const yy = Math.floor(idx / 12);
  const mm = (idx % 12) + 1;
  return `${yy}-${pad(mm)}-01`;
}

function daysInclusive(from: string, to: string) {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 1;
  return Math.round((b - a) / 86400000) + 1;
}

export const PERIOD_PRESET_LABELS: Record<PeriodPreset, string> = {
  mtd: "Month to date",
  last_month: "Last month",
  months_ago_2: "2 months ago",
  months_ago_3: "3 months ago",
  custom: "Custom",
  all: "All Reports",
  today: "Today",
  yesterday: "Yesterday",
  this_month_forecast: "This month (forecast)",
};

/** Presets shown in PeriodPresetBar (Saved Reports / Dashboard / New Report). */
export const UI_PERIOD_PRESETS: PeriodPreset[] = [
  "mtd",
  "last_month",
  "months_ago_2",
  "months_ago_3",
  "custom",
];

export function parsePeriodPreset(value: string | null | undefined): PeriodPreset {
  if (
    value === "mtd" ||
    value === "last_month" ||
    value === "months_ago_2" ||
    value === "months_ago_3" ||
    value === "custom" ||
    value === "all" ||
    value === "today" ||
    value === "yesterday" ||
    value === "this_month_forecast"
  ) {
    return value;
  }
  return "mtd";
}

/**
 * Resolve a dashboard / saved-reports period.
 * Forecast formula: MTD metric × (days in calendar month / current UTC day-of-month).
 */
export function resolvePeriod(input: {
  preset?: string | null;
  from?: string | null;
  to?: string | null;
  today?: string;
}): ResolvedPeriod {
  const today = input.today || todayIsoUtc();
  const preset = input.from && input.to && !input.preset ? "custom" : parsePeriodPreset(input.preset || null);

  if (preset === "today") {
    return { preset, from: today, to: today, days: 1 };
  }
  if (preset === "yesterday") {
    const y = addDays(today, -1);
    return { preset, from: y, to: y, days: 1 };
  }
  if (preset === "last_month") {
    const from = shiftCalendarMonth(today, 1);
    const to = monthEnd(from);
    return { preset, from, to, days: daysInclusive(from, to) };
  }
  if (preset === "months_ago_2") {
    const from = shiftCalendarMonth(today, 2);
    const to = monthEnd(from);
    return { preset, from, to, days: daysInclusive(from, to) };
  }
  if (preset === "months_ago_3") {
    const from = shiftCalendarMonth(today, 3);
    const to = monthEnd(from);
    return { preset, from, to, days: daysInclusive(from, to) };
  }
  if (preset === "this_month_forecast") {
    const from = monthStart(today);
    const end = monthEnd(today);
    const { d } = utcParts(today);
    const monthDays = daysInclusive(from, end);
    return {
      preset,
      from,
      to: end,
      days: monthDays,
      paceFrom: from,
      paceTo: today,
      forecastFactor: monthDays / Math.max(1, d),
    };
  }
  if (preset === "custom") {
    const from = String(input.from || today).slice(0, 10);
    const to = String(input.to || from).slice(0, 10);
    const a = from <= to ? from : to;
    const b = from <= to ? to : from;
    return { preset, from: a, to: b, days: daysInclusive(a, b) };
  }

  const from = monthStart(today);
  return { preset: "mtd", from, to: today, days: daysInclusive(from, today) };
}

/** Prior window of equal length ending the day before `from`. */
export function priorPeriod(period: Pick<ResolvedPeriod, "from" | "to" | "days">): { from: string; to: string } {
  const to = addDays(period.from, -1);
  const from = addDays(to, -(period.days - 1));
  return { from, to };
}
