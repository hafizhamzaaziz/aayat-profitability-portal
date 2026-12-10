/** Fire-and-forget ads collect so queued reports start downloading immediately. */
export function kickAdsCollect(): void {
  const secret = process.env.CRON_SECRET;
  if (!secret) return;
  const base =
    process.env.APP_BASE_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "https://portal.aayat.co");

  void fetch(`${base.replace(/\/$/, "")}/api/amazon/ads/collect`, {
    method: "GET",
    headers: { Authorization: `Bearer ${secret}` },
    cache: "no-store",
  }).catch(() => {});
}
