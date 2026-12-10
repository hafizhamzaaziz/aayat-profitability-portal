/**
 * Kick the background sync worker so a queued amazon_sync_runs job advances
 * without waiting for the next pg_cron tick.
 *
 * Fire-and-forget `fetch` from a serverless handler is unreliable (the isolate
 * freezes as soon as the HTTP response is sent). Prefer `awaitKickAmazonSyncWorker`
 * when the caller can wait, or chain from the worker itself after unfinished work.
 */

function workerUrl(): string | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) return null;
  const base =
    process.env.APP_BASE_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "https://portal.aayat.co");
  // manual=1 so the worker runs without ALLOW_AMAZON_SYNC_CRON (auto cron is off).
  return `${base.replace(/\/$/, "")}/api/amazon/sync/worker?manual=1`;
}

const manualHeaders = (secret: string) => ({
  Authorization: `Bearer ${secret}`,
  "x-amazon-sync-manual": "1",
});

/** Best-effort; may never run if the isolate freezes. Prefer awaitKick when possible. */
export function kickAmazonSyncWorker(): void {
  const url = workerUrl();
  const secret = process.env.CRON_SECRET;
  if (!url || !secret) return;
  void fetch(url, {
    method: "POST",
    headers: manualHeaders(secret),
    cache: "no-store",
  }).catch(() => {
    // Caller may retry; automatic cron will not pick this up.
  });
}

/** Await a worker pass so the first Finance days actually advance before we return. */
export async function awaitKickAmazonSyncWorker(timeoutMs = 45_000): Promise<boolean> {
  const url = workerUrl();
  const secret = process.env.CRON_SECRET;
  if (!url || !secret) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: manualHeaders(secret),
      cache: "no-store",
      signal: ctrl.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
