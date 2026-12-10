/**
 * Portal surfaces only show uploaded (manual) reports. When both a manual
 * upload and an SP-API report exist for the same (platform, period), keep the
 * manual row so sales/profit are not double-counted if a caller forgot to
 * filter `source=sp_api`.
 */
export function preferCanonicalReports<
  T extends {
    platform: string;
    period_start: string;
    period_end: string;
    source?: string | null;
  },
>(rows: T[]): T[] {
  const isSpApi = (source?: string | null) => String(source || "").toLowerCase() === "sp_api";
  const rank = (source?: string | null) => (isSpApi(source) ? 0 : 1);
  const byKey = new Map<string, T>();
  for (const row of rows) {
    if (isSpApi(row.source)) continue;
    const key = `${String(row.platform).toLowerCase()}|${row.period_start}|${row.period_end}`;
    const existing = byKey.get(key);
    if (!existing || rank(row.source) > rank(existing.source)) byKey.set(key, row);
  }
  return Array.from(byKey.values());
}
